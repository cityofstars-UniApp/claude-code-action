/**
 * Managed agent execution for fixed Linux x64 CLI packages.
 *
 * The registry remains a candidate registry: this module never marks a
 * historical registry entry as verified. Every invocation proves the host's
 * bubblewrap runtime, installs the selected fixed package into a private run
 * directory, and probes the resulting executable and version before any API
 * credential is read from `process.env`.
 */
import { constants } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import {
  access,
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { readActionInput } from "../base-action/src/action-inputs";
import {
  agentCliArguments,
  claudeCliPermissionMode,
  executeAgentCli,
  type AgentFlowCliOptions,
  type AgentWorkspaceToolsCliOptions,
} from "../base-action/src/backends/cli-stream";
import {
  ContractValidationError,
  createTrustedHostContext,
  parseAgentRunRequest,
  parseBackendEvent,
} from "../base-action/src/contracts";
import type {
  AgentBackend,
  AgentRunOutcome,
  AgentRunRequest,
  BackendDescriptor,
  BackendEvent,
  BackendExecutionResult,
  PreparedBackend,
  RunErrorCode,
  TrustedHostContext,
} from "../base-action/src/contracts";
import { createAgentRunner } from "../base-action/src/run-agent";
import { CONTEXT_MOUNT_TARGET } from "../base-action/src/runtime/context-mount";
import { settleWithin } from "../base-action/src/runtime/cleanup";
import {
  probeIsolatedCli,
  spawnIsolatedCli,
  type IsolatedCliProcess,
} from "../base-action/src/runtime/isolated-cli";
import type { FakeCliInvocation } from "../base-action/src/backends/fake/types";
import type { IsolatedCliMount } from "../base-action/src/runtime/mount-plan";
import {
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
  RESULT_SOCKET_TARGET,
} from "../base-action/src/runtime/result-ipc-contract";
import {
  CODEX_GATEWAY_TOKEN_ENV,
  gatewayCliOptions,
} from "./codex/gateway-config";
import { qualifiedResultToolNames } from "./mcp/result-broker";
import { startResponsesGateway } from "./codex/responses-gateway";
import { startClaudeMessagesGateway } from "./claude/messages-gateway";
import {
  createBestEffortDiagnosticSession,
  type DiagnosticModels,
  type DiagnosticMode,
  type DiagnosticRepositoryContext,
  type DiagnosticSession,
} from "./diagnostics/session";
import {
  buildCodexModelCatalog,
  decideModelRouting,
  resolveModelPair,
  type ResolvedModelPair,
} from "./providers/model-routing";

export type ManagedAgentBackend = "claude" | "codex" | "codebuddy" | "fake";
export type ManagedAgentProfile = "read-only" | "workspace-write";

export interface ManagedRepositoryContext {
  readonly repository: string;
  readonly number: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly headPath: string;
  readonly basePath: string;
  readonly reviewPath: string;
  readonly changedFiles: number;
  readonly snapshotEntries: number;
  readonly snapshotBytes: number;
  readonly diffBytes: number;
  readonly allowedTools: readonly string[];
}

export interface ManagedAgentDiagnostics {
  readonly directory: string;
  readonly agentFile?: string;
  readonly summaryFile: string;
  readonly nativeFile?: string;
  readonly eventsFile?: string;
}

const MANAGED_AGENT_DIAGNOSTICS = Symbol("managed-agent-diagnostics");

interface DiagnosticCarrier {
  [MANAGED_AGENT_DIAGNOSTICS]?: ManagedAgentDiagnostics;
}

/** Attach diagnostics to the original execution error without changing its class. */
export function attachManagedAgentDiagnostics(
  error: unknown,
  diagnostics: ManagedAgentDiagnostics,
): Error {
  const carrier =
    error instanceof Error ? error : new Error(String(error), { cause: error });
  try {
    Object.defineProperty(carrier, MANAGED_AGENT_DIAGNOSTICS, {
      value: diagnostics,
      configurable: true,
      enumerable: false,
    });
    return carrier;
  } catch {
    const wrapped = new Error(carrier.message, { cause: carrier });
    Object.defineProperty(wrapped, MANAGED_AGENT_DIAGNOSTICS, {
      value: diagnostics,
      configurable: true,
      enumerable: false,
    });
    return wrapped;
  }
}

export function readManagedAgentDiagnostics(
  error: unknown,
): ManagedAgentDiagnostics | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  return (error as DiagnosticCarrier)[MANAGED_AGENT_DIAGNOSTICS];
}

export type ManagedAgentOutcome = AgentRunOutcome & {
  readonly diagnostics?: ManagedAgentDiagnostics;
};

export interface ManagedFlowHomeFile {
  readonly relativePath: string;
  readonly content: string;
  readonly mode?: number;
}

export interface ManagedFlowResultMcp {
  readonly serverId: string;
  /** Path visible inside the sandbox. It must be inside a mounted scope. */
  readonly socketPath: string;
}

export interface ManagedFlowOptions {
  readonly taskRoot: string;
  readonly mounts: readonly IsolatedCliMount[];
  readonly sharedRoots?: readonly string[];
  readonly workingDirectory: string;
  readonly runtimeRoot: string;
  readonly homeRoot?: string;
  readonly reuseRuntime: boolean;
  readonly retainRuntime: boolean;
  readonly nativeTools: readonly string[];
  readonly enableSubagents: boolean;
  readonly enableSkills: boolean;
  readonly shellEnabled: boolean;
  readonly applyPatchEnabled: boolean;
  readonly workspaceTools: readonly string[];
  readonly homeFiles: readonly ManagedFlowHomeFile[];
  readonly resultMcp: ManagedFlowResultMcp;
  readonly resume?: {
    readonly backend: ManagedAgentBackend;
    readonly id: string;
  };
}

export interface RunManagedAgentOptions {
  readonly backend: ManagedAgentBackend;
  readonly inputs: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** Stable diagnostic Agent name; flow stages set this explicitly. */
  readonly agentName?: string;
  /** Stable diagnostic stage identifier; flow stages set this explicitly. */
  readonly stageId?: string;
  /** Shared parent for per-Agent diagnostic directories. */
  readonly diagnosticsRoot?: string;
  /** Host-owned sandbox root containing head, base and review when repository context is enabled. */
  readonly sandboxRoot?: string;
  readonly repositoryContext?: ManagedRepositoryContext;
  readonly tempRoot: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
  /** Explicit host policy; there is intentionally no default profile. */
  readonly profile: ManagedAgentProfile;
  /** Final host revalidation immediately before the backend CLI is started. */
  readonly beforeModelRequest?: () => Promise<void>;
  /** Limit full-mode native diagnostics to bounded protocol metadata. */
  readonly nativeMetadataOnly?: boolean;
  /** Host-only registration of the credential actually handed to the CLI. */
  readonly onRuntimeCredential?: (credential: string) => void;
  readonly flow?: ManagedFlowOptions;
  /** Host-only barrier signal invoked after shared managed runtime preparation completes. */
  readonly onRuntimeReady?: () => void;
}

export type ManagedHostRuntime = "bun" | "npm" | "node";

export function requiredManagedHostRuntimes(
  backend: ManagedAgentBackend,
): readonly ManagedHostRuntime[] {
  return backend === "fake"
    ? Object.freeze(["bun"])
    : Object.freeze(["bun", "npm", "node"]);
}

export interface ManagedAgentPin {
  readonly backend: ManagedAgentBackend;
  readonly runtime: "npm" | "builtin";
  readonly packageName: string;
  readonly packageVersion: string;
  readonly cliVersion: string;
  readonly credentialNames: readonly string[];
  readonly fallbackEntry?: string;
}

/**
 * Fixed package pins. The version suffix on the Codex package is the official
 * Linux x64 platform package; it is not an SDK dependency and is installed
 * afresh for every managed run.
 */
export const MANAGED_AGENT_PINS: Readonly<
  Record<ManagedAgentBackend, ManagedAgentPin>
> = Object.freeze({
  claude: Object.freeze({
    backend: "claude",
    runtime: "npm",
    packageName: "@anthropic-ai/claude-code-linux-x64",
    packageVersion: "2.1.332",
    cliVersion: "2.1.332",
    credentialNames: ["CLAUDE_MAIN_API_KEY", "CLAUDE_SUBAGENT_API_KEY"],
    fallbackEntry: "claude",
  }),
  codex: Object.freeze({
    backend: "codex",
    runtime: "npm",
    packageName: "@openai/codex",
    packageVersion: "0.173.0-linux-x64",
    cliVersion: "0.173.0",
    credentialNames: ["CODEX_MAIN_API_KEY", "CODEX_SUBAGENT_API_KEY"],
    fallbackEntry: "vendor/x86_64-unknown-linux-musl/bin/codex",
  }),
  codebuddy: Object.freeze({
    backend: "codebuddy",
    runtime: "npm",
    packageName: "@tencent-ai/codebuddy-code",
    packageVersion: "2.188.1",
    cliVersion: "2.188.1",
    credentialNames: ["CODEBUDDY_API_KEY"],
  }),
  fake: Object.freeze({
    backend: "fake",
    runtime: "builtin",
    packageName: "builtin:local-fake",
    packageVersion: "1",
    cliVersion: "local-fake@1",
    credentialNames: [],
  }),
});

const DEFAULT_TIMEOUT_SECONDS = 1_800;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const VERSION_PROBE_TIMEOUT_MS = 20_000;
const TERMINATE_GRACE_MS = 1_000;
const EXITED_CLOSE_GRACE_MS = 250;
const KILL_WAIT_MS = 2_000;
const MAX_VERSION_OUTPUT_BYTES = 64 * 1024;
const MANAGED_DIRECTORY = "managed-cli";
const MANAGED_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const INSTALL_POLICIES = new Set(["auto", "managed"]);
const RESULT_STDIO_MAIN_SOURCE = fileURLToPath(
  new URL("./mcp/result-stdio-main.ts", import.meta.url),
);
const FAKE_AGENT_CLI_SOURCE = fileURLToPath(
  new URL("../base-action/src/backends/fake/cli.ts", import.meta.url),
);
const FAKE_AGENT_BUNDLE_NAME = "local-fake-agent.js";
const MAX_FAKE_CLI_OUTPUT_BYTES = 5 * 1024 * 1024;
const RESULT_STDIO_BRIDGE_SOURCE = fileURLToPath(
  new URL("./mcp/result-stdio-bridge.ts", import.meta.url),
);
const WORKSPACE_TOOLS_SERVER_SOURCE = fileURLToPath(
  new URL("./mcp/workspace-tools-server.ts", import.meta.url),
);
const WORKSPACE_TOOLS_LAUNCHER_SOURCE = fileURLToPath(
  new URL("./mcp/workspace-tools-launcher.ts", import.meta.url),
);
const WORKSPACE_TOOLS_SERVER_ID = "workspace";
const WORKSPACE_TOOLS_STATE_FILE = "workspace-tools-state.json";
const WORKSPACE_TOOLS_BUNFIG_FILE = "workspace-tools-bunfig.toml";
const WORKSPACE_TOOLS_TSCONFIG_FILE = "workspace-tools-tsconfig.json";
const WORKSPACE_TOOLS_BUNFIG =
  "# Host-owned Bun config.\n[install]\noptional = false\n";
