/**
 * Shared, pure input collection and normalization preflight for the standalone
 * action.
 *
 * The entry point takes one environment snapshot here and passes it to
 * `normalizeAgentInputs()`. This module never reads `process.env`, never writes
 * a file and never builds a `TrustedHostContext`: a trusted host is an operator
 * decision, and no input can supply or silently replace one. Action metadata
 * tooling may import the same tables instead of hard-coding input names.
 */
import type { InputSource } from "./compat/legacy-inputs";

/** Inputs that select or configure the backend-neutral agent contract. */
export const AGENT_CONTRACT_INPUT_NAMES: readonly string[] = Object.freeze([
  "agent_backend",
  "managed_cli",
  "managed_pr",
  "codex_gateway_enabled",
  "claude_gateway_enabled",
  "claude_gateway_main_model",
  "agent_version",
  "path_to_agent_executable",
  "install_policy",
  "agent_args",
  "agent_config",
  "working_directory",
  "model",
  "timeout_seconds",
  "output_schema_file",
  "resume_session",
  "execution_format",
  "capture_native_output",
]);

/** Inputs the legacy Claude contract still consumes. */
export const LEGACY_INPUT_NAMES: readonly string[] = Object.freeze([
  "prompt",
  "prompt_file",
  "settings",
  "claude_args",
  "allowed_tools",
  "disallowed_tools",
  "max_turns",
  "mcp_config",
  "system_prompt",
  "append_system_prompt",
  "fallback_model",
  "show_full_output",
  "plugins",
  "plugin_marketplaces",
  "path_to_claude_code_executable",
  "path_to_bun_executable",
  "use_node_cache",
  "use_bedrock",
  "use_vertex",
  "use_foundry",
]);

/** Claude credential inputs, collected only so the normalizer can see them. */
export const CREDENTIAL_INPUT_NAMES: readonly string[] = Object.freeze([
  "anthropic_api_key",
  "claude_code_oauth_token",
  "anthropic_federation_rule_id",
  "anthropic_organization_id",
  "anthropic_service_account_id",
  "anthropic_workspace_id",
  "anthropic_oidc_audience",
]);

/** Environment names the normalizer reads by exact name, never as `INPUT_*`. */
export const NAMED_ENVIRONMENT_NAMES: readonly string[] = Object.freeze([
  "ANTHROPIC_MODEL",
  "CLAUDE_WORKING_DIR",
  "GITHUB_WORKSPACE",
  "RUNNER_TEMP",
]);

export type ActionInputs = Readonly<Record<string, string | undefined>>;

/**
 * Copies the known action inputs out of an environment snapshot.
 *
 * Unknown keys are dropped so unrelated environment values (credentials the
 * action does not read as an input, runner internals) are not handed to the
 * normalizer. Values are kept verbatim, including empty strings: the
 * `default`/`env` distinction is decided later by the normalizer, not here.
 */
export function collectActionInputs(
  env: Readonly<Record<string, string | undefined>>,
): ActionInputs {
  const collected: Record<string, string | undefined> = {};

  for (const name of [
    ...LEGACY_INPUT_NAMES,
    ...AGENT_CONTRACT_INPUT_NAMES,
    ...CREDENTIAL_INPUT_NAMES,
  ]) {
    const key = `INPUT_${name.toUpperCase()}`;
    const value = env[key];
    if (value !== undefined) {
      collected[key] = value;
    }
  }

  for (const name of NAMED_ENVIRONMENT_NAMES) {
    const value = env[name];
    if (value !== undefined) {
      collected[name] = value;
    }
  }

  return Object.freeze(collected);
}

/**
 * Reads one input the way `normalizeAgentInputs()` does: the exact field name
 * wins over `INPUT_*`, and blank means absent. The source label is returned so
 * metadata and diagnostics can show where a value came from.
 */
export function readActionInput(
  inputs: ActionInputs,
  name: string,
): { readonly value?: string; readonly source: InputSource } {
  const explicit = inputs[name];
  if (hasText(explicit)) {
    return { value: explicit, source: "explicit" };
  }
  const fromEnv = inputs[`INPUT_${name.toUpperCase()}`];
  if (hasText(fromEnv)) {
    return { value: fromEnv, source: "env" };
  }
  return { source: "default" };
}

/**
 * True when these inputs would select the backend-neutral agent contract, so a
 * trusted host context is required before anything is normalized, created or
 * written.
 *
 * This mirrors the normalizer's branch decision (`backend !== "claude"` or an
 * effective generic input). Invalid values are left to
 * `normalizeAgentInputs()`: this preflight only decides whether the entry point
 * may proceed without a host, so it must not turn a precise input error into a
 * host error. A value that is present but invalid therefore still requires the
 * host here, and the normalizer then reports the real problem.
 */
export function requiresTrustedHostContext(inputs: ActionInputs): boolean {
  const backend = readActionInput(inputs, "agent_backend")
    .value?.trim()
    .toLowerCase();
  if (backend === "codex" || backend === "codebuddy") {
    return true;
  }
  if (backend !== undefined && backend !== "claude" && backend !== "cc") {
    // Unknown backends are rejected by the normalizer, not here.
    return false;
  }

  const executionFormat = readActionInput(inputs, "execution_format")
    .value?.trim()
    .toLowerCase();
  if (executionFormat === "normalized-v1") {
    return true;
  }

  const installPolicy = readActionInput(inputs, "install_policy")
    .value?.trim()
    .toLowerCase();
  if (installPolicy !== undefined && installPolicy !== "auto") {
    return true;
  }

  const captureNativeOutput = readActionInput(inputs, "capture_native_output")
    .value?.trim()
    .toLowerCase();
  if (captureNativeOutput === "true") {
    return true;
  }

  const agentArgs = readActionInput(inputs, "agent_args").value;
  if (agentArgs !== undefined && parsedArgsAreNonEmpty(agentArgs)) {
    return true;
  }

  return [
    "agent_version",
    "path_to_agent_executable",
    "agent_config",
    "working_directory",
    "model",
    "output_schema_file",
    "resume_session",
  ].some((field) => readActionInput(inputs, field).value !== undefined);
}

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

/** `[]` is an empty override; anything else selects the agent contract. */
function parsedArgsAreNonEmpty(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return !Array.isArray(parsed) || parsed.length > 0;
  } catch {
    // Invalid JSON is rejected by the normalizer with a precise message.
    return false;
  }
}
