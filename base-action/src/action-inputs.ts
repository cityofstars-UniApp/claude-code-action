/** Managed input collection for the root Action and shared runner. */
export type InputSource = "default" | "env" | "config" | "explicit";

/** Inputs that configure the managed runner. */
export const MANAGED_INPUT_NAMES: readonly string[] = Object.freeze([
  "flow_id",
  "write_policy",
  "base_branch",
  "publication_concurrency_key",
  "agent_backend",
  "managed_pr",
  "managed_pr_context",
  "diagnostic_mode",
  "codex_main_model",
  "codex_subagent_model",
  "claude_main_model",
  "claude_subagent_model",
  "codebuddy_internet_environment",
  "model",
  "timeout_seconds",
  "max_parallel_nodes",
]);

const NAMED_ENVIRONMENT_NAMES: readonly string[] = Object.freeze([
  "AGENT_IMPLEMENTATION_AUTHORIZATION",
  "AGENT_ARTIFACT_SESSION",
  "GITHUB_WORKSPACE",
  "RUNNER_TEMP",
]);

export type ActionInputs = Readonly<Record<string, string | undefined>>;

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

export function collectActionInputs(
  env: Readonly<Record<string, string | undefined>>,
): ActionInputs {
  const collected: Record<string, string | undefined> = {};
  for (const name of MANAGED_INPUT_NAMES) {
    const key = `INPUT_${name.toUpperCase()}`;
    const value = env[key];
    if (value !== undefined) collected[key] = value;
  }
  for (const name of NAMED_ENVIRONMENT_NAMES) {
    const value = env[name];
    if (value !== undefined) collected[name] = value;
  }
  return Object.freeze(collected);
}

export function readActionInput(
  inputs: ActionInputs,
  name: string,
): { readonly value?: string; readonly source: InputSource } {
  const explicit = inputs[name];
  if (hasText(explicit)) return { value: explicit, source: "explicit" };
  const fromEnv = inputs[`INPUT_${name.toUpperCase()}`];
  if (hasText(fromEnv)) return { value: fromEnv, source: "env" };
  return { source: "default" };
}

/** Managed execution always requires the host-owned runner context. */
export function requiresTrustedHostContext(inputs: ActionInputs): boolean {
  return readActionInput(inputs, "agent_backend").value !== undefined;
}
