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
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { readActionInput } from "../base-action/src/action-inputs";
import {
  agentCliArguments,
  executeAgentCli,
} from "../base-action/src/backends/cli-stream";
import {
  ContractValidationError,
  createTrustedHostContext,
  parseAgentRunRequest,
} from "../base-action/src/contracts";
import type {
  AgentBackend,
  AgentRunOutcome,
  AgentRunRequest,
  BackendDescriptor,
  PreparedBackend,
  RunErrorCode,
  TrustedHostContext,
} from "../base-action/src/contracts";
import { createAgentRunner } from "../base-action/src/run-agent";
import { settleWithin } from "../base-action/src/runtime/cleanup";
import {
  probeIsolatedCli,
  spawnIsolatedCli,
  type IsolatedCliProcess,
} from "../base-action/src/runtime/isolated-cli";
import {
  CODEX_GATEWAY_TOKEN_ENV,
  gatewayCliOptions,
  loadCodexGatewayProfile,
  type CodexGatewayProfile,
} from "./codex/gateway-config";
import {
  startResponsesGateway,
  type ResponsesGateway,
} from "./codex/responses-gateway";
import {
  CLAUDE_SUBAGENT_MODEL,
  isClaudeGatewayMainModel,
  startClaudeMessagesGateway,
} from "./claude/messages-gateway";

export type ManagedAgentBackend = "claude" | "codex" | "codebuddy";
export type ManagedAgentProfile = "read-only" | "workspace-write";

export interface RunManagedAgentOptions {
  readonly backend: ManagedAgentBackend;
  readonly inputs: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly tempRoot: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
  /** Explicit host policy; there is intentionally no default profile. */
  readonly profile: ManagedAgentProfile;
}

export interface ManagedAgentPin {
  readonly backend: ManagedAgentBackend;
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
    packageName: "@anthropic-ai/claude-code-linux-x64",
    packageVersion: "2.1.332",
    cliVersion: "2.1.332",
    credentialNames: [],
    fallbackEntry: "claude",
  }),
  codex: Object.freeze({
    backend: "codex",
    packageName: "@openai/codex",
    packageVersion: "0.173.0-linux-x64",
    cliVersion: "0.173.0",
    credentialNames: ["CODEX_API_KEY"],
    fallbackEntry: "vendor/x86_64-unknown-linux-musl/bin/codex",
  }),
  codebuddy: Object.freeze({
    backend: "codebuddy",
    packageName: "@tencent-ai/codebuddy-code",
    packageVersion: "2.188.1",
    cliVersion: "2.188.1",
    credentialNames: ["CODEBUDDY_API_KEY"],
  }),
});

const DEFAULT_TIMEOUT_SECONDS = 1_800;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const VERSION_PROBE_TIMEOUT_MS = 20_000;
const TERMINATE_GRACE_MS = 1_000;
const KILL_WAIT_MS = 2_000;
const MAX_VERSION_OUTPUT_BYTES = 64 * 1024;
const MANAGED_DIRECTORY = "managed-cli";
const INSTALL_POLICIES = new Set(["auto", "managed"]);

interface ParsedManagedOptions {
  readonly backend: ManagedAgentBackend;
  readonly profile: ManagedAgentProfile;
  readonly installPolicy: "auto" | "managed";
  readonly model?: string;
  readonly gatewayProfile?: CodexGatewayProfile;
  readonly timeoutSeconds: number;
}

