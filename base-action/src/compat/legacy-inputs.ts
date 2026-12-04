/**
 * Backward-compatible input normalization for the standalone base action.
 *
 * This is a mapping layer: it decides whether inputs keep the legacy Claude
 * contract or select the backend-neutral one, and describes the request. It
 * never reads `process.env`; legacy environment values (`CLAUDE_WORKING_DIR`,
 * `GITHUB_WORKSPACE`, `ANTHROPIC_MODEL`) must be passed in `raw` explicitly.
 *
 * MCP definitions in `agent_config` are user definitions only. Trusted host
 * servers, credential grants and protected IDs are merged in a host layer.
 */
import { readFile, stat } from "fs/promises";
import { isAbsolute, resolve } from "path";
import { z } from "zod";
import { legacyInlinePromptPath } from "../temp-paths";

import {
  ContractValidationError,
  sanitizeContractPath,
  parseAgentRunRequest,
  parseBackendOptions,
  parseMcpServerDefinition,
  policyProfileSchema,
  resumeHandleSchema,
} from "../contracts";
import type {
  AgentRunRequest,
  BackendId,
  ContractIssue,
  InstallPolicy,
  McpServerDefinition,
  PolicyProfile,
  ResumeHandle,
} from "../contracts";
import type { ClaudeOptions } from "../run-claude";

/** Where a normalized field came from. */
export type InputSource = "default" | "env" | "config" | "explicit";

export type NormalizedField =
  | "backend"
  | "executionFormat"
  | "version"
  | "executablePath"
  | "installPolicy"
  | "agentArgs"
  | "agentConfig"
  | "workingDirectory"
  | "model"
  | "timeoutSeconds"
  | "outputSchemaFile"
  | "resume"
  | "captureNativeOutput"
  | "prompt"
  | "policy"
  | "backendOptions"
  | "mcpServers";

export type NormalizedSources = Readonly<
  Partial<Record<NormalizedField, InputSource>>
>;

/** Fields a caller may replace as a default. `policy` is intentionally absent. */
export type DefaultableField =
  | "backend"
  | "executionFormat"
  | "installPolicy"
  | "captureNativeOutput"
  | "timeoutSeconds";

export interface NormalizeAgentInputsOptions {
  /** Absolute working directory. Relative values are rejected. */
  readonly cwd: string;
  /**
   * Absolute path to a unique run-owned prompt file for an inline agent
   * prompt. The entry point creates the file; this module never writes it.
   * Required when the agent contract gets an inline prompt and no
   * `prompt_file`.
   */
  readonly generatedPromptPath?: string;
  /** Optional provenance overrides; they never change normalized values. */
  readonly sources?: Partial<Record<NormalizedField, InputSource>>;
  /** Replacements for built-in non-security defaults; `policy` is rejected. */
  readonly defaults?: Partial<Record<DefaultableField, string>>;
}

/** What the entry point must do with the prompt; this module writes nothing. */
export type PromptIntent =
  | { readonly kind: "file"; readonly path: string }
  | {
      readonly kind: "inline";
      readonly text: string;
      readonly requestFile: string;
    };

export interface LegacyClaudeOptions extends ClaudeOptions {
  readonly settings?: string;
  readonly plugins?: string;
  readonly pluginMarketplaces?: string;
}

export interface NormalizedLegacyInputs {
  readonly mode: "legacy-claude";
  readonly backend: "claude";
  readonly sources: NormalizedSources;
  readonly legacyOptions: LegacyClaudeOptions;
  /** Absent when neither `prompt` nor `prompt_file` was supplied. */
  readonly promptIntent?: PromptIntent;
  readonly timeoutSeconds?: number;
}

export interface NormalizedNewInputs {
  readonly mode: "agent";
  readonly backend: BackendId;
  readonly sources: NormalizedSources;
  readonly request: AgentRunRequest;
  readonly promptIntent: PromptIntent;
}

export type NormalizedAgentInputs =
  | NormalizedLegacyInputs
  | NormalizedNewInputs;