const WORKSPACE_TOOLS_TSCONFIG = "{}\n";

export function workspaceContextPathForMountTargets(
  targets: Iterable<string>,
): string | undefined {
  for (const target of targets) {
    if (
      target === CONTEXT_MOUNT_TARGET ||
      target.startsWith(`${CONTEXT_MOUNT_TARGET}/`)
    ) {
      return CONTEXT_MOUNT_TARGET;
    }
  }
  return undefined;
}

export function workspaceToolsMcpArguments(input: {
  readonly launcherPath: string;
  readonly serverPath: string;
  readonly bunfigPath: string;
  readonly tsconfigPath: string;
  readonly workspacePath?: string;
  readonly basePath?: string;
  readonly reviewPath?: string;
  readonly contextPath?: string;
  readonly statePath: string;
  readonly ripgrepPath?: string;
}): string[] {
  return [
    "--no-env-file",
    `--config=${input.bunfigPath}`,
    `--tsconfig-override=${input.tsconfigPath}`,
    input.launcherPath,
    input.serverPath,
    input.bunfigPath,
    input.tsconfigPath,
    input.workspacePath ?? "/agent/workspace",
    input.basePath ?? "",
    input.reviewPath ?? "",
    input.contextPath ?? "",
    input.statePath,
    input.ripgrepPath ?? "",
  ];
}

interface ParsedManagedOptions {
  readonly backend: ManagedAgentBackend;
  readonly profile: ManagedAgentProfile;
  readonly installPolicy: "auto" | "managed";
  readonly model?: string;
  readonly modelPair?: ResolvedModelPair;
  readonly codebuddyInternetEnvironment: string;
  readonly diagnosticMode: DiagnosticMode;
  readonly timeoutSeconds: number;
  readonly sandboxRoot?: string;
  readonly repositoryContext?: ManagedRepositoryContext;
  readonly flow?: ManagedFlowOptions;
}

interface ManagedDiagnosticContext {
  readonly session: DiagnosticSession;
  phase?: string;
  route?: string;
  models?: DiagnosticModels;
  repositoryContext?: ManagedRepositoryContext;
  repositoryContextStateFile?: string;
}

interface ChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly failed: boolean;
  readonly closeTimedOut: boolean;
}

class ManagedRunError extends Error {
  readonly code: RunErrorCode;

  constructor(code: RunErrorCode, message: string) {
    super(message);
    this.name = "ManagedRunError";
    this.code = code;
  }
}

interface PackageEntry {
  readonly packageRoot: string;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly executablePath: string;
  readonly nodeEntry: boolean;
}

function invalid(message: string): ContractValidationError {
  return new ContractValidationError("INVALID_INPUT", message);
}

function unsupportedPolicy(message: string): ContractValidationError {
  return new ContractValidationError("UNSUPPORTED_POLICY", message);
}

function unsupportedVersion(message: string): ManagedRunError {
  return new ManagedRunError("UNSUPPORTED_VERSION", message);
}

function authError(message: string): ManagedRunError {
  return new ManagedRunError("AUTH_ERROR", message);
}

function installError(message: string): ManagedRunError {
  return new ManagedRunError("INSTALL_ERROR", message);
}

function backendError(message: string): ManagedRunError {
  return new ManagedRunError("BACKEND_ERROR", message);
}

function assertActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ManagedRunError("CANCELLED", "Agent run was cancelled");
  }
}

function readInput(
  inputs: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  return readActionInput(inputs, name).value?.trim();
}

function rejectIfPresent(
  inputs: Readonly<Record<string, string | undefined>>,
  name: string,
  message: string,
  error: ContractValidationError = invalid(message),
): void {
  if (readInput(inputs, name) !== undefined) throw error;
}

function parseEmptyAgentArgs(
  inputs: Readonly<Record<string, string | undefined>>,
): void {
  const raw = readInput(inputs, "agent_args");
  if (raw === undefined) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid(
      "agent_args must be a JSON array; managed runs accept only []",
    );
  }
  if (!Array.isArray(parsed) || parsed.length !== 0) {
    throw invalid("agent_args must be exactly [] for a managed run");
  }
}

function parseManagedOptions(
  options: RunManagedAgentOptions,
): ParsedManagedOptions {
  if (typeof options !== "object" || options === null) {
    throw invalid("Managed agent options are required");
  }
  const backend = options.backend;
  if (
    backend !== "claude" &&
    backend !== "codex" &&
    backend !== "codebuddy" &&
    backend !== "fake"
  ) {
    throw invalid("Managed runs require a supported backend");
  }
  if (
    options.profile !== "workspace-write" &&
    options.profile !== "read-only"
  ) {
    throw invalid("profile must be workspace-write or read-only");
  }
  if (options.sandboxRoot !== undefined) {
    if (
      typeof options.sandboxRoot !== "string" ||
      !isAbsolute(options.sandboxRoot) ||
      options.sandboxRoot.includes("\0")
    ) {
      throw invalid("sandboxRoot must be an absolute directory");
    }
  }
  if (options.repositoryContext !== undefined) {
    const context = options.repositoryContext;
    if (options.profile !== "read-only") {
      throw invalid("repositoryContext requires the read-only profile");
    }
    if (options.sandboxRoot === undefined) {
      throw invalid("repositoryContext requires a sandboxRoot");
    }
    if (
      typeof context !== "object" ||
      context === null ||
      typeof context.repository !== "string" ||
      !context.repository.includes("/") ||
      !Number.isSafeInteger(context.number) ||
      context.number <= 0 ||
      !/^[0-9a-f]{40,64}$/i.test(context.headSha) ||
      !/^[0-9a-f]{40,64}$/i.test(context.baseSha) ||
      !isAbsolute(context.headPath) ||
      !isAbsolute(context.basePath) ||
      !isAbsolute(context.reviewPath) ||
      !Number.isSafeInteger(context.changedFiles) ||
      context.changedFiles < 0 ||
      !Number.isSafeInteger(context.snapshotEntries) ||
      context.snapshotEntries < 0 ||
      !Number.isSafeInteger(context.snapshotBytes) ||
      context.snapshotBytes < 0 ||
      !Number.isSafeInteger(context.diffBytes) ||
      context.diffBytes < 0 ||
      !Array.isArray(context.allowedTools) ||
      context.allowedTools.length === 0 ||
      context.allowedTools.some(
        (tool: unknown) =>
          typeof tool !== "string" || !tool.startsWith("mcp__workspace__"),
      )
    ) {
      throw invalid("repositoryContext is invalid");
    }
  }
  if (
    typeof options.inputs !== "object" ||
    options.inputs === null ||
    Array.isArray(options.inputs)
  ) {
    throw invalid("inputs must be an object");
  }
  if (
    typeof options.prompt !== "string" ||
    options.prompt.trim().length === 0 ||
    options.prompt.includes("\0")
  ) {
    throw invalid("prompt must be non-empty text without NUL");
  }
  if (
    typeof options.signal !== "object" ||
    options.signal === null ||
    typeof options.signal.aborted !== "boolean"
  ) {
    throw invalid("signal must be an AbortSignal");
  }

  const selectedBackend = readInput(options.inputs, "agent_backend");
  if (
    selectedBackend !== undefined &&
    selectedBackend !== backend &&
    !(backend === "claude" && selectedBackend === "cc")
  ) {
    throw invalid("agent_backend does not match the managed backend");
  }

  // Custom configuration and working-directory inputs are intentionally
  // outside the managed contract. The host supplies cwd and the fixed package
  // and executable pins instead.
  rejectIfPresent(
    options.inputs,
    "agent_config",
    "agent_config is not allowed for a managed run",
    unsupportedPolicy("Custom agent configuration is not supported"),
  );

  rejectIfPresent(
    options.inputs,
    "working_directory",
    "working_directory is not allowed for a managed run",
    unsupportedPolicy("The managed run uses the host-provided cwd"),
  );
  parseEmptyAgentArgs(options.inputs);

  const installPolicy =
    readInput(options.inputs, "install_policy") ?? "managed";
  if (!INSTALL_POLICIES.has(installPolicy)) {
    throw unsupportedPolicy(
      "Managed runs accept only auto or managed install policies",
    );
  }

  const executionFormat = readInput(options.inputs, "execution_format");
  if (
    executionFormat !== undefined &&
    executionFormat !== "auto" &&
    executionFormat !== "normalized-v1"
  ) {
    throw unsupportedPolicy(
      "Managed runs require normalized-v1 execution format",
    );
  }

  const captureNativeOutput = readInput(
    options.inputs,
    "capture_native_output",
  );
  if (captureNativeOutput !== undefined && captureNativeOutput !== "false") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Managed runs do not support native output capture",
    );
  }

  if (options.flow === undefined) {
    rejectIfPresent(
      options.inputs,
      "resume_session",
      "resume_session is not supported by a managed run",
      new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "Managed runs do not support session resume",
      ),
    );
  } else {
    const ipcMounts = options.flow.mounts.filter(
      (mount) => mount.scope === RESULT_IPC_SCOPE,
    );
    if (
      ipcMounts.length !== 1 ||
      ipcMounts[0]?.target !== RESULT_IPC_MOUNT_TARGET ||
      options.flow.resultMcp.socketPath !== RESULT_SOCKET_TARGET
    ) {
      throw invalid("flow result IPC target is invalid");
    }
  }
  rejectIfPresent(
    options.inputs,
    "output_schema_file",
    "output_schema_file is not supported by a managed run",
    new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Managed runs do not support output schemas",
    ),
  );
  rejectIfPresent(
    options.inputs,
    "mcp_config",
    "mcp_config is not allowed for a managed run",
    unsupportedPolicy("Custom MCP configuration is not supported"),
  );

  const genericModel = readInput(options.inputs, "model");
  let model: string | undefined = genericModel;
  let modelPair: ResolvedModelPair | undefined;
  if (backend === "fake") {
    if (genericModel !== undefined && genericModel !== "fake/local") {
      throw invalid("Fake backend model must be fake/local");
    }
    model = "fake/local";
  } else if (backend === "codex" || backend === "claude") {
    const mainSelection = readInput(options.inputs, `${backend}_main_model`);
    const subagentSelection = readInput(
      options.inputs,
      `${backend}_subagent_model`,
    );
    try {
      modelPair = resolveModelPair(backend, mainSelection, subagentSelection);
    } catch (error) {
      throw invalid(
        error instanceof Error ? error.message : "Invalid model selection",
      );
    }
    if (genericModel !== undefined && genericModel !== modelPair.main.model) {
      throw invalid("model must match the selected main provider/model");
    }
    model = modelPair.main.model;
  }

  const codebuddyInternetEnvironment =
    readInput(options.inputs, "codebuddy_internet_environment") ?? "internal";
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(codebuddyInternetEnvironment)) {
    throw invalid(
      "codebuddy_internet_environment must be 1-64 safe identifier characters",
    );
  }

  const diagnosticMode =
    readInput(options.inputs, "diagnostic_mode") ?? "summary";
  if (diagnosticMode !== "summary" && diagnosticMode !== "full") {
    throw invalid("diagnostic_mode must be summary or full");
  }

  const timeoutRaw = readInput(options.inputs, "timeout_seconds");
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  if (timeoutRaw !== undefined) {
    if (!/^[1-9][0-9]*$/.test(timeoutRaw)) {
      throw invalid("timeout_seconds must be a positive integer");
    }
    timeoutSeconds = Number(timeoutRaw);
    if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
      throw invalid("timeout_seconds must be a positive safe integer");
    }
  }

  return {
    backend,
    profile: options.profile,
    installPolicy: installPolicy as "auto" | "managed",
    ...(model !== undefined ? { model } : {}),
    ...(modelPair === undefined ? {} : { modelPair }),
    codebuddyInternetEnvironment,
    diagnosticMode,
    timeoutSeconds,
    ...(options.sandboxRoot === undefined
      ? {}
      : { sandboxRoot: options.sandboxRoot }),
    ...(options.repositoryContext === undefined
      ? {}
      : { repositoryContext: options.repositoryContext }),
    ...(options.flow === undefined ? {} : { flow: options.flow }),
  };
}