interface ChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly failed: boolean;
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
  if (backend !== "claude" && backend !== "codex" && backend !== "codebuddy") {
    throw invalid("Managed runs require a supported backend");
  }
  if (
    options.profile !== "workspace-write" &&
    options.profile !== "read-only"
  ) {
    throw invalid("profile must be workspace-write or read-only");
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

  // Custom configuration, executable, version and working-directory inputs
  // are intentionally outside the managed contract. The host supplies cwd and
  // the fixed package pin instead.
  rejectIfPresent(
    options.inputs,
    "agent_config",
    "agent_config is not allowed for a managed run",
    unsupportedPolicy("Custom agent configuration is not supported"),
  );
  rejectIfPresent(
    options.inputs,
    "path_to_agent_executable",
    "path_to_agent_executable is not allowed for a managed run",
    unsupportedPolicy("Custom agent executables are not supported"),
  );
  rejectIfPresent(
    options.inputs,
    "agent_version",
    "agent_version is not allowed for a managed run",
    unsupportedPolicy("Custom agent versions are not supported"),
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

  rejectIfPresent(
    options.inputs,
    "resume_session",
    "resume_session is not supported by a managed run",
    new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Managed runs do not support session resume",
    ),
  );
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

  let model = readInput(options.inputs, "model");
  if (backend === "claude") {
    const main = readInput(options.inputs, "claude_gateway_main_model");
    if (
      readInput(options.inputs, "claude_gateway_enabled") !== "true" ||
      !main ||
      !isClaudeGatewayMainModel(main)
    ) {
      throw invalid(
        "Managed Claude requires the gateway and a valid main model ID",
      );
    }
    if (model !== undefined && model !== main) {
      throw invalid("model must match claude_gateway_main_model");
    }
    model = main;
  }
  const gatewayEnabled = readInput(options.inputs, "codex_gateway_enabled");
  let gatewayProfile: CodexGatewayProfile | undefined;
  if (gatewayEnabled !== undefined && gatewayEnabled !== "false") {
    if (gatewayEnabled !== "true" || backend !== "codex") {
      throw invalid(
        "codex_gateway_enabled requires true or false and can only enable the gateway for managed Codex",
      );
    }
    try {
      gatewayProfile = loadCodexGatewayProfile();
    } catch {
      throw invalid("The Action version has no valid Codex gateway profile");
    }
    if (model !== undefined && model !== gatewayProfile.main.model.slug) {
      throw invalid("model must match the versioned Codex gateway main model");
    }
    model = gatewayProfile.main.model.slug;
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
    ...(gatewayProfile === undefined ? {} : { gatewayProfile }),
    timeoutSeconds,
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
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      failed: boolean,
    ): void => {
      if (settled) return;
      settled = true;
      child.off("exit", onExit);
      child.off("error", onError);
      child.off("close", onClose);
      resolveExit({ code, signal, failed });
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(code, signal, false);
    const onError = () => finish(null, null, true);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(code, signal, false);
    child.once("exit", onExit);
    child.once("error", onError);
    child.once("close", onClose);
  });
}

async function terminateChild(
  child: ChildProcess,
  exited: Promise<ChildResult>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // The bounded wait below still determines whether the child was reaped.
  }
  if (await settleWithin(exited, TERMINATE_GRACE_MS)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // Report only the fixed failure if the child remains observable.
  }
  if (!(await settleWithin(exited, KILL_WAIT_MS))) {
    throw new Error("Managed child did not terminate");
  }
}