const F = {
  backend: "agent_backend",
  version: "agent_version",
  executablePath: "path_to_agent_executable",
  installPolicy: "install_policy",
  agentArgs: "agent_args",
  agentConfig: "agent_config",
  workingDirectory: "working_directory",
  model: "model",
  timeout: "timeout_seconds",
  schema: "output_schema_file",
  resume: "resume_session",
  executionFormat: "execution_format",
  captureNativeOutput: "capture_native_output",
  prompt: "prompt",
  promptFile: "prompt_file",
  showFullOutput: "show_full_output",
  claudeArgs: "claude_args",
  settings: "settings",
  plugins: "plugins",
  pluginMarketplaces: "plugin_marketplaces",
  pathToClaude: "path_to_claude_code_executable",
  allowedTools: "allowed_tools",
  disallowedTools: "disallowed_tools",
  maxTurns: "max_turns",
  mcpConfig: "mcp_config",
  systemPrompt: "system_prompt",
  appendSystemPrompt: "append_system_prompt",
  fallbackModel: "fallback_model",
} as const;

const CLAUDE_ONLY_INPUTS = (
  "claude_args settings plugins plugin_marketplaces path_to_claude_code_executable " +
  "allowed_tools disallowed_tools max_turns mcp_config system_prompt " +
  "append_system_prompt fallback_model"
).split(" ");

const CLAUDE_CREDENTIAL_INPUTS = (
  "anthropic_api_key claude_code_oauth_token anthropic_federation_rule_id " +
  "anthropic_organization_id anthropic_service_account_id " +
  "anthropic_workspace_id anthropic_oidc_audience"
).split(" ");

const CLOUD_ROUTING_INPUTS = ["use_bedrock", "use_vertex", "use_foundry"];

const DEFAULTABLE_FIELDS: ReadonlySet<string> = new Set(
  "backend executionFormat installPolicy captureNativeOutput timeoutSeconds".split(
    " ",
  ),
);

const INSTALL_POLICIES: readonly InstallPolicy[] = [
  "auto",
  "managed",
  "preinstalled",
];

const EXECUTION_FORMATS = ["auto", "legacy-claude", "normalized-v1"] as const;
type ExecutionFormat = (typeof EXECUTION_FORMATS)[number];

const NEW_CONTRACT_DEFAULT_TIMEOUT_SECONDS = 1800;
const MAX_AGENT_CONFIG_BYTES = 1024 * 1024;

/**
 * Runner- and legacy-owned flags. `agent_args` may not carry these, including
 * `--flag=value`, short aliases and flags that would relax a policy.
 */
const RESERVED_ARG_FLAGS: ReadonlySet<string> = new Set(
  (
    "agent backend capture-native-output cd c continue cwd disallowed-tools " +
    "disallowedTools execution-format install-policy json-schema m max-turns " +
    "mcp-config model output-format output-schema p permission permission-mode " +
    "policy profile prompt resume r schema settings timeout timeout-seconds " +
    "version working-directory allowed-tools allowedTools add-dir " +
    "append-system-prompt system-prompt fallback-model session fork-session " +
    "config dangerously-bypass-approvals-and-sandbox full-auto yolo"
  ).split(/\s+/),
);

/**
 * The complete `agent_args` allowlist. Adapters must extend this table before
 * accepting a new flag so the normalizer and adapter cannot disagree.
 */
const BACKEND_ARG_FLAGS: Readonly<Record<BackendId, ReadonlySet<string>>> = {
  claude: new Set(),
  codex: new Set(["sandbox", "approval"]),
  codebuddy: new Set(),
};

/** Trusted-host policy fields a user configuration may never carry. */
const TRUSTED_HOST_KEYS: ReadonlySet<string> = new Set(
  (
    "host trustedHost hostPolicy trustedHostPolicy stateJournalRoot " +
    "approvedWorkspaceRoots approvedTempRoots protectedMcpServerIds " +
    "toolEnvGrants verifiedExternalControls enforcedNativeDenyRules"
  ).split(" "),
);