async function canonicalDirectory(
  value: string,
  label: string,
): Promise<string> {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !isAbsolute(value)
  ) {
    throw invalid(`${label} must be an absolute directory`);
  }
  try {
    const canonical = await realpath(resolve(value));
    if (!(await stat(canonical)).isDirectory()) {
      throw new Error();
    }
    return canonical;
  } catch {
    throw invalid(`${label} must be an existing real directory`);
  }
}

function isWithin(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
  );
}

function overlaps(left: string, right: string): boolean {
  return isWithin(left, right) || isWithin(right, left);
}

function buildRequest(
  parsed: ParsedManagedOptions,
  cwd: string,
  tempRoot: string,
): AgentRunRequest {
  return parseAgentRunRequest({
    backend: parsed.backend,
    cwd,
    prompt: {
      requestFile: join(tempRoot, ".managed-agent-prompt-request"),
    },
    installation: {
      policy: parsed.installPolicy,
    },
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    argv: [],
    timeoutSeconds: parsed.timeoutSeconds,
    ...(parsed.flow?.resume === undefined
      ? {}
      : { resume: parsed.flow.resume }),
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: {
      profile: parsed.profile,
      requiredControls: [],
    },
    backendOptions: {},
  });
}

function buildHostContext(
  parsed: ParsedManagedOptions,
  cwd: string,
  tempRoot: string,
): TrustedHostContext {
  const pin = MANAGED_AGENT_PINS[parsed.backend];
  const credentialGrants = pin.credentialNames.map((name) => ({
    ref: `managed-${parsed.backend}-${name.toLowerCase()}`,
    envNames: [name],
  }));

  return createTrustedHostContext(
    {
      target: "linux-remote",
      approvedWorkspaceRoots: [cwd],
      approvedTempRoots: [tempRoot],
      requiredControls: ["linux-bubblewrap"],
      enforcedNativeDenyRules: {
        [parsed.backend]: [
          "custom-agent-config",
          "ambient-environment",
          "github-credentials",
        ],
      },
      protectedMcpServerIds: [],
      trustedConfigPaths: [],
      toolEnvGrants: [...pin.credentialNames],
      verifiedExternalControls: [],
    },
    [],
    { credentialGrants },
  );
}

async function resolveHostExecutable(
  names: readonly string[],
  workspace: string,
  label: string,
): Promise<string> {
  const candidates: string[] = [];
  for (const name of names) {
    let discovered: string | null | undefined;
    try {
      discovered = Bun.which(name);
    } catch {
      discovered = undefined;
    }
    if (discovered) candidates.push(discovered);
  }
  candidates.push(...names.filter((name) => isAbsolute(name)));

  for (const candidate of candidates) {
    try {
      const actual = await realpath(resolve(candidate));
      const info = await stat(actual);
      if (!info.isFile() || isWithin(workspace, actual)) continue;
      await access(actual, constants.X_OK);
      return actual;
    } catch {
      // A PATH entry can be stale or a checkout-local shim; keep looking.
    }
  }
  throw installError(
    `Unable to resolve the host ${label} executable outside the checkout`,
  );
}

async function stageRuntimeExecutable(
  source: string,
  destination: string,
): Promise<void> {
  await copyFile(source, destination);
  await chmod(destination, 0o755);
}

function observeChild(child: ChildProcess): Promise<ChildResult> {
  return new Promise((resolveExit) => {
    let settled = false;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      failed: boolean,
      closeTimedOut: boolean,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(closeTimer);
      child.off("exit", onExit);
      child.off("error", onError);
      child.off("close", onClose);
      resolveExit({ code, signal, failed, closeTimedOut });
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      closeTimer = setTimeout(() => {
        releaseChildHandles(child);
        finish(code, signal, false, true);
      }, EXITED_CLOSE_GRACE_MS);
      closeTimer.unref?.();
    };
    const onError = () => finish(null, null, true, false);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(code, signal, false, false);
    child.once("exit", onExit);
    child.once("error", onError);
    child.once("close", onClose);
  });
}

function releaseChildHandles(child: ChildProcess): void {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      stream?.destroy();
    } catch {
      // Continue releasing the remaining handles.
    }
  }
  try {
    child.unref();
  } catch {
    // A child without a process handle is already detached.
  }
}

async function terminateChild(
  child: ChildProcess,
  exited: Promise<ChildResult>,
): Promise<void> {
  try {
    if (child.exitCode !== null || child.signalCode !== null) {
      await settleWithin(exited, EXITED_CLOSE_GRACE_MS);
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // Continue to SIGKILL after the bounded grace period.
    }
    if (await settleWithin(exited, TERMINATE_GRACE_MS)) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // The bounded wait below still determines whether cleanup can finish.
    }
    if (!(await settleWithin(exited, KILL_WAIT_MS))) {
      throw new Error("Managed child did not terminate");
    }
  } finally {
    releaseChildHandles(child);
  }
}

export async function runHostProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly failureMessage: string;
    readonly phase: string;
    readonly operation: string;
    readonly diagnosticSession: DiagnosticSession;
    readonly spawnProcess?: typeof spawn;
  },
): Promise<void> {
  assertActive(options.signal);
  let diagnosticActive = false;
  let failureRecorded = false;
  try {
    options.diagnosticSession.beginHostProcessFailure({
      phase: options.phase,
      operation: options.operation,
    });
    diagnosticActive = true;
  } catch {
    // Diagnostics are best effort and must not change process control flow.
  }
  let stdioError = false;
  const recordFailure = (
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    timedOut: boolean,
    cancelled = false,
  ): void => {
    if (!diagnosticActive) return;
    try {
      options.diagnosticSession.recordHostProcessFailure({
        exitCode,
        signal,
        timedOut,
        cancelled,
        stdioError,
        closeTimedOut: false,
      });
      failureRecorded = true;
    } catch {
      diagnosticActive = false;
    }
  };
  const persistFailure = (closeTimedOut: boolean): void => {
    if (!diagnosticActive || !failureRecorded) return;
    diagnosticActive = false;
    try {
      options.diagnosticSession.finishHostProcessFailure(closeTimedOut);
    } catch {
      // Keep the fixed process failure if diagnostic persistence fails.
    }
  };

  let child: ChildProcess;
  try {
    child = (options.spawnProcess ?? spawn)(command, [...args], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch {
    recordFailure(null, null, false);
    persistFailure(false);
    throw installError(options.failureMessage);
  }
  child.stderr?.on("data", (chunk: Buffer | string) => {
    if (!diagnosticActive) return;
    try {
      options.diagnosticSession.observeHostProcessStderrBytes(
        Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk),
      );
    } catch {
      stdioError = true;
    }
  });
  child.stderr?.on("error", () => {
    stdioError = true;
  });
  const exited = observeChild(child);
  let observedResult: ChildResult | undefined;
  const observed = exited.then((result) => {
    observedResult = result;
    return result;
  });
  type Completion =
    | { readonly kind: "exit"; readonly result: ChildResult }
    | { readonly kind: "abort" };
  let resolveAbort!: (completion: Completion) => void;
  const aborted = new Promise<Completion>((resolve) => {
    resolveAbort = resolve;
  });
  let completion: Completion | undefined;
  let abortOutcomeRecorded = false;
  const completionPromise = Promise.race<Completion>([
    observed.then((result) => ({ kind: "exit" as const, result })),
    aborted,
  ]).then((value) => {
    completion = value;
  });
  const onAbort = () => {
    if (abortOutcomeRecorded) return;
    abortOutcomeRecorded = true;
    recordFailure(child.exitCode, child.signalCode, false, true);
    resolveAbort({ kind: "abort" });
  };
  options.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (!(await settleWithin(completionPromise, options.timeoutMs))) {
      abortOutcomeRecorded = true;
      recordFailure(child.exitCode, child.signalCode, true);
      await terminateChild(child, observed).catch(() => {});
      persistFailure(observedResult?.closeTimedOut ?? true);
      throw installError(options.failureMessage);
    }
    abortOutcomeRecorded = true;
    if (completion?.kind === "abort") {
      await terminateChild(child, observed).catch(() => {});
      persistFailure(observedResult?.closeTimedOut ?? true);
      assertActive(options.signal);
    }
    if (completion?.kind !== "exit") {
      throw installError(options.failureMessage);
    }
    const result = completion.result;
    if (options.signal.aborted) {
      recordFailure(result.code, result.signal, false, true);
      persistFailure(result.closeTimedOut);
      assertActive(options.signal);
    }
    if (
      result.failed ||
      result.code !== 0 ||
      result.closeTimedOut ||
      stdioError
    ) {
      recordFailure(result.code, result.signal, false);
      persistFailure(result.closeTimedOut);
      throw installError(options.failureMessage);
    }
    if (diagnosticActive) {
      diagnosticActive = false;
      try {
        options.diagnosticSession.discardHostProcessFailure();
      } catch {
        // Successful process control flow does not depend on diagnostics.
      }
    }
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    if (diagnosticActive) {
      try {
        options.diagnosticSession.discardHostProcessFailure();
      } catch {
        // Successful or cancelled control flow does not depend on diagnostics.
      }
    }
  }
}