async function runHostProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly failureMessage: string;
  },
): Promise<void> {
  assertActive(options.signal);
  let child: ChildProcess;
  try {
    child = spawn(command, [...args], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: "ignore",
    });
  } catch {
    throw installError(options.failureMessage);
  }
  const exited = observeChild(child);
  const onAbort = () => {
    void terminateChild(child, exited).catch(() => {});
  };
  options.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (!(await settleWithin(exited, options.timeoutMs))) {
      await terminateChild(child, exited);
      throw installError(options.failureMessage);
    }
    const result = await exited;
    assertActive(options.signal);
    if (result.failed || result.code !== 0) {
      throw installError(options.failureMessage);
    }
  } finally {
    options.signal.removeEventListener("abort", onAbort);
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
): Promise<void> {
  const env: Record<string, string> = {
    HOME: home,
    PATH: [dirname(nodePath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    CI: "true",
    NO_COLOR: "1",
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
      "--omit=optional",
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

function requireGatewayKey(
  name:
    | "CODEX_MAIN_API_KEY"
    | "CODEX_SUBAGENT_API_KEY"
    | "CLAUDE_MAIN_API_KEY"
    | "CLAUDE_SUBAGENT_API_KEY",
): string {
  const key = process.env[name];
  if (!key || !/^[!-~]+$/.test(key)) {
    throw authError(`Missing or invalid managed gateway credential: ${name}`);
  }
  return key;
}

export function claudeGatewayEnvironment(
  baseUrl: string,
  token: string,
): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_SUBAGENT_MODEL: CLAUDE_SUBAGENT_MODEL,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
  };
}

async function createRuntimeLayout(
  runDir: string,
  signal: AbortSignal,
): Promise<{
  readonly root: string;
  readonly runtimeDir: string;
  readonly home: string;
  readonly installDir: string;
}> {
  const root = join(runDir, MANAGED_DIRECTORY);
  const runtimeDir = join(root, "runtime");
  const home = join(root, "home");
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

function createManagedBackend(
  pin: ManagedAgentPin,
  profile: ManagedAgentProfile,
  gatewayProfile: CodexGatewayProfile | undefined,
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

      try {
        await probeIsolatedCli();
      } catch {
        throw unsupportedPolicy("Linux bubblewrap isolation is unavailable");
      }
      assertActive(context.signal);

      const layout = await createRuntimeLayout(context.runDir, context.signal);
      let activeCli: IsolatedCliProcess | undefined;
      let gateway: ResponsesGateway | undefined;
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
          try {
            await rm(layout.root, { recursive: true, force: true });
          } catch (error) {
            cleanupError ??= error;
          }
          if (cleanupError !== undefined) throw cleanupError;
        },
        { critical: true, timeoutMs: 10_000 },
      );

      let npmPath: string;
      let nodePath: string;
      let bunPath: string;
      try {
        npmPath = await resolveHostExecutable(
          ["npm", "/usr/local/bin/npm", "/usr/bin/npm"],
          request.cwd,
          "npm",
        );
        nodePath = await resolveHostExecutable(
          ["node", "/usr/local/bin/node", "/usr/bin/node"],
          request.cwd,
          "node",
        );
        bunPath = await resolveHostExecutable(
          ["bun", process.execPath, "/usr/local/bin/bun", "/usr/bin/bun"],
          request.cwd,
          "bun",
        );
      } catch {
        throw installError("Managed CLI host runtimes are unavailable");
      }
      assertActive(context.signal);

      await installPinnedPackage(
        pin,
        layout.runtimeDir,
        layout.installDir,
        layout.home,
        npmPath,
        nodePath,
        context.signal,
      );
      assertActive(context.signal);

      try {
        await mkdir(join(layout.runtimeDir, "bin"), {
          recursive: true,
          mode: 0o700,
        });
        await stageRuntimeExecutable(
          nodePath,
          join(layout.runtimeDir, "bin", "node"),
        );
        await stageRuntimeExecutable(
          bunPath,
          join(layout.runtimeDir, "bin", "bun"),
        );
      } catch {
        throw installError(
          "Managed CLI runtime executables could not be staged",
        );
      }

      const entry = await resolvePackageEntry(pin, layout.runtimeDir);
      await probeExecutableVersion(
        entry.executablePath,
        entry.nodeEntry,
        request.cwd,
        layout.home,
        layout.runtimeDir,
        pin.cliVersion,
        context.signal,
      );
      assertActive(context.signal);

      const descriptor: BackendDescriptor = {
        id: pin.backend,
        version: pin.cliVersion,
        platform: "linux",
        architecture: "x64",
        capabilities: new Set([
          "managed-install",
          "linux-bubblewrap",
          "cli-stream",
        ]),
      };

      return {
        descriptor,
        execute: async (emit) => {
          assertActive(context.signal);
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
          if (pin.backend === "claude") {
            const mainKey = requireGatewayKey("CLAUDE_MAIN_API_KEY");
            const subagentKey = requireGatewayKey("CLAUDE_SUBAGENT_API_KEY");
            const mainModel = request.model;
            if (!mainModel)
              throw invalid("Managed Claude requires a main model");
            gateway = startClaudeMessagesGateway({
              mainModel,
              mainKey,
              subagentKey,
              signal: context.signal,
              onRequest: ({ model, host, status }) => {
                console.log(
                  `Claude gateway routed ${model} to ${host} (${status})`,
                );
              },
            });
            credentialValue = gateway.token;
            env = claudeGatewayEnvironment(gateway.baseUrl, gateway.token);
          } else if (gatewayProfile) {
            const { main, subagent } = gatewayProfile;
            const mainKey = requireGatewayKey("CODEX_MAIN_API_KEY");
            const subagentKey = requireGatewayKey("CODEX_SUBAGENT_API_KEY");
            const catalogPath = join(
              layout.runtimeDir,
              "codex-model-catalog.json",
            );
            try {
              await writeFile(
                catalogPath,
                JSON.stringify({ models: [main.model, subagent.model] }),
                {
                  flag: "wx",
                  mode: 0o600,
                },
              );
              assertActive(context.signal);
              gateway = startResponsesGateway({
                routes: [
                  {
                    model: main.model.slug,
                    baseUrl: main.baseUrl,
                    apiKey: mainKey,
                    sessionHeader: main.sessionHeader,
                  },
                  {
                    model: subagent.model.slug,
                    baseUrl: subagent.baseUrl,
                    apiKey: subagentKey,
                    sessionHeader: subagent.sessionHeader,
                  },
                ],
                signal: context.signal,
                onRequest: ({ model, host, status }) => {
                  console.log(
                    `Codex gateway routed ${model} to ${host} (${status})`,
                  );
                },
              });
            } catch {
              assertActive(context.signal);
              throw backendError("Managed Codex gateway could not be prepared");
            }
            credentialValue = gateway.token;
            env = { [CODEX_GATEWAY_TOKEN_ENV]: credentialValue };
            codexConfigOverrides = gatewayCliOptions(
              gateway.baseUrl,
              catalogPath,
              subagent.model,
            );
          } else {
            const credential = selectCredential(pin.backend, pin);
            credentialValue = credential.value;
            env = { [credential.name]: credentialValue };
          }
          assertActive(context.signal);

          let cli: IsolatedCliProcess;
          try {
            cli = spawnIsolatedCli({
              workspace: request.cwd,
              home: layout.home,
              runtimeDir: layout.runtimeDir,
              command: entry.executablePath,
              args: agentCliArguments(pin.backend, {
                ...(request.model !== undefined
                  ? { model: request.model }
                  : {}),
                readOnly: profile === "read-only",
                codexConfigOverrides,
              }),
              env,
              readOnly: profile === "read-only",
              ...(entry.nodeEntry ? { node: true as const } : {}),
            });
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
          );
        },
      };
    },
  };
}

/**
 * Runs one managed Codex or CodeBuddy task. The caller must select the profile:
 * managed issue tasks normally use workspace-write, while reusable prompt tasks
 * can use read-only. This function does not publish results or mutate registry
 * qualification state.
 */
export async function runManagedAgent(
  options: RunManagedAgentOptions,
): Promise<AgentRunOutcome> {
  const parsed = parseManagedOptions(options);
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw unsupportedPolicy("Managed CLI execution requires Linux x64");
  }

  const cwd = await canonicalDirectory(options.cwd, "cwd");
  const tempRoot = await canonicalDirectory(options.tempRoot, "tempRoot");
  if (overlaps(cwd, tempRoot)) {
    throw unsupportedPolicy(
      "Managed workspace and temp roots must not overlap",
    );
  }

  const request = buildRequest(parsed, cwd, tempRoot);
  const host = buildHostContext(parsed, cwd, tempRoot);
  const backend = createManagedBackend(
    MANAGED_AGENT_PINS[parsed.backend],
    parsed.profile,
    parsed.gatewayProfile,
  );
  const runner = createAgentRunner({ backend, platform: "linux" });
  return runner(request, {
    host,
    signal: options.signal,
    inlinePrompt: options.prompt,
  });
}