export async function normalizeAgentInputs(
  raw: Readonly<Record<string, string | undefined>>,
  options: NormalizeAgentInputsOptions,
): Promise<NormalizedAgentInputs> {
  const cwd = requireAbsoluteCwd(options.cwd);
  validateDefaultKeys(options.defaults);

  const reader = new InputReader(raw);
  const backend = resolveBackend(reader, options);
  const executionFormat = resolveExecutionFormat(reader, options);
  const installPolicy = resolveInstallPolicy(reader, options);
  const captureNativeOutput = resolveCaptureNativeOutput(reader, options);
  const timeoutSeconds = resolveTimeoutSeconds(reader, options);
  const workingDirectory = resolveWorkingDirectory(reader, backend, cwd);
  const agentArgs = parseAgentArgs(reader.get(F.agentArgs).value, backend);

  assertCompatConflicts(reader);
  if (executionFormat === "legacy-claude" && backend !== "claude") {
    fail(
      "UNSUPPORTED_CAPABILITY",
      `${backend} rejects execution_format "legacy-claude"`,
    );
  }

  const newContract =
    backend !== "claude" ||
    hasEffectiveGenericInput(reader, {
      executionFormat,
      installPolicy,
      captureNativeOutput,
      agentArgs,
    });

  const sources = buildSources(reader, options, timeoutSeconds);
  const promptIntent = buildPromptIntent(
    reader,
    cwd,
    newContract,
    options.generatedPromptPath,
    raw,
  );

  if (!newContract) {
    return {
      mode: "legacy-claude",
      backend: "claude",
      sources,
      legacyOptions: buildLegacyOptions(reader),
      ...(promptIntent !== undefined && { promptIntent }),
      ...(timeoutSeconds !== undefined && { timeoutSeconds }),
    };
  }

  return normalizeNewContract({
    reader,
    options,
    backend,
    cwd,
    workingDirectory,
    executionFormat,
    installPolicy,
    captureNativeOutput,
    timeoutSeconds,
    agentArgs,
    promptIntent,
    sources,
  });
}

interface InputValue {
  readonly value?: string;
  readonly source: InputSource;
}

/** Reads known fields; the public name wins over `INPUT_*`, empty is absent. */
class InputReader {
  private readonly cache = new Map<string, InputValue>();

  constructor(
    private readonly raw: Readonly<Record<string, string | undefined>>,
  ) {}

  get(field: string): InputValue {
    const cached = this.cache.get(field);
    if (cached !== undefined) return cached;

    const explicit = this.raw[field];
    const env = this.raw[`INPUT_${field.toUpperCase()}`];
    const resolved: InputValue = hasText(explicit)
      ? { value: explicit, source: "explicit" }
      : hasText(env)
        ? { value: env, source: "env" }
        : { source: "default" };
    this.cache.set(field, resolved);
    return resolved;
  }