async function installPinnedPackage(
  pin: ManagedAgentPin,
  runtimeDir: string,
  installDir: string,
  home: string,
  npmPath: string,
  nodePath: string,
  signal: AbortSignal,
  diagnosticSession: DiagnosticSession,
): Promise<void> {
  const env: Record<string, string> = {
    HOME: home,
    PATH: [dirname(nodePath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    CI: "true",
    NO_COLOR: "1",
    // The egress-firewall runner installs its MITM CA in the system store.
    NODE_USE_SYSTEM_CA: "1",
    NODE_EXTRA_CA_CERTS: MANAGED_CA_BUNDLE,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_globalconfig: join(installDir, "global-npmrc"),
    npm_config_ignore_scripts: "true",
    npm_config_loglevel: "error",
    npm_config_update_notifier: "false",
    npm_config_userconfig: join(installDir, "npmrc"),
    npm_config_cache: join(installDir, "cache"),
    npm_config_platform: "linux",
    npm_config_arch: "x64",
  };

  await runHostProcess(
    npmPath,
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      ...(pin.backend === "codebuddy" ? [] : ["--omit=optional"]),
      "--package-lock=false",
      "--prefix",
      runtimeDir,
      `${pin.packageName}@${pin.packageVersion}`,
    ],
    {
      cwd: installDir,
      env,
      signal,
      timeoutMs: INSTALL_TIMEOUT_MS,
      failureMessage: "Managed CLI installation failed",
      phase: "install",
      operation: `npm install ${pin.packageName}@${pin.packageVersion}`,
      diagnosticSession,
    },
  );
}

function readManifestBin(
  manifest: Readonly<Record<string, unknown>>,
  preferredName: string,
): string | undefined {
  const bin = manifest.bin;
  if (typeof bin === "string") return bin;
  if (typeof bin !== "object" || bin === null || Array.isArray(bin)) {
    return undefined;
  }
  const entries = bin as Record<string, unknown>;
  const preferred = entries[preferredName];
  if (typeof preferred === "string") return preferred;
  for (const value of Object.values(entries)) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

async function isJavaScriptEntry(filePath: string): Promise<boolean> {
  if (/\.[cm]?js$/i.test(filePath)) return true;
  let handle;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.alloc(256);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const prefix = buffer.subarray(0, bytesRead).toString("utf8");
    return /^#!\s*(?:\/usr\/bin\/env\s+)?node(?:\s|$)/.test(prefix);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

async function resolvePackageEntry(
  pin: ManagedAgentPin,
  runtimeDir: string,
): Promise<PackageEntry> {
  const lexicalPackageRoot = join(
    runtimeDir,
    "node_modules",
    ...pin.packageName.split("/"),
  );
  let packageRoot: string;
  try {
    packageRoot = await realpath(lexicalPackageRoot);
  } catch {
    throw installError("Managed CLI package is missing after installation");
  }
  if (!isWithin(runtimeDir, packageRoot)) {
    throw installError(
      "Managed CLI package resolved outside the runtime directory",
    );
  }

  const manifestPath = join(packageRoot, "package.json");
  let manifest: Readonly<Record<string, unknown>>;
  try {
    const info = await stat(manifestPath);
    if (!info.isFile() || info.size > 1_048_576) throw new Error();
    const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error();
    }
    manifest = parsed as Readonly<Record<string, unknown>>;
  } catch {
    throw installError("Managed CLI package manifest is unreadable");
  }
  if (
    manifest.name !== pin.packageName ||
    manifest.version !== pin.packageVersion
  ) {
    throw unsupportedVersion(
      "Managed CLI package version does not match the fixed pin",
    );
  }

  const entry = readManifestBin(manifest, pin.backend) ?? pin.fallbackEntry;
  if (entry === undefined || entry.includes("\0")) {
    throw installError("Managed CLI package declares no executable entry");
  }

  let executablePath: string;
  try {
    const candidate = resolve(packageRoot, entry);
    executablePath = await realpath(candidate);
    if (!isWithin(packageRoot, executablePath)) throw new Error();
    const info = await stat(executablePath);
    if (!info.isFile()) throw new Error();
    await access(executablePath, constants.X_OK);
  } catch {
    throw installError(
      "Managed CLI executable is missing or outside its package",
    );
  }

  return {
    packageRoot,
    manifest,
    executablePath,
    nodeEntry: await isJavaScriptEntry(executablePath),
  };
}

async function resolveCodexBundledRipgrep(
  entry: PackageEntry,
): Promise<string> {
  const platformRoot = dirname(dirname(entry.executablePath));
  const candidate = join(platformRoot, "codex-path", "rg");
  try {
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error();
    const canonical = await realpath(candidate);
    if (
      !isWithin(entry.packageRoot, canonical) ||
      !isWithin(platformRoot, canonical)
    ) {
      throw new Error();
    }
    await access(canonical, constants.X_OK);
    return canonical;
  } catch {
    throw installError(
      "Pinned Codex package is missing its bundled ripgrep executable",
    );
  }
}

async function probeExecutableVersion(
  executablePath: string,
  nodeEntry: boolean,
  workspace: string,
  home: string,
  runtimeDir: string,
  expectedVersion: string,
  signal: AbortSignal,
): Promise<void> {
  assertActive(signal);
  let cli: IsolatedCliProcess;
  try {
    cli = spawnIsolatedCli({
      workspace,
      home,
      runtimeDir,
      command: executablePath,
      args: ["--version"],
      env: {},
      readOnly: true,
      ...(nodeEntry ? { node: true as const } : {}),
    });
  } catch {
    throw unsupportedPolicy(
      "Managed CLI cannot be started under the isolated runtime",
    );
  }

  let output = "";
  let tooLarge = false;
  cli.process.stdout.setEncoding("utf8");
  cli.process.stdout.on("data", (chunk: string) => {
    if (tooLarge) return;
    if (output.length + chunk.length > MAX_VERSION_OUTPUT_BYTES) {
      tooLarge = true;
      void cli.terminate().catch(() => {});
      return;
    }
    output += chunk;
  });
  cli.process.stderr.resume();
  cli.process.stdin.end();
  const onAbort = () => {
    void cli.terminate().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (!(await settleWithin(cli.exited, VERSION_PROBE_TIMEOUT_MS))) {
      await cli.terminate();
      throw unsupportedVersion("Managed CLI version probe timed out");
    }
    const result = await cli.exited;
    assertActive(signal);
    if (tooLarge || result.code !== 0) {
      throw unsupportedVersion("Managed CLI version probe failed");
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }

  const versions = output.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/g) ?? [];
  if (!versions.some((version) => version === expectedVersion)) {
    throw unsupportedVersion("Managed CLI reported an unexpected version");
  }
}

function selectCredential(
  backend: ManagedAgentBackend,
  pin: ManagedAgentPin,
): { readonly name: string; readonly value: string } {
  const available = pin.credentialNames
    .map((name) => ({ name, value: process.env[name] }))
    .filter((entry): entry is { name: string; value: string } => {
      return typeof entry.value === "string" && entry.value.length > 0;
    });

  if (available.length === 0) {
    throw authError(`No managed ${backend} API credential is available`);
  }
  if (available.length !== 1) {
    throw authError(`Managed ${backend} credential selection is ambiguous`);
  }
  const selected = available[0];
  if (selected === undefined || selected.value.includes("\0")) {
    throw authError(`Managed ${backend} API credential is invalid`);
  }
  return selected;
}

function optionalGatewayKey(
  name:
    | "CODEX_MAIN_API_KEY"
    | "CODEX_SUBAGENT_API_KEY"
    | "CLAUDE_MAIN_API_KEY"
    | "CLAUDE_SUBAGENT_API_KEY",
): string | undefined {
  const key = process.env[name];
  if (key === undefined || key === "") return undefined;
  if (!/^[!-~]+$/.test(key)) {
    throw authError(`Invalid managed gateway credential: ${name}`);
  }
  return key;
}

export function claudeGatewayEnvironment(
  baseUrl: string,
  token: string,
  subagentModel?: string,
): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...(subagentModel
      ? {
          CLAUDE_CODE_SUBAGENT_MODEL: subagentModel,
          CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
        }
      : {}),
  };
}

async function createRuntimeLayout(
  runDir: string,
  signal: AbortSignal,
  rootOverride?: string,
  homeOverride?: string,
): Promise<{
  readonly root: string;
  readonly runtimeDir: string;
  readonly home: string;
  readonly installDir: string;
}> {
  const root = rootOverride ?? join(runDir, MANAGED_DIRECTORY);
  const runtimeDir = join(root, "runtime");
  const home = homeOverride ?? join(root, "home");
  const installDir = join(root, "install");

  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(installDir, { recursive: true, mode: 0o700 });
    await chmod(runtimeDir, 0o700);
    await chmod(home, 0o700);
    await chmod(installDir, 0o700);
  } catch {
    throw installError("Managed CLI staging could not be created");
  }
  assertActive(signal);
  return { root, runtimeDir, home, installDir };
}

/** Internal host probe; exported for Linux mount-policy regression tests. */
export async function probeWorkspaceToolsServer(input: {
  readonly sandboxRoot?: string;
  readonly taskRoot?: string;
  readonly mounts?: readonly IsolatedCliMount[];
  readonly sharedRoots?: readonly string[];
  readonly home: string;
  readonly runtimeDir: string;
  readonly command: string;
  readonly args: readonly string[];
}): Promise<void> {
  const child = spawnIsolatedCli(
    input.taskRoot !== undefined && input.mounts !== undefined
      ? {
          taskRoot: input.taskRoot,
          mounts: input.mounts,
          ...(input.sharedRoots === undefined
            ? {}
            : { sharedRoots: input.sharedRoots }),
          cwdTarget: "/agent/workspace",
          home: input.home,
          runtimeDir: input.runtimeDir,
          command: input.command,
          args: input.args,
          env: {},
        }
      : {
          workspace: input.sandboxRoot!,
          workspaceTarget: "/agent",
          cwdTarget: "/agent/workspace",
          home: input.home,
          runtimeDir: input.runtimeDir,
          command: input.command,
          args: input.args,
          env: {},
          readOnly: true,
        },
  );
  const expectedIds = new Set([1, 2, 3, 4]);
  const responses = new Map<number, Record<string, unknown>>();
  let pending = "";
  let stderr = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const completed = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("timed out"));
    }, 10_000);
    child.process.stderr.setEncoding("utf8");
    child.process.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4_096)
        stderr += chunk.slice(0, 4_096 - stderr.length);
    });
    child.process.stdout.setEncoding("utf8");
    child.process.stdout.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const value = JSON.parse(line) as unknown;
          if (typeof value !== "object" || value === null) continue;
          const record = value as Record<string, unknown>;
          if (
            typeof record.id === "number" &&
            expectedIds.has(record.id) &&
            !responses.has(record.id)
          ) {
            responses.set(record.id, record);
            if (responses.size === expectedIds.size) resolve();
          }
        } catch {
          reject(new Error("invalid protocol output"));
        }
      }
    });
    child.process.once("error", () => reject(new Error("process error")));
    child.exited.then(({ code }) => {
      if (responses.size !== expectedIds.size) {
        reject(
          new Error(
            `server exited ${code ?? "without code"}${
              stderr.trim() ? `: ${stderr.trim()}` : ""
            }`,
          ),
        );
      }
    });
  });
  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "managed-host-probe", version: "1.0.0" },
      },
    },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "Glob",
        arguments: { pattern: "*", path: "/agent/workspace" },
      },
    },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "Grep",
        arguments: {
          pattern: "__agent_workspace_tools_probe__",
          path: "/agent/workspace",
          glob: "AGENTS.md",
          output_mode: "files_with_matches",
        },
      },
    },
  ];
  child.process.stdin.end(
    messages.map((message) => JSON.stringify(message)).join("\n") + "\n",
  );
  try {
    await completed;
    const list = responses.get(2)?.result as
      | { tools?: Array<{ name?: unknown }> }
      | undefined;
    const names = (list?.tools ?? [])
      .map((tool) => tool.name)
      .filter((name): name is string => typeof name === "string")
      .sort();
    if (names.join(",") !== "Glob,Grep,Read") {
      throw new Error("unexpected tool list");
    }
    for (const id of [3, 4]) {
      const result = responses.get(id)?.result as
        | { isError?: unknown }
        | undefined;
      if (result?.isError === true) throw new Error("tool probe failed");
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await child.terminate().catch(() => {});
  }
}
async function stageFakeAgentBundle(runtimeDir: string): Promise<string> {
  const outdir = join(runtimeDir, "fake-runtime");
  const outputPath = join(outdir, FAKE_AGENT_BUNDLE_NAME);
  try {
    if ((await stat(outputPath)).isFile()) return outputPath;
  } catch {
    // Build the bundle below.
  }
  await mkdir(outdir, { recursive: true, mode: 0o700 });
  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    result = await Bun.build({
      entrypoints: [FAKE_AGENT_CLI_SOURCE],
      outdir,
      naming: FAKE_AGENT_BUNDLE_NAME,
      target: "bun",
      packages: "bundle",
    });
  } catch {
    throw installError("Fake agent CLI could not be bundled");
  }
  if (!result.success) {
    throw installError("Fake agent CLI could not be bundled");
  }
  try {
    if (!(await stat(outputPath)).isFile()) throw new Error();
  } catch {
    throw installError("Fake agent CLI bundle is missing");
  }
  return outputPath;
}

export async function executeManagedFakeCli(input: {
  readonly cli: IsolatedCliProcess;
  readonly resultFile: string;
  readonly eventsFile: string;
  readonly emit: (event: BackendEvent) => Promise<void>;
  readonly signal: AbortSignal;
}): Promise<BackendExecutionResult> {
  let stdout = "";
  let stderr = "";
  let outputTooLarge = false;
  input.cli.process.stdout.setEncoding("utf8");
  input.cli.process.stderr.setEncoding("utf8");
  input.cli.process.stdout.on("data", (chunk: string) => {
    if (outputTooLarge) return;
    if (stdout.length + chunk.length > MAX_FAKE_CLI_OUTPUT_BYTES) {
      outputTooLarge = true;
      void input.cli.terminate().catch(() => {});
      return;
    }
    stdout += chunk;
  });
  input.cli.process.stderr.on("data", (chunk: string) => {
    if (stderr.length < 4_096) {
      stderr += chunk.slice(0, 4_096 - stderr.length);
    }
  });
  input.cli.process.stdin.end();
  const outputClosed = Promise.all([
    waitForReadableEnd(input.cli.process.stdout),
    waitForReadableEnd(input.cli.process.stderr),
  ]);
  const onAbort = () => {
    void input.cli.terminate().catch(() => {});
  };
  input.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const exit = await input.cli.exited;
    if (!(await settleWithin(outputClosed, 10_000))) {
      return {
        status: "failure",
        error: {
          code: "PROTOCOL_ERROR",
          message: "Fake CLI output streams did not close",
        },
      };
    }
    if (input.signal.aborted) {
      return {
        status: "cancelled",
        session: { backend: "fake", id: "cancelled-fake-session" },
        error: { code: "CANCELLED", message: "Fake CLI was cancelled" },
      };
    }
    if (outputTooLarge) {
      return {
        status: "failure",
        error: {
          code: "PROTOCOL_ERROR",
          message: "Fake CLI output exceeded its limit",
        },
      };
    }
    for (const line of stdout.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try {
        const event = parseBackendEvent(JSON.parse(line));
        await appendFile(input.eventsFile, `${JSON.stringify(event)}\n`, {
          mode: 0o600,
        });
        await input.emit(event);
      } catch {
        return {
          status: "failure",
          error: {
            code: "PROTOCOL_ERROR",
            message: "Fake CLI emitted an invalid event",
          },
        };
      }
    }
    let result: unknown;
    try {
      result = JSON.parse(await readFile(input.resultFile, "utf8"));
    } catch {
      return {
        status: "failure",
        error: {
          code: "BACKEND_ERROR",
          message: `Fake CLI exited ${String(exit.code)} without a result`,
        },
      };
    }
    if (typeof result !== "object" || result === null) {
      return {
        status: "failure",
        error: {
          code: "PROTOCOL_ERROR",
          message: "Fake CLI result is invalid",
        },
      };
    }
    const record = result as Record<string, unknown>;
    const sessionId =
      typeof record.sessionId === "string" ? record.sessionId : undefined;
    const status =
      record.status === "success" ||
      record.status === "failure" ||
      record.status === "cancelled"
        ? record.status
        : undefined;
    if (sessionId === undefined || status === undefined) {
      return {
        status: "failure",
        error: {
          code: "PROTOCOL_ERROR",
          message: "Fake CLI result is invalid",
        },
      };
    }
    if (status === "success") {
      return {
        status: "success",
        session: { backend: "fake", id: sessionId },
        exitCode: exit.code ?? 0,
      };
    }
    if (status === "cancelled") {
      return {
        status: "cancelled",
        session: { backend: "fake", id: sessionId },
        error: { code: "CANCELLED", message: "Fake CLI was cancelled" },
      };
    }
    return {
      status: "failure",
      session: { backend: "fake", id: sessionId },
      exitCode: exit.code ?? 1,
      error: {
        code: "BACKEND_ERROR",
        message: "Fake CLI execution failed",
      },
    };
  } finally {
    input.signal.removeEventListener("abort", onAbort);
  }
}

export function waitForReadableEnd(
  stream: NodeJS.ReadableStream,
): Promise<void> {
  const closeable = stream as NodeJS.ReadableStream & {
    readonly readableEnded?: boolean;
    readonly destroyed?: boolean;
  };
  if (closeable.readableEnded === true || closeable.destroyed === true) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      stream.off("end", done);
      stream.off("close", done);
      stream.off("error", done);
      resolve();
    };
    stream.once("end", done);
    stream.once("close", done);
    stream.once("error", done);
  });
}