  /** Reads an exact environment-style name; never `process.env`. */
  named(name: string): InputValue {
    const key = `#${name}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    const value = this.raw[name];
    const resolved: InputValue = hasText(value)
      ? { value, source: "env" }
      : { source: "default" };
    this.cache.set(key, resolved);
    return resolved;
  }
}

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function fail(
  code: ContractValidationError["code"],
  message: string,
  issues?: readonly ContractIssue[],
): never {
  throw new ContractValidationError(
    code,
    message,
    issues === undefined ? undefined : { issues },
  );
}

function requireAbsoluteCwd(value: string): string {
  if (!isAbsolute(value)) {
    fail("INVALID_INPUT", "options.cwd must be an absolute path");
  }
  return value;
}

function validateDefaultKeys(
  defaults: NormalizeAgentInputsOptions["defaults"],
): void {
  for (const key of Object.keys(defaults ?? {})) {
    if (!DEFAULTABLE_FIELDS.has(key)) {
      fail(
        "INVALID_INPUT",
        "options.defaults contains a field that is not defaultable",
      );
    }
  }
}

function resolveBackend(
  reader: InputReader,
  options: NormalizeAgentInputsOptions,
): BackendId {
  const raw = reader.get(F.backend).value ?? options.defaults?.backend;
  if (!hasText(raw)) return "claude";

  switch (raw.trim().toLowerCase()) {
    case "claude":
    case "cc":
      return "claude";
    case "codex":
      return "codex";
    case "codebuddy":
      return "codebuddy";
    default:
      fail(
        "INVALID_INPUT",
        "agent_backend must be one of claude, cc, codex or codebuddy",
      );
  }
}

function resolveExecutionFormat(
  reader: InputReader,
  options: NormalizeAgentInputsOptions,
): ExecutionFormat {
  const raw =
    reader.get(F.executionFormat).value ?? options.defaults?.executionFormat;
  if (!hasText(raw)) return "auto";

  const value = raw.trim().toLowerCase();
  if ((EXECUTION_FORMATS as readonly string[]).includes(value)) {
    return value as ExecutionFormat;
  }
  fail(
    "INVALID_INPUT",
    "execution_format must be auto, legacy-claude or normalized-v1",
  );
}

function resolveInstallPolicy(
  reader: InputReader,
  options: NormalizeAgentInputsOptions,
): InstallPolicy {
  const raw =
    reader.get(F.installPolicy).value ?? options.defaults?.installPolicy;
  if (!hasText(raw)) return "auto";

  const value = raw.trim().toLowerCase();
  if ((INSTALL_POLICIES as readonly string[]).includes(value)) {
    return value as InstallPolicy;
  }
  fail("INVALID_INPUT", "install_policy must be auto, managed or preinstalled");
}

function resolveCaptureNativeOutput(
  reader: InputReader,
  options: NormalizeAgentInputsOptions,
): boolean {
  const raw =
    reader.get(F.captureNativeOutput).value ??
    options.defaults?.captureNativeOutput;
  if (!hasText(raw)) return false;

  const value = raw.trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  fail("INVALID_INPUT", "capture_native_output must be true or false");
}

function resolveTimeoutSeconds(
  reader: InputReader,
  options: NormalizeAgentInputsOptions,
): number | undefined {
  const raw = reader.get(F.timeout).value ?? options.defaults?.timeoutSeconds;
  if (!hasText(raw)) return undefined;

  const value = raw.trim();
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    fail("INVALID_INPUT", "timeout_seconds must be a positive integer");
  }
  return Number(value);
}

function resolveWorkingDirectory(
  reader: InputReader,
  backend: BackendId,
  cwd: string,
): string {
  const explicit = reader.get(F.workingDirectory).value;
  if (explicit !== undefined) return absoluteFrom(cwd, explicit.trim());

  const legacyDir = reader.named("CLAUDE_WORKING_DIR").value;
  if (legacyDir !== undefined) {
    if (backend !== "claude") {
      fail(
        "UNSUPPORTED_CAPABILITY",
        `CLAUDE_WORKING_DIR cannot select a working directory for ${backend}`,
      );
    }
    return absoluteFrom(cwd, legacyDir.trim());
  }

  const workspace = reader.named("GITHUB_WORKSPACE").value;
  if (backend === "claude" && workspace !== undefined) {
    return absoluteFrom(cwd, workspace.trim());
  }
  return resolve(cwd);
}

/**
 * On the agent path, `prompt_file` wins over inline text; the legacy path
 * keeps preparePrompt's mutual exclusion. An inline agent prompt needs the
 * entry-owned unique `generatedPromptPath`; the historical fixed file is kept
 * only in the legacy branch.
 */
function buildPromptIntent(
  reader: InputReader,
  cwd: string,
  newContract: boolean,
  generatedPromptPath: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): PromptIntent | undefined {
  const promptFile = reader.get(F.promptFile).value;
  const prompt = reader.get(F.prompt).value;
  if (!newContract && promptFile !== undefined && prompt !== undefined) {
    fail(
      "INVALID_INPUT",
      "Both 'prompt' and 'prompt_file' were provided. Please specify only one.",
    );
  }
  if (promptFile !== undefined) {
    return { kind: "file", path: absoluteFrom(cwd, promptFile.trim()) };
  }

  if (prompt === undefined) return undefined;

  if (!newContract) {
    return {
      kind: "inline",
      text: prompt,
      requestFile: legacyInlinePromptPath(env),
    };
  }

  if (generatedPromptPath === undefined || !isAbsolute(generatedPromptPath)) {
    fail(
      "INVALID_INPUT",
      "options.generatedPromptPath must be an absolute path for an inline agent prompt",
    );
  }
  return { kind: "inline", text: prompt, requestFile: generatedPromptPath };
}

function absoluteFrom(base: string, value: string): string {
  return isAbsolute(value) ? value : resolve(base, value);
}

function assertCompatConflicts(reader: InputReader): void {
  const agentArgs = reader.get(F.agentArgs).value;
  if (
    agentArgs !== undefined &&
    parsedArgsAreNonEmpty(agentArgs) &&
    reader.get(F.claudeArgs).value !== undefined
  ) {
    fail(
      "INVALID_INPUT",
      "agent_args and claude_args cannot both be used; [] counts as empty",
    );
  }

  if (
    reader.get(F.executablePath).value !== undefined &&
    reader.get(F.pathToClaude).value !== undefined
  ) {
    fail(
      "INVALID_INPUT",
      "path_to_agent_executable and path_to_claude_code_executable cannot both be set",
    );
  }
}

function parsedArgsAreNonEmpty(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return !Array.isArray(parsed) || parsed.length > 0;
  } catch {
    return true;
  }
}

function hasEffectiveGenericInput(
  reader: InputReader,
  scaled: {
    readonly executionFormat: ExecutionFormat;
    readonly installPolicy: InstallPolicy;
    readonly captureNativeOutput: boolean;
    readonly agentArgs: { readonly argv: readonly string[] };
  },
): boolean {
  return (
    scaled.executionFormat === "normalized-v1" ||
    scaled.installPolicy !== "auto" ||
    scaled.captureNativeOutput ||
    scaled.agentArgs.argv.length > 0 ||
    [
      F.version,
      F.executablePath,
      F.agentConfig,
      F.workingDirectory,
      F.model,
      F.schema,
      F.resume,
    ].some((field) => reader.get(field).value !== undefined)
  );
}

interface ParsedAgentArgs {
  readonly argv: readonly string[];
  /** Native option keys the args target, used to detect config duplicates. */
  readonly nativeKeys: ReadonlySet<string>;
}

function parseAgentArgs(
  raw: string | undefined,
  backend: BackendId,
): ParsedAgentArgs {
  if (!hasText(raw)) return { argv: [], nativeKeys: new Set() };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("INVALID_INPUT", "agent_args must be a JSON array of argument tokens");
  }
  if (!Array.isArray(parsed)) {
    fail("INVALID_INPUT", "agent_args must be a JSON array of argument tokens");
  }
  for (const token of parsed) {
    if (typeof token !== "string" || !isArgToken(token)) {
      fail(
        "INVALID_INPUT",
        "agent_args must contain non-empty tokens without NUL, CR or LF",
      );
    }
  }

  const tokens = parsed as string[];
  const allowed = BACKEND_ARG_FLAGS[backend];
  const nativeKeys = new Set<string>();

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] as string;
    if (!token.startsWith("-")) {
      fail(
        "INVALID_INPUT",
        "agent_args must not contain positional arguments or subcommands",
      );
    }

    const { name, inlineValue } = splitArg(token);
    if (name.length === 0) {
      fail("INVALID_INPUT", "agent_args contains an empty option");
    }
    if (RESERVED_ARG_FLAGS.has(name)) {
      fail(
        "INVALID_INPUT",
        `agent_args must not set runner-owned option --${name}`,
      );
    }
    if (!allowed.has(name)) {
      fail(
        "UNSUPPORTED_CAPABILITY",
        `agent_args contains an option that is not supported for ${backend}`,
      );
    }

    let value = inlineValue;
    if (value === undefined) {
      const next = tokens[index + 1];
      if (next === undefined || next.startsWith("-")) {
        fail("INVALID_INPUT", `agent_args option --${name} requires a value`);
      }
      value = next;
      index++;
    }
    assertNativeOptionValue(backend, name, value);
    if (nativeKeys.has(name)) {
      fail("INVALID_INPUT", `agent_args repeats the native option --${name}`);
    }
    nativeKeys.add(name);
  }

  return { argv: tokens, nativeKeys };
}

function isArgToken(token: string): boolean {
  return token.length > 0 && !/[\u0000\n\r]/.test(token);
}

function splitArg(token: string): { name: string; inlineValue?: string } {
  const body = token.startsWith("--") ? token.slice(2) : token.slice(1);
  const separator = body.indexOf("=");
  return separator === -1
    ? { name: body }
    : {
        name: body.slice(0, separator),
        inlineValue: body.slice(separator + 1),
      };
}

function assertNativeOptionValue(
  backend: BackendId,
  name: string,
  value: string,
): void {
  try {
    parseBackendOptions(backend, { [name]: value });
  } catch {
    // Never echo the value: it may be a mis-pasted credential.
    fail(
      "UNSUPPORTED_CAPABILITY",
      `agent_args option --${name} has a value that ${backend} does not support`,
    );
  }
}

function buildLegacyOptions(reader: InputReader): LegacyClaudeOptions {
  const value = (field: string) => reader.get(field).value;
  return {
    claudeArgs: value(F.claudeArgs),
    allowedTools: value(F.allowedTools),
    disallowedTools: value(F.disallowedTools),
    maxTurns: value(F.maxTurns),
    mcpConfig: value(F.mcpConfig),
    systemPrompt: value(F.systemPrompt),
    appendSystemPrompt: value(F.appendSystemPrompt),
    fallbackModel: value(F.fallbackModel),
    model: reader.named("ANTHROPIC_MODEL").value,
    pathToClaudeCodeExecutable: value(F.pathToClaude),
    showFullOutput: value(F.showFullOutput),
    settings: value(F.settings),
    plugins: value(F.plugins),
    pluginMarketplaces: value(F.pluginMarketplaces),
  };
}

interface NewContractContext {
  readonly reader: InputReader;
  readonly options: NormalizeAgentInputsOptions;
  readonly backend: BackendId;
  readonly cwd: string;
  readonly workingDirectory: string;
  readonly executionFormat: ExecutionFormat;
  readonly installPolicy: InstallPolicy;
  readonly captureNativeOutput: boolean;
  readonly timeoutSeconds: number | undefined;
  readonly agentArgs: ParsedAgentArgs;
  readonly promptIntent: PromptIntent | undefined;
  readonly sources: NormalizedSources;
}

async function normalizeNewContract(
  context: NewContractContext,
): Promise<NormalizedNewInputs> {
  const { reader, backend, promptIntent } = context;
  if (promptIntent === undefined) {
    fail(
      "INVALID_INPUT",
      "prompt or prompt_file is required for the agent contract",
    );
  }

  assertNoClaudeOnlyInputs(reader, backend);

  const config = await loadAgentConfig(
    reader.get(F.agentConfig).value,
    context.workingDirectory,
  );
  if (config === undefined) {
    fail(
      "INVALID_INPUT",
      "agent_config with schemaVersion 1 and policy.profile is required for the agent contract",
    );
  }

  const backendOptions = resolveBackendOptions(
    backend,
    config.backendOptions,
    context.agentArgs.nativeKeys,
  );
  const resume = parseResume(reader.get(F.resume).value, backend);
  const outputSchemaFile = await resolveExistingSchemaFile(
    context.cwd,
    reader.get(F.schema).value,
  );
  const executableValue = reader.get(F.executablePath).value;
  const executablePath =
    executableValue === undefined
      ? undefined
      : absoluteFrom(context.cwd, executableValue.trim());

  const request = buildAgentRequest({
    context,
    config,
    backendOptions,
    resume,
    outputSchemaFile,
    executablePath,
    promptIntent,
  });

  const sources: NormalizedSources = {
    ...context.sources,
    policy: "config",
    backendOptions: "config",
    ...(context.timeoutSeconds === undefined && { timeoutSeconds: "default" }),
    ...(config.mcpServers !== undefined && { mcpServers: "config" }),
    ...(resume !== undefined && { resume: reader.get(F.resume).source }),
    ...(outputSchemaFile !== undefined && {
      outputSchemaFile: reader.get(F.schema).source,
    }),
    ...context.options.sources,
  };

  return { mode: "agent", backend, sources, request, promptIntent };
}

/**
 * The new contract has no legacy option converter yet. Every Claude-only input
 * is rejected on the agent path instead of being silently ignored; the legacy
 * branch still consumes them.
 */
function assertNoClaudeOnlyInputs(
  reader: InputReader,
  backend: BackendId,
): void {
  for (const field of [...CLAUDE_ONLY_INPUTS, ...CLAUDE_CREDENTIAL_INPUTS]) {
    if (reader.get(field).value !== undefined) {
      fail(
        "UNSUPPORTED_CAPABILITY",
        `${field} is a legacy Claude option and has no compatibility converter on the agent contract`,
      );
    }
  }

  for (const field of CLOUD_ROUTING_INPUTS) {
    const value = reader.get(field).value;
    if (value !== undefined && isTrue(value)) {
      fail(
        "UNSUPPORTED_CAPABILITY",
        `${field} is Claude cloud routing and cannot be used with ${backend}`,
      );
    }
  }
}

function isTrue(raw: string): boolean {
  return raw.trim().toLowerCase() === "true";
}

interface AgentConfig {
  readonly profile: PolicyProfile;
  readonly backendOptions: Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  readonly mcpServers?: readonly McpServerDefinition[];
}

const agentConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    policy: z.object({ profile: policyProfileSchema }).strict(),
    backendOptions: z
      .record(z.string(), z.record(z.string(), z.unknown()))
      .optional(),
    mcpServers: z.array(z.unknown()).optional(),
  })
  .strict();

async function loadAgentConfig(
  value: string | undefined,
  cwd: string,
): Promise<AgentConfig | undefined> {
  if (!hasText(value)) return undefined;

  const text = await readAgentConfigFile(value, cwd);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    fail("INVALID_INPUT", "agent_config is not valid JSON");
  }
  return parseAgentConfig(parsed);
}

/** Reads a config file path. Inline JSON is not accepted. */
async function readAgentConfigFile(
  value: string,
  cwd: string,
): Promise<string> {
  const trimmed = value.trim();
  if (looksLikeSecretLiteral(trimmed)) {
    fail(
      "INVALID_INPUT",
      "agent_config must be a file path, not a secret literal",
    );
  }

  const path = absoluteFrom(cwd, trimmed);
  let info;
  try {
    info = await stat(path);
  } catch {
    fail("INVALID_INPUT", "agent_config file is not readable");
  }
  if (!info.isFile()) {
    fail("INVALID_INPUT", "agent_config must be a file");
  }
  if (info.size > MAX_AGENT_CONFIG_BYTES) {
    fail("INVALID_INPUT", "agent_config exceeds the maximum file size");
  }

  try {
    return await readFile(path, "utf8");
  } catch {
    fail("INVALID_INPUT", "agent_config file is not readable");
  }
}

function parseAgentConfig(input: unknown): AgentConfig {
  if (!isRecord(input)) {
    fail("INVALID_INPUT", "agent_config must be a JSON object");
  }
  for (const key of Object.keys(input)) {
    if (TRUSTED_HOST_KEYS.has(key)) {
      fail(
        "UNSUPPORTED_POLICY",
        "agent_config must not contain a trusted host context",
      );
    }
  }

  assertNoSecretLiterals(input, 0);

  const result = agentConfigSchema.safeParse(input);
  if (!result.success) {
    // Contract error shape with shape-only issues: no raw Zod cause and no
    // Zod message, which can echo an enum's received value.
    const issues: ContractIssue[] = result.error.issues.map((issue) => ({
      path: sanitizeContractPath(issue.path),
      message: "invalid value",
    }));
    fail("INVALID_INPUT", "agent_config is invalid", issues);
  }

  const mcpServerIds = new Set<string>();
  const mcpServers = result.data.mcpServers?.map((server, index) => {
    let definition: McpServerDefinition;
    try {
      definition = parseMcpServerDefinition(server);
    } catch {
      fail(
        "INVALID_INPUT",
        `agent_config.mcpServers[${index}] is not a valid user MCP definition`,
      );
    }
    if (mcpServerIds.has(definition.id)) {
      fail(
        "INVALID_INPUT",
        `agent_config.mcpServers[${index}] has a duplicate id`,
      );
    }
    mcpServerIds.add(definition.id);
    return definition;
  });

  return {
    profile: result.data.policy.profile,
    backendOptions: result.data.backendOptions ?? {},
    ...(mcpServers !== undefined && { mcpServers }),
  };
}

const MAX_SECRET_SCAN_DEPTH = 32;

function assertNoSecretLiterals(value: unknown, depth: number): void {
  if (depth > MAX_SECRET_SCAN_DEPTH) {
    fail("INVALID_INPUT", "agent_config is nested too deeply");
  }
  if (typeof value === "string") {
    if (looksLikeSecretLiteral(value)) {
      fail("INVALID_INPUT", "agent_config contains a secret-like literal");
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry) => assertNoSecretLiterals(entry, depth + 1));
    return;
  }
  if (isRecord(value)) {
    for (const entry of Object.values(value)) {
      assertNoSecretLiterals(entry, depth + 1);
    }
  }
}

const SECRET_PREFIX_PATTERN =
  /^(?:sk-|pk-|pk_|rk_|ghp_|gho_|ghu_|ghs_|github_pat_|xox[abp]-|AKIA|ASIA)/i;
const JWT_PATTERN = /^eyJ[A-Za-z0-9_-]+\./;
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

function looksLikeSecretLiteral(value: string): boolean {
  return (
    SECRET_PREFIX_PATTERN.test(value) ||
    JWT_PATTERN.test(value) ||
    PRIVATE_KEY_PATTERN.test(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveBackendOptions(
  backend: BackendId,
  configOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  argNativeKeys: ReadonlySet<string>,
): Readonly<Record<string, unknown>> {
  for (const [id, options] of Object.entries(configOptions)) {
    if (id !== backend && Object.keys(options).length > 0) {
      fail(
        "UNSUPPORTED_CAPABILITY",
        `agent_config.backendOptions for other backends must be empty for backend ${backend}`,
      );
    }
  }

  const current = configOptions[backend] ?? {};
  for (const key of Object.keys(current)) {
    if (argNativeKeys.has(key)) {
      fail(
        "INVALID_INPUT",
        `agent_args and agent_config.backendOptions both set ${key}`,
      );
    }
  }

  try {
    return parseBackendOptions(backend, current);
  } catch {
    fail(
      "UNSUPPORTED_CAPABILITY",
      `agent_config.backendOptions.${backend} is not supported`,
    );
  }
}

function parseResume(
  value: string | undefined,
  backend: BackendId,
): ResumeHandle | undefined {
  if (!hasText(value)) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    fail(
      "INVALID_INPUT",
      "resume_session must be a JSON object with backend and id",
    );
  }
  const result = resumeHandleSchema.safeParse(parsed);
  if (!result.success) {
    fail(
      "INVALID_INPUT",
      "resume_session must be a JSON object with backend and id",
    );
  }
  if (result.data.backend !== backend) {
    fail(
      "INVALID_INPUT",
      "resume_session.backend must match the selected agent_backend",
    );
  }
  return result.data;
}

async function resolveExistingSchemaFile(
  cwd: string,
  value: string | undefined,
): Promise<string | undefined> {
  if (!hasText(value)) return undefined;

  const path = absoluteFrom(cwd, value.trim());
  let info;
  try {
    info = await stat(path);
  } catch {
    fail(
      "INVALID_INPUT",
      "output_schema_file does not exist or is not accessible",
    );
  }
  if (!info.isFile()) {
    fail("INVALID_INPUT", "output_schema_file must be a file");
  }
  return path;
}

interface BuildRequestContext {
  readonly context: NewContractContext;
  readonly config: AgentConfig;
  readonly backendOptions: Readonly<Record<string, unknown>>;
  readonly resume: ResumeHandle | undefined;
  readonly outputSchemaFile: string | undefined;
  readonly executablePath: string | undefined;
  readonly promptIntent: PromptIntent;
}

function buildAgentRequest({
  context,
  config,
  backendOptions,
  resume,
  outputSchemaFile,
  executablePath,
  promptIntent,
}: BuildRequestContext): AgentRunRequest {
  const { reader, backend } = context;
  const requestFile =
    promptIntent.kind === "file" ? promptIntent.path : promptIntent.requestFile;
  const model = reader.get(F.model).value;
  const version = reader.get(F.version).value;

  const request: AgentRunRequest = {
    backend,
    cwd: context.workingDirectory,
    prompt: { requestFile },
    installation: {
      policy: context.installPolicy,
      ...(version !== undefined && { version: version.trim() }),
      ...(executablePath !== undefined && { executablePath }),
    },
    ...(model !== undefined && { model: model.trim() }),
    argv: context.agentArgs.argv,
    timeoutSeconds:
      context.timeoutSeconds ?? NEW_CONTRACT_DEFAULT_TIMEOUT_SECONDS,
    ...(resume !== undefined && { resume }),
    ...(outputSchemaFile !== undefined && { outputSchemaFile }),
    executionFormat: resolveRequestExecutionFormat(
      context.executionFormat,
      backend,
    ),
    captureNativeOutput: context.captureNativeOutput,
    policy: { profile: config.profile, requiredControls: [] },
    ...(config.mcpServers !== undefined && { mcpServers: config.mcpServers }),
    backendOptions,
  };

  return parseAgentRunRequest(request);
}

function resolveRequestExecutionFormat(
  format: ExecutionFormat,
  backend: BackendId,
): ExecutionFormat {
  if (format !== "auto") return format;
  return backend === "claude" ? "legacy-claude" : "normalized-v1";
}

/** Records only source labels, never prompt text or other input values. */
function buildSources(
  reader: InputReader,
  options: NormalizeAgentInputsOptions,
  timeoutSeconds: number | undefined,
): NormalizedSources {
  const sources: Partial<Record<NormalizedField, InputSource>> = {
    backend: reader.get(F.backend).source,
    executionFormat: reader.get(F.executionFormat).source,
    installPolicy: reader.get(F.installPolicy).source,
    captureNativeOutput: reader.get(F.captureNativeOutput).source,
  };

  if (timeoutSeconds !== undefined) {
    sources.timeoutSeconds = reader.get(F.timeout).source;
  }

  const fields: readonly (readonly [NormalizedField, string])[] = [
    ["version", F.version],
    ["executablePath", F.executablePath],
    ["agentArgs", F.agentArgs],
    ["agentConfig", F.agentConfig],
    ["workingDirectory", F.workingDirectory],
    ["model", F.model],
    ["outputSchemaFile", F.schema],
    ["resume", F.resume],
  ];
  for (const [field, input] of fields) {
    const resolved = reader.get(input);
    if (resolved.value !== undefined) sources[field] = resolved.source;
  }

  const promptFile = reader.get(F.promptFile);
  const prompt = reader.get(F.prompt);
  if (promptFile.value !== undefined) {
    sources.prompt = promptFile.source;
  } else if (prompt.value !== undefined) {
    sources.prompt = prompt.source;
  }

  return { ...sources, ...options.sources };
}