function createManagedBackend(
  pin: ManagedAgentPin,
  profile: ManagedAgentProfile,
  modelPair: ResolvedModelPair | undefined,
  codebuddyInternetEnvironment: string,
  diagnosticContext: ManagedDiagnosticContext,
  sandboxRoot: string | undefined,
  repositoryContext: ManagedRepositoryContext | undefined,
  beforeModelRequest: (() => Promise<void>) | undefined,
  stageId: string | undefined,
  flow: ManagedFlowOptions | undefined,
  onRuntimeReady: (() => void) | undefined,
  onRuntimeCredential: ((credential: string) => void) | undefined,
): AgentBackend {
  return {
    id: pin.backend,
    async prepare(request: AgentRunRequest, context): Promise<PreparedBackend> {
      if (request.backend !== pin.backend) {
        throw invalid("Managed backend does not match the request");
      }
      if (request.policy.profile !== profile) {
        throw invalid(
          "Managed request profile does not match the host profile",
        );
      }

      diagnosticContext.phase = "preflight";
      diagnosticContext.session.host(
        `prepare backend=${pin.backend} profile=${profile} pinnedVersion=${pin.cliVersion}`,
      );
      try {
        await probeIsolatedCli();
      } catch {
        throw unsupportedPolicy("Linux bubblewrap isolation is unavailable");
      }
      assertActive(context.signal);

      diagnosticContext.phase = "install";
      let layout: Awaited<ReturnType<typeof createRuntimeLayout>>;
      try {
        layout = await createRuntimeLayout(
          context.runDir,
          context.signal,
          flow?.runtimeRoot,
          flow?.homeRoot,
        );
      } catch (error) {
        diagnosticContext.session.host(
          `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
        );
        throw error;
      }
      let activeCli: IsolatedCliProcess | undefined;
      let repositoryStateSource: string | undefined;
      let repositoryStateCopy: string | undefined;
      let gateway:
        | { stop(): Promise<void>; token: string; baseUrl: string }
        | undefined;
      context.registerCleanup(
        async () => {
          let cleanupError: unknown;
          try {
            await activeCli?.terminate();
          } catch (error) {
            cleanupError = error;
          }
          try {
            await gateway?.stop();
          } catch (error) {
            cleanupError ??= error;
          }
          if (repositoryStateSource && repositoryStateCopy) {
            await copyFile(repositoryStateSource, repositoryStateCopy).catch(
              () => {},
            );
          }
          try {
            if (flow?.retainRuntime !== true) {
              await rm(layout.root, { recursive: true, force: true });
            }
          } catch (error) {
            cleanupError ??= error;
          }
          if (cleanupError !== undefined) throw cleanupError;
        },
        { critical: true, timeoutMs: 10_000 },
      );

      let npmPath: string | undefined;
      let nodePath: string | undefined;
      let bunPath: string;
      try {
        const requiredRuntimes = requiredManagedHostRuntimes(pin.backend);
        bunPath = await resolveHostExecutable(
          ["bun", process.execPath, "/usr/local/bin/bun", "/usr/bin/bun"],
          request.cwd,
          "bun",
        );
        if (requiredRuntimes.includes("npm")) {
          npmPath = await resolveHostExecutable(
            ["npm", "/usr/local/bin/npm", "/usr/bin/npm"],
            request.cwd,
            "npm",
          );
        }
        if (requiredRuntimes.includes("node")) {
          nodePath = await resolveHostExecutable(
            ["node", "/usr/local/bin/node", "/usr/bin/node"],
            request.cwd,
            "node",
          );
        }
      } catch (error) {
        diagnosticContext.session.host(
          `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
        );
        throw installError("Managed CLI host runtimes are unavailable");
      }
      assertActive(context.signal);

      if (flow?.reuseRuntime !== true) {
        if (pin.backend !== "fake") {
          try {
            await installPinnedPackage(
              pin,
              layout.runtimeDir,
              layout.installDir,
              layout.home,
              npmPath!,
              nodePath!,
              context.signal,
              diagnosticContext.session,
            );
          } catch (error) {
            diagnosticContext.session.host(
              "install failure " + errorMessage(error),
            );
            throw error;
          }
          assertActive(context.signal);
        }

        try {
          await mkdir(join(layout.runtimeDir, "bin"), {
            recursive: true,
            mode: 0o700,
          });
          if (pin.backend !== "fake") {
            await stageRuntimeExecutable(
              nodePath!,
              join(layout.runtimeDir, "bin", "node"),
            );
          }
          await stageRuntimeExecutable(
            bunPath,
            join(layout.runtimeDir, "bin", "bun"),
          );
        } catch (error) {
          diagnosticContext.session.host(
            `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
          );
          throw installError(
            "Managed CLI runtime executables could not be staged",
          );
        }

        if (flow !== undefined) {
          try {
            for (const file of flow.homeFiles) {
              const destination = resolve(layout.home, file.relativePath);
              if (!isWithin(layout.home, destination)) {
                throw new Error("home resource escaped");
              }
              await mkdir(dirname(destination), {
                recursive: true,
                mode: 0o700,
              });
              await writeFile(destination, file.content, {
                flag: "wx",
                mode: file.mode ?? 0o600,
              });
            }
          } catch (error) {
            diagnosticContext.session.host(
              `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
            );
            throw installError("Managed flow resources could not be installed");
          }
        }
      }

      diagnosticContext.phase = "package-validation";
      let entry: PackageEntry | undefined;
      if (pin.backend !== "fake") {
        try {
          entry = await resolvePackageEntry(pin, layout.runtimeDir);
        } catch (error) {
          diagnosticContext.session.host(
            `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
          );
          throw error;
        }
      }
      let cliWorkspaceTools: AgentWorkspaceToolsCliOptions | undefined;
      let cliFlow: AgentFlowCliOptions | undefined;
      const workspaceToolNames =
        flow?.workspaceTools ?? repositoryContext?.allowedTools ?? [];
      if (workspaceToolNames.length > 0) {
        diagnosticContext.phase = "workspace-mount";
        const serverPath = join(layout.runtimeDir, "workspace-tools-server.ts");
        const launcherPath = join(
          layout.runtimeDir,
          "workspace-tools-launcher.ts",
        );
        const bunfigPath = join(layout.runtimeDir, WORKSPACE_TOOLS_BUNFIG_FILE);
        const tsconfigPath = join(
          layout.runtimeDir,
          WORKSPACE_TOOLS_TSCONFIG_FILE,
        );
        const statePath = join(layout.home, WORKSPACE_TOOLS_STATE_FILE);
        if (repositoryContext !== undefined) {
          repositoryStateSource = statePath;
          repositoryStateCopy = join(
            context.runDir,
            WORKSPACE_TOOLS_STATE_FILE,
          );
          diagnosticContext.repositoryContextStateFile = repositoryStateCopy;
          diagnosticContext.repositoryContext = repositoryContext;
        }
        const mountedTargets = new Set(
          flow?.mounts.map((mount) => mount.target),
        );
        diagnosticContext.phase = "bundle-validation";
        let bundledRipgrepPath: string | undefined;
        try {
          bundledRipgrepPath =
            pin.backend === "codex"
              ? await resolveCodexBundledRipgrep(entry!)
              : undefined;
        } catch (error) {
          diagnosticContext.session.host(
            `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
          );
          throw error;
        }
        diagnosticContext.phase = "workspace-staging";
        const mcpCommand = join(layout.runtimeDir, "bin", "bun");
        const mcpArgs = workspaceToolsMcpArguments({
          launcherPath,
          serverPath,
          bunfigPath,
          tsconfigPath,
          workspacePath: flow === undefined ? undefined : "/agent/workspace",
          basePath:
            repositoryContext !== undefined
              ? "/agent/base"
              : mountedTargets.has("/agent/base")
                ? "/agent/base"
                : undefined,
          reviewPath:
            repositoryContext !== undefined
              ? "/agent/review"
              : mountedTargets.has("/agent/review")
                ? "/agent/review"
                : undefined,
          contextPath: workspaceContextPathForMountTargets(mountedTargets),
          statePath,
          ...(bundledRipgrepPath === undefined
            ? {}
            : { ripgrepPath: bundledRipgrepPath }),
        });
        const mcpConfig = JSON.stringify({
          mcpServers: {
            [WORKSPACE_TOOLS_SERVER_ID]: {
              type: "stdio",
              command: mcpCommand,
              args: mcpArgs,
              env: {},
            },
          },
        });
        try {
          if (flow?.reuseRuntime !== true) {
            await Promise.all([
              copyFile(WORKSPACE_TOOLS_SERVER_SOURCE, serverPath),
              copyFile(WORKSPACE_TOOLS_LAUNCHER_SOURCE, launcherPath),
              writeFile(bunfigPath, WORKSPACE_TOOLS_BUNFIG, {
                flag: "w",
                mode: 0o600,
              }),
              writeFile(tsconfigPath, WORKSPACE_TOOLS_TSCONFIG, {
                flag: "w",
                mode: 0o600,
              }),
            ]);
          }
        } catch (error) {
          diagnosticContext.session.host(
            `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
          );
          throw installError("workspace tools could not be staged");
        }
        cliWorkspaceTools = {
          mcpConfig,
          mcpServerId: WORKSPACE_TOOLS_SERVER_ID,
          mcpCommand,
          mcpArgs,
          approvedTools: workspaceToolNames,
        };
        diagnosticContext.phase = "tool-policy";
        try {
          await probeWorkspaceToolsServer({
            ...(flow === undefined
              ? { sandboxRoot: sandboxRoot! }
              : { taskRoot: flow.taskRoot, mounts: flow.mounts }),
            ...(flow?.sharedRoots === undefined
              ? {}
              : { sharedRoots: flow.sharedRoots }),
            home: layout.home,
            runtimeDir: layout.runtimeDir,
            command: mcpCommand,
            args: mcpArgs,
          });
        } catch (error) {
          diagnosticContext.session.host(
            `workspace tools probe failure: ${
              error instanceof Error ? error.message : "unknown error"
            }`,
          );
          throw unsupportedPolicy(
            "workspace tool policy could not be verified",
          );
        }
      }
      if (flow !== undefined) {
        diagnosticContext.phase = "result-mcp";
        const launcherPath = join(
          layout.runtimeDir,
          "result-stdio-launcher.ts",
        );
        const mainPath = join(layout.runtimeDir, "result-stdio-main.ts");
        const bridgePath = join(layout.runtimeDir, "result-stdio-bridge.ts");
        const bunfigPath = join(layout.runtimeDir, "result-stdio-bunfig.toml");
        const tsconfigPath = join(
          layout.runtimeDir,
          "result-stdio-tsconfig.json",
        );
        try {
          if (flow?.reuseRuntime !== true) {
            await Promise.all([
              copyFile(WORKSPACE_TOOLS_LAUNCHER_SOURCE, launcherPath),
              copyFile(RESULT_STDIO_MAIN_SOURCE, mainPath),
              copyFile(RESULT_STDIO_BRIDGE_SOURCE, bridgePath),
              writeFile(bunfigPath, WORKSPACE_TOOLS_BUNFIG, {
                flag: "w",
                mode: 0o600,
              }),
              writeFile(tsconfigPath, WORKSPACE_TOOLS_TSCONFIG, {
                flag: "w",
                mode: 0o600,
              }),
            ]);
          }
        } catch (error) {
          diagnosticContext.session.host(
            `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
          );
          throw installError("result MCP bridge could not be staged");
        }
        const approvedTools = qualifiedResultToolNames(flow.resultMcp.serverId);
        const codexWorktree =
          pin.backend === "codex" && profile === "workspace-write"
            ? flow.mounts.find(
                (mount) =>
                  mount.scope === "worktree" &&
                  !mount.readOnly &&
                  mount.target === flow.workingDirectory,
              )
            : undefined;
        cliFlow = {
          tools: flow.nativeTools,
          enableSubagents: flow.enableSubagents,
          enableSkills: flow.enableSkills,
          shell: flow.shellEnabled,
          ...(codexWorktree === undefined
            ? {}
            : { codexWritableGitDirectory: `${codexWorktree.target}/.git` }),
          ...(cliWorkspaceTools === undefined
            ? {}
            : {
                workspaceMcp: {
                  serverId: cliWorkspaceTools.mcpServerId,
                  command: cliWorkspaceTools.mcpCommand,
                  args: cliWorkspaceTools.mcpArgs,
                  approvedTools: cliWorkspaceTools.approvedTools,
                },
              }),
          resultMcp: {
            serverId: flow.resultMcp.serverId,
            command: join(layout.runtimeDir, "bin", "bun"),
            args: [
              "--no-env-file",
              `--config=${bunfigPath}`,
              `--tsconfig-override=${tsconfigPath}`,
              launcherPath,
              mainPath,
              bunfigPath,
              tsconfigPath,
              flow.resultMcp.socketPath,
            ],
            approvedTools,
          },
          ...(flow.resume === undefined
            ? {}
            : { resumeSessionId: flow.resume.id }),
        };
      }
      if (pin.backend !== "fake") {
        diagnosticContext.phase = "version-probe";
        try {
          await probeExecutableVersion(
            entry!.executablePath,
            entry!.nodeEntry,
            request.cwd,
            layout.home,
            layout.runtimeDir,
            pin.cliVersion,
            context.signal,
          );
        } catch (error) {
          diagnosticContext.session.host(
            `failure phase=${diagnosticContext.phase} error=${errorMessage(error)}`,
          );
          throw error;
        }
        assertActive(context.signal);
      }

      const descriptor: BackendDescriptor = {
        id: pin.backend,
        version: pin.cliVersion,
        platform: "linux",
        architecture: "x64",
        capabilities:
          pin.backend === "fake"
            ? new Set(["builtin", "linux-bubblewrap", "local-fake"])
            : new Set(["managed-install", "linux-bubblewrap", "cli-stream"]),
      };

      onRuntimeReady?.();
      return {
        descriptor,
        execute: async (emit) => {
          if (pin.backend === "fake") {
            if (flow === undefined || cliFlow === undefined) {
              throw unsupportedPolicy(
                "Fake backend requires a declarative flow environment",
              );
            }
            if (cliWorkspaceTools === undefined) {
              throw unsupportedPolicy(
                "Fake backend requires workspace MCP tools",
              );
            }
            if (cliFlow.resultMcp === undefined) {
              throw unsupportedPolicy("Fake backend requires Result MCP");
            }
            if (stageId === undefined) {
              throw unsupportedPolicy("Fake backend requires a node ID");
            }
            diagnosticContext.phase = "execute";
            const promptText = await readFile(
              request.prompt.requestFile,
              "utf8",
            );
            const fakeCliPath = await stageFakeAgentBundle(layout.runtimeDir);
            const promptFile = join(layout.home, "fake-prompt.txt");
            const invocationFile = join(layout.home, "fake-invocation.json");
            const resultFile = join(layout.home, "fake-result.json");
            const sessionId = flow.resume?.id ?? `fake-${context.runId}`;
            const invocation: FakeCliInvocation = {
              version: 1,
              promptFile,
              nodeId: stageId,
              sessionId,
              ...(profile === "workspace-write" &&
              flow.shellEnabled &&
              flow.mounts.some(
                (mount) => mount.scope === "worktree" && !mount.readOnly,
              )
                ? { workspaceWrite: true }
                : {}),
              workspaceMcp: {
                command: cliWorkspaceTools.mcpCommand,
                args: [...cliWorkspaceTools.mcpArgs],
              },
              resultMcp: {
                command: cliFlow.resultMcp.command,
                args: [...cliFlow.resultMcp.args],
              },
              resultFile,
            };
            await writeFile(promptFile, promptText, { mode: 0o600 });
            await writeFile(
              invocationFile,
              JSON.stringify(invocation, null, 2),
              {
                mode: 0o600,
              },
            );
            let cli: IsolatedCliProcess;
            try {
              cli = spawnIsolatedCli({
                taskRoot: flow.taskRoot,
                mounts: flow.mounts,
                ...(flow.sharedRoots === undefined
                  ? {}
                  : { sharedRoots: flow.sharedRoots }),
                cwdTarget: flow.workingDirectory,
                home: layout.home,
                runtimeDir: layout.runtimeDir,
                command: join(layout.runtimeDir, "bin", "bun"),
                args: [fakeCliPath, invocationFile],
                env: {
                  PATH: [
                    join(layout.runtimeDir, "bin"),
                    "/usr/local/bin",
                    "/usr/bin",
                    "/bin",
                  ].join(":"),
                  NO_COLOR: "1",
                },
              });
            } catch {
              throw backendError("Fake CLI could not be started");
            }
            activeCli = cli;
            return await executeManagedFakeCli({
              cli,
              resultFile,
              eventsFile: join(
                diagnosticContext.session.directory,
                "fake-events.jsonl",
              ),
              emit,
              signal: context.signal,
            });
          }
          if (entry === undefined) {
            throw backendError("Managed CLI package entry is missing");
          }
          const cliBackend = pin.backend;
          diagnosticContext.phase =
            repositoryContext === undefined ? "execute" : "model-request";
          assertActive(context.signal);
          if (beforeModelRequest !== undefined) {
            try {
              await beforeModelRequest();
            } catch (error) {
              diagnosticContext.session.host(
                `pre-model freshness failure: ${
                  error instanceof Error ? error.message : "unknown error"
                }`,
              );
              throw backendError(
                "Pull request freshness could not be confirmed before the model request",
              );
            }
            assertActive(context.signal);
          }
          let promptText: string;
          try {
            promptText = await readFile(request.prompt.requestFile, "utf8");
          } catch {
            throw backendError("Managed prompt file could not be read");
          }
          assertActive(context.signal);

          // Read the credential only after the host probe and pinned executable
          // version probe have both completed without credentials.
          let credentialValue: string;
          let env: Record<string, string>;
          let codexConfigOverrides: string[] | undefined;
          if (pin.backend === "claude" || pin.backend === "codex") {
            if (!modelPair) {
              throw invalid("Managed model routing is missing");
            }
            diagnosticContext.models = {
              main: modelPair.main.reference,
              subagent: modelPair.sub.reference,
            };
            const keyPrefix = pin.backend === "claude" ? "CLAUDE" : "CODEX";
            let decision;
            try {
              decision = decideModelRouting(
                modelPair,
                optionalGatewayKey(`${keyPrefix}_MAIN_API_KEY`),
                optionalGatewayKey(`${keyPrefix}_SUBAGENT_API_KEY`),
              );
            } catch {
              throw authError(
                "Managed model routing credentials are missing or incompatible",
              );
            }
            const useGateway = decision.gateway || flow?.shellEnabled === true;
            diagnosticContext.route = useGateway ? "gateway" : "direct";

            if (pin.backend === "claude") {
              if (useGateway) {
                const routes = [
                  {
                    model: modelPair.main.model,
                    baseUrl: modelPair.main.endpoint,
                    apiKey: decision.mainKey,
                    ...(modelPair.main.sessionHeader
                      ? { sessionHeader: modelPair.main.sessionHeader }
                      : {}),
                  },
                  ...(!modelPair.single
                    ? [
                        {
                          model: modelPair.sub.model,
                          baseUrl: modelPair.sub.endpoint,
                          apiKey: decision.subKey,
                          ...(modelPair.sub.sessionHeader
                            ? { sessionHeader: modelPair.sub.sessionHeader }
                            : {}),
                        },
                      ]
                    : []),
                ];
                gateway = startClaudeMessagesGateway({
                  routes,
                  signal: context.signal,
                  onRequest: ({ model, host, method, path, status }) => {
                    const route =
                      model === modelPair.main.model
                        ? modelPair.main
                        : modelPair.sub;
                    diagnosticContext.session.recordGatewayRequest({
                      role:
                        model === modelPair.main.model ? "main" : "subagent",
                      provider: route.provider,
                      model,
                      host,
                      method,
                      path,
                      status,
                    });
                  },
                });
                credentialValue = gateway.token;
                env = {
                  ...claudeGatewayEnvironment(
                    gateway.baseUrl,
                    gateway.token,
                    modelPair.single ? undefined : modelPair.sub.model,
                  ),
                };
              } else {
                credentialValue = decision.mainKey;
                env = {
                  ...claudeGatewayEnvironment(
                    modelPair.main.endpoint,
                    decision.mainKey,
                    modelPair.single ? undefined : modelPair.sub.model,
                  ),
                };
              }
            } else {
              const catalogPath = join(
                layout.runtimeDir,
                "codex-model-catalog.json",
              );
              try {
                await writeFile(
                  catalogPath,
                  JSON.stringify({
                    models: buildCodexModelCatalog(
                      modelPair,
                      flow !== undefined
                        ? {
                            shell: flow.shellEnabled,
                            applyPatch: flow.applyPatchEnabled,
                            subagents: flow.enableSubagents,
                          }
                        : repositoryContext !== undefined
                          ? {
                              shell: false,
                              applyPatch: false,
                              subagents: false,
                            }
                          : undefined,
                    ),
                  }),
                  {
                    flag: flow?.reuseRuntime ? "w" : "wx",
                    mode: 0o600,
                  },
                );
                assertActive(context.signal);
                if (useGateway) {
                  const routes = [
                    {
                      model: modelPair.main.model,
                      baseUrl: modelPair.main.endpoint,
                      apiKey: decision.mainKey,
                      ...(modelPair.main.sessionHeader
                        ? { sessionHeader: modelPair.main.sessionHeader }
                        : {}),
                    },
                    ...(!modelPair.single
                      ? [
                          {
                            model: modelPair.sub.model,
                            baseUrl: modelPair.sub.endpoint,
                            apiKey: decision.subKey,
                            ...(modelPair.sub.sessionHeader
                              ? { sessionHeader: modelPair.sub.sessionHeader }
                              : {}),
                          },
                        ]
                      : []),
                  ];
                  gateway = startResponsesGateway({
                    routes,
                    signal: context.signal,
                    onRequest: ({ model, host, method, path, status }) => {
                      const route =
                        model === modelPair.main.model
                          ? modelPair.main
                          : modelPair.sub;
                      diagnosticContext.session.recordGatewayRequest({
                        role:
                          model === modelPair.main.model ? "main" : "subagent",
                        provider: route.provider,
                        model,
                        host,
                        method,
                        path,
                        status,
                      });
                    },
                  });
                }
              } catch {
                assertActive(context.signal);
                throw backendError(
                  "Managed Codex model routing could not be prepared",
                );
              }
              credentialValue = gateway?.token ?? decision.mainKey;
              env = { [CODEX_GATEWAY_TOKEN_ENV]: credentialValue };
              codexConfigOverrides = gatewayCliOptions({
                baseUrl: gateway?.baseUrl ?? modelPair.main.endpoint,
                catalogPath,
                ...(modelPair.single || !modelPair.sub.metadata
                  ? {}
                  : { subagentModel: modelPair.sub.metadata }),
              });
            }
          } else {
            const credential = selectCredential(pin.backend, pin);
            credentialValue = credential.value;
            diagnosticContext.models = { main: request.model ?? "default" };
            diagnosticContext.route = "native";
            diagnosticContext.session.addSecret(credentialValue);
            env = {
              [credential.name]: credentialValue,
              ...(pin.backend === "codebuddy"
                ? {
                    CODEBUDDY_INTERNET_ENVIRONMENT:
                      codebuddyInternetEnvironment,
                    NODE_USE_SYSTEM_CA: "1",
                    NODE_EXTRA_CA_CERTS: MANAGED_CA_BUNDLE,
                  }
                : {}),
            };
          }
          assertActive(context.signal);
          diagnosticContext.session.addSecret(credentialValue);
          onRuntimeCredential?.(credentialValue);
          diagnosticContext.session.host(
            `diagnostic route=${diagnosticContext.route} ` +
              `models=${JSON.stringify(diagnosticContext.models ?? {})}`,
          );

          let cli: IsolatedCliProcess;
          const cliArgs = agentCliArguments(cliBackend, {
            ...(request.model !== undefined ? { model: request.model } : {}),
            readOnly: profile === "read-only",
            codexConfigOverrides,
            ...(cliWorkspaceTools === undefined
              ? {}
              : { workspaceTools: cliWorkspaceTools }),
            ...(cliFlow === undefined ? {} : { flow: cliFlow }),
          });
          diagnosticContext.session.host(
            `launch args=${JSON.stringify(cliArgs)}`,
          );
          try {
            if (flow !== undefined) {
              cli = spawnIsolatedCli({
                taskRoot: flow.taskRoot,
                mounts: flow.mounts,
                ...(flow.sharedRoots === undefined
                  ? {}
                  : { sharedRoots: flow.sharedRoots }),
                cwdTarget: flow.workingDirectory,
                home: layout.home,
                runtimeDir: layout.runtimeDir,
                command: entry.executablePath,
                args: cliArgs,
                env,
                ...(entry.nodeEntry ? { node: true as const } : {}),
              });
            } else {
              cli = spawnIsolatedCli({
                workspace: sandboxRoot ?? request.cwd,
                ...(repositoryContext === undefined
                  ? {}
                  : {
                      workspaceTarget: "/agent",
                      cwdTarget: "/agent/workspace",
                    }),
                home: layout.home,
                runtimeDir: layout.runtimeDir,
                command: entry.executablePath,
                args: cliArgs,
                env,
                readOnly: profile === "read-only",
                ...(entry.nodeEntry ? { node: true as const } : {}),
              });
            }
          } catch {
            throw backendError("Managed CLI could not be started");
          }
          activeCli = cli;
          return executeAgentCli(
            pin.backend,
            cli,
            promptText,
            emit,
            context.signal,
            credentialValue,
            pin.backend === "claude" ? request.model : undefined,
            pin.backend === "codebuddy"
              ? flow !== undefined
                ? [
                    ...flow.nativeTools,
                    ...(cliWorkspaceTools?.approvedTools ?? []),
                    ...(cliFlow?.resultMcp?.approvedTools ?? []),
                    "ToolSearch",
                    "DeferExecuteTool",
                  ]
                : cliWorkspaceTools === undefined
                  ? profile === "read-only"
                    ? ["Read", "Glob", "Grep"]
                    : ["Read", "Glob", "Grep", "Edit", "Write", "Bash"]
                  : [
                      ...cliWorkspaceTools.approvedTools.flatMap((tool) => [
                        tool,
                        tool.replace(
                          `mcp__${cliWorkspaceTools.mcpServerId}__`,
                          "",
                        ),
                      ]),
                      "ToolSearch",
                      "DeferExecuteTool",
                    ]
              : undefined,
            (record) => diagnosticContext.session.observeNativeRecord(record),
            pin.backend === "claude"
              ? {
                  permissionMode: claudeCliPermissionMode(
                    flow !== undefined,
                    cliWorkspaceTools !== undefined,
                  ),
                }
              : undefined,
          );
        },
      };
    },
  };
}

async function readRepositoryContextDiagnostic(
  context: ManagedDiagnosticContext,
): Promise<DiagnosticRepositoryContext | undefined> {
  const metadata = context.repositoryContext;
  if (metadata === undefined) return undefined;
  let counts = {
    listCalls: 0,
    readCalls: 0,
    searchCalls: 0,
    filesRead: 0,
    bytesRead: 0,
    searchHits: 0,
    searchBytes: 0,
    truncated: false,
    errors: 0,
  };
  if (context.repositoryContextStateFile !== undefined) {
    try {
      const parsed = JSON.parse(
        await readFile(context.repositoryContextStateFile, "utf8"),
      ) as Record<string, unknown>;
      const number = (name: string): number =>
        typeof parsed[name] === "number" &&
        Number.isSafeInteger(parsed[name]) &&
        parsed[name] >= 0
          ? parsed[name]
          : 0;
      counts = {
        listCalls: number("listCalls"),
        readCalls: number("readCalls"),
        searchCalls: number("searchCalls"),
        filesRead: number("filesRead"),
        bytesRead: number("bytesRead"),
        searchHits: number("searchHits"),
        searchBytes: number("searchBytes"),
        truncated: parsed.truncated === true,
        errors: number("errors"),
      };
    } catch {
      context.session.host("repository-context state was unavailable");
    }
  }
  return {
    contextMode: "repository",
    repository: metadata.repository,
    headSha: metadata.headSha,
    baseSha: metadata.baseSha,
    changedFiles: metadata.changedFiles,
    snapshotEntries: metadata.snapshotEntries,
    snapshotBytes: metadata.snapshotBytes,
    diffBytes: metadata.diffBytes,
    allowedTools: metadata.allowedTools,
    ...counts,
  };
}

/**
 * Runs one managed Codex, Claude, or CodeBuddy task. The caller selects the profile:
 * managed issue tasks normally use workspace-write, while reusable prompt tasks
 * can use read-only. This function does not publish results or mutate registry
 * qualification state.
 */
export async function runManagedAgent(
  options: RunManagedAgentOptions,
): Promise<ManagedAgentOutcome> {
  const parsed = parseManagedOptions(options);
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw unsupportedPolicy("Managed CLI execution requires Linux x64");
  }

  const cwd = await canonicalDirectory(options.cwd, "cwd");
  const tempRoot = await canonicalDirectory(options.tempRoot, "tempRoot");
  const sandboxRoot =
    options.sandboxRoot === undefined
      ? undefined
      : await canonicalDirectory(options.sandboxRoot, "sandboxRoot");
  if (
    overlaps(cwd, tempRoot) ||
    (sandboxRoot && overlaps(sandboxRoot, tempRoot))
  ) {
    throw unsupportedPolicy(
      "Managed workspace and temp roots must not overlap",
    );
  }
  if (sandboxRoot !== undefined && !isWithin(sandboxRoot, cwd)) {
    throw unsupportedPolicy("Managed cwd must be inside sandboxRoot");
  }
  if (options.repositoryContext !== undefined) {
    if (sandboxRoot === undefined) {
      throw unsupportedPolicy("Repository context requires sandboxRoot");
    }
    for (const path of [
      options.repositoryContext.headPath,
      options.repositoryContext.basePath,
      options.repositoryContext.reviewPath,
    ]) {
      const canonical = await canonicalDirectory(
        path,
        "repository context path",
      );
      if (!isWithin(sandboxRoot, canonical)) {
        throw unsupportedPolicy(
          "Repository context paths must remain inside sandboxRoot",
        );
      }
    }
  }

  const runnerTempRoot = process.env.RUNNER_TEMP ?? tempRoot;
  const diagnostics = createBestEffortDiagnosticSession({
    runnerTempRoot:
      options.diagnosticsRoot ?? join(runnerTempRoot, "agent-diagnostics"),
    backend: parsed.backend,
    ...(options.agentName === undefined
      ? {}
      : { agentName: options.agentName }),
    ...(options.stageId === undefined ? {} : { stageId: options.stageId }),
    mode: parsed.diagnosticMode,
    nativeMetadataOnly: options.nativeMetadataOnly,
  });
  for (const name of [
    "DEFAULT_WORKFLOW_TOKEN",
    "GITHUB_TOKEN",
    "CODEX_MAIN_API_KEY",
    "CODEX_SUBAGENT_API_KEY",
    "CLAUDE_MAIN_API_KEY",
    "CLAUDE_SUBAGENT_API_KEY",
    "CODEBUDDY_API_KEY",
  ]) {
    const value = process.env[name];
    if (value !== undefined) diagnostics.addSecret(value);
  }

  const request = buildRequest(parsed, cwd, tempRoot);
  const host = buildHostContext(parsed, cwd, tempRoot);
  const diagnosticContext: ManagedDiagnosticContext = { session: diagnostics };
  const fakeEventsFile =
    parsed.backend === "fake"
      ? join(diagnostics.directory, "fake-events.jsonl")
      : undefined;
  const backend = createManagedBackend(
    MANAGED_AGENT_PINS[parsed.backend],
    parsed.profile,
    parsed.modelPair,
    parsed.codebuddyInternetEnvironment,
    diagnosticContext,
    sandboxRoot,
    options.repositoryContext,
    options.beforeModelRequest,
    options.stageId,
    options.flow,
    options.onRuntimeReady,
    options.onRuntimeCredential,
  );
  const runner = createAgentRunner({ backend, platform: "linux" });
  try {
    const outcome = await runner(request, {
      host,
      signal: options.signal,
      inlinePrompt: options.prompt,
    });
    const repositoryContextDiagnostic =
      await readRepositoryContextDiagnostic(diagnosticContext);
    const finished = diagnostics.finish({
      backend: parsed.backend,
      status: outcome.status,
      runId: outcome.runId,
      ...(outcome.error?.code ? { errorCode: outcome.error.code } : {}),
      ...(outcome.error?.message
        ? { errorMessage: outcome.error.message }
        : {}),
      ...(repositoryContextDiagnostic === undefined
        ? {}
        : { repositoryContext: repositoryContextDiagnostic }),
      phase: outcome.phase,
      ...(diagnosticContext.models ? { models: diagnosticContext.models } : {}),
      ...(diagnosticContext.route ? { route: diagnosticContext.route } : {}),
      cliVersion: MANAGED_AGENT_PINS[parsed.backend].cliVersion,
      ...(fakeEventsFile !== undefined
        ? { eventsFile: fakeEventsFile }
        : outcome.artifacts.eventsFile
          ? { eventsFile: outcome.artifacts.eventsFile }
          : {}),
      ...(outcome.artifacts.resultFile
        ? { resultFile: outcome.artifacts.resultFile }
        : {}),
    });
    return {
      ...outcome,
      diagnostics: {
        directory: finished.diagnosticDir,
        agentFile: finished.agentPath,
        summaryFile: finished.summaryPath,
        ...(finished.nativePath ? { nativeFile: finished.nativePath } : {}),
        ...(finished.artifacts.includes("events.jsonl")
          ? { eventsFile: join(finished.diagnosticDir, "events.jsonl") }
          : {}),
      },
    };
  } catch (error) {
    const phase = diagnosticContext.phase ?? "prepare";
    const message = errorMessage(error);
    diagnostics.host(
      `failure phase=${phase} code=${runErrorCode(error)} message=${message}`,
    );
    const repositoryContextDiagnostic =
      await readRepositoryContextDiagnostic(diagnosticContext);
    const finished = diagnostics.finish({
      backend: parsed.backend,
      status: options.signal.aborted ? "cancelled" : "failure",
      errorCode: runErrorCode(error),
      errorMessage: message,
      ...(repositoryContextDiagnostic === undefined
        ? {}
        : { repositoryContext: repositoryContextDiagnostic }),
      phase,
      ...(diagnosticContext.models ? { models: diagnosticContext.models } : {}),
      ...(diagnosticContext.route ? { route: diagnosticContext.route } : {}),
      cliVersion: MANAGED_AGENT_PINS[parsed.backend].cliVersion,
      ...(fakeEventsFile === undefined ? {} : { eventsFile: fakeEventsFile }),
    });
    const attached = finished.diagnosticDir
      ? attachManagedAgentDiagnostics(error, {
          directory: finished.diagnosticDir,
          agentFile: finished.agentPath,
          summaryFile: finished.summaryPath,
          ...(finished.nativePath ? { nativeFile: finished.nativePath } : {}),
          ...(finished.artifacts.includes("events.jsonl")
            ? { eventsFile: join(finished.diagnosticDir, "events.jsonl") }
            : {}),
        })
      : error;
    throw attached;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runErrorCode(error: unknown): RunErrorCode {
  if (error instanceof ManagedRunError) return error.code;
  if (error instanceof ContractValidationError) return error.code;
  return "BACKEND_ERROR";
}
