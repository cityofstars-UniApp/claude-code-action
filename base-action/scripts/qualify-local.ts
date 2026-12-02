#!/usr/bin/env bun
/**
 * Operator-only, read-only Claude/Codex model qualification (win32-x64 only).
 *
 * Not imported by `src/`; no model by default. SDK/CLI pins come from
 * `BACKEND_CANDIDATES`/`resolveSdkModule()`. Only claude|codex are supported;
 * any other backend, including codebuddy, is rejected and not executed.
 *
 * - No model without `--backend`; `--help` and `--preflight` never call one.
 * - Child env = baseline allowlist + this backend's credentials. GitHub/IDE and
 *   other-backend secrets are dropped; credential values are never printed.
 * - Scratch work is isolated under `node_modules/.local-tools/qualify/`.
 * - Existing login is read in place. Claude: persistSession false, tools [],
 *   no settings/MCP. Codex: read-only/never only bounds writes/approvals; it
 *   does NOT isolate the personal ~/.codex config (MCP may load) or prove
 *   no-tool, and this tool opens no policy profile. Codex events are audited:
 *   any non-message item fails as TOOL_EVENT_OBSERVED. The prompt is a request.
 * - Results emit only responseMatched, a fixed errorCode and a fixed
 *   diagnostic (never raw model/error text); each round trip is timeout-bounded.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BACKEND_CANDIDATES,
  resolveSdkModule,
  type ResolvedSdkModule,
} from "../src/backends/registry";

const BASE_ACTION_DIR = resolve(import.meta.dir, "..");
const LOCAL_TOOLS_DIR = join(
  BASE_ACTION_DIR,
  "..",
  "node_modules",
  ".local-tools",
);

const RUNNABLE_BACKENDS = ["claude", "codex"] as const;
type RunnableBackend = (typeof RUNNABLE_BACKENDS)[number];

const CLI_PACKAGES: Readonly<Record<RunnableBackend, string>> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
};

const VERIFIED_PLATFORM = "win32";
const VERIFIED_ARCH = "x64";

const PROMPT_TOKEN = "QUALIFY-LOCAL-OK";
const READONLY_PROMPT =
  "This is a read-only capability check. " +
  `Reply with exactly this token and nothing else: ${PROMPT_TOKEN}. ` +
  "Do not call any tool. Do not read, write, edit or run anything.";

/** OS/runtime variables needed to start and to find the existing login. */
const BASELINE_ENV_KEYS: readonly string[] =
  "PATH PATHEXT SHELL ComSpec SystemRoot SystemDrive windir OS PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS TEMP TMP TMPDIR HOME USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMDATA USERNAME USERDOMAIN LOGONSERVER ProgramFiles ProgramFiles(x86) ProgramW6432 CommonProgramFiles CommonProgramFiles(x86) CommonProgramW6432".split(
    " ",
  );

/** Only these credential values are forwarded; values are never printed. */
const BACKEND_CREDENTIAL_KEYS: Readonly<
  Record<RunnableBackend, readonly string[]>
> = {
  claude:
    "ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_BASE_URL ANTHROPIC_API_URL".split(
      " ",
    ),
  codex: "CODEX_API_KEY OPENAI_API_KEY".split(" "),
};

const SENSITIVE_ENV_PREFIXES: readonly string[] =
  "GITHUB_ GH_ ACTIONS_ INPUT_ ALL_INPUTS CODEBUDDY_ VSCODE_ BAGGAGE".split(
    " ",
  );

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;

class QualifyError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "QualifyError";
    this.code = code;
  }
}

class UsageError extends QualifyError {
  constructor(message: string) {
    super("USAGE", message);
    this.name = "UsageError";
  }
}

interface CommandOptions {
  readonly requestedBackend?: string;
  readonly backend?: RunnableBackend;
  readonly preflight: boolean;
  readonly timeoutMs: number;
  readonly help: boolean;
}

function usage(): string {
  return [
    "Usage: bun run base-action/scripts/qualify-local.ts --backend <claude|codex> [options]",
    "",
    "Runs a one-turn, no-tool, read-only model qualification with the local CLI.",
    "Only claude and codex are supported; no model runs without --backend.",
    "",
    "Options:",
    "  --backend <id>     claude or codex (required for a model call)",
    "  --preflight        resolve SDK/CLI/pins and isolation only; no model",
    "  --timeout-ms <n>   bounded per-call timeout (default 60000, max 600000)",
    "  -h, --help         show this help",
    "",
    "Examples:",
    "  bun run base-action/scripts/qualify-local.ts --preflight --backend claude",
    "  bun run base-action/scripts/qualify-local.ts --backend claude",
  ].join("\n");
}

function parseArgs(argv: readonly string[]): CommandOptions {
  let requestedBackend: string | undefined;
  let preflight = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--preflight") {
      preflight = true;
      continue;
    }
    if (arg === "--backend" || arg === "--timeout-ms") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new UsageError(`${arg} requires a value`);
      }
      index += 1;
      if (arg === "--backend") {
        requestedBackend = value;
      } else {
        timeoutMs = parseTimeout(value);
      }
      continue;
    }
    if (arg.startsWith("--backend=")) {
      requestedBackend = arg.slice("--backend=".length);
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = parseTimeout(arg.slice("--timeout-ms=".length));
      continue;
    }
    if (arg.startsWith("-")) {
      throw new UsageError(`unknown option ${arg}`);
    }
    throw new UsageError(`unexpected argument ${arg}; use --backend <id>`);
  }

  const backend =
    requestedBackend === undefined
      ? undefined
      : asRunnableBackend(requestedBackend);
  return { requestedBackend, backend, preflight, timeoutMs, help };
}

function parseTimeout(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_MS) {
    throw new UsageError(
      `--timeout-ms must be an integer between 1 and ${MAX_TIMEOUT_MS}`,
    );
  }
  return parsed;
}

function asRunnableBackend(value: string): RunnableBackend | undefined {
  return (RUNNABLE_BACKENDS as readonly string[]).includes(value)
    ? (value as RunnableBackend)
    : undefined;
}

interface BuiltEnvironment {
  readonly env: Record<string, string>;
  readonly credentialKeys: readonly string[];
  readonly excludedSensitiveKeys: readonly string[];
}

function readEnvCaseInsensitive(
  source: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(source)) {
    if (key.toLowerCase() === wanted) {
      return source[key];
    }
  }
  return undefined;
}

function buildChildEnvironment(backend: RunnableBackend): BuiltEnvironment {
  const env: Record<string, string> = {};
  for (const name of BASELINE_ENV_KEYS) {
    const value = readEnvCaseInsensitive(process.env, name);
    if (value !== undefined) {
      env[name] = value;
    }
  }

  const credentialKeys: string[] = [];
  for (const name of BACKEND_CREDENTIAL_KEYS[backend]) {
    const value = readEnvCaseInsensitive(process.env, name);
    if (value !== undefined && value.length > 0) {
      env[name] = value;
      credentialKeys.push(name);
    }
  }

  const excludedSensitiveKeys: string[] = [];
  for (const key of Object.keys(process.env)) {
    if (!isAllowedKey(key, backend) && matchesSensitivePrefix(key)) {
      excludedSensitiveKeys.push(key);
    }
  }
  return {
    env,
    credentialKeys,
    excludedSensitiveKeys: excludedSensitiveKeys.sort(),
  };
}

function isAllowedKey(key: string, backend: RunnableBackend): boolean {
  const lower = key.toLowerCase();
  return (
    BASELINE_ENV_KEYS.some((name) => name.toLowerCase() === lower) ||
    BACKEND_CREDENTIAL_KEYS[backend].some(
      (name) => name.toLowerCase() === lower,
    )
  );
}

function matchesSensitivePrefix(key: string): boolean {
  const upper = key.toUpperCase();
  return SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function assertVerifiedPlatform(): void {
  if (
    process.platform !== VERIFIED_PLATFORM ||
    process.arch !== VERIFIED_ARCH
  ) {
    throw new QualifyError(
      "UNSUPPORTED_PLATFORM",
      `only the verified ${VERIFIED_PLATFORM}-${VERIFIED_ARCH} layout is supported`,
    );
  }
}

interface ResolvedCli {
  readonly packageName: string;
  readonly version: string;
  readonly executablePath: string;
}

function resolveCli(backend: RunnableBackend): ResolvedCli {
  const packageName = CLI_PACKAGES[backend];
  const npmRoot = resolveNpmGlobalRoot();
  const packageDir = join(npmRoot, "node_modules", ...packageName.split("/"));
  if (!isDirectory(packageDir)) {
    throw new QualifyError(
      "CLI_NOT_FOUND",
      `${packageName} is not installed under the npm global root`,
    );
  }

  const manifest = readCliManifest(packageDir);
  const expectedVersion = BACKEND_CANDIDATES[backend].cliVersion;
  if (manifest.name !== packageName) {
    throw new QualifyError(
      "CLI_NAME_MISMATCH",
      `${packageName} does not match the installed manifest name`,
    );
  }
  if (manifest.version !== expectedVersion) {
    throw new QualifyError(
      "CLI_VERSION_MISMATCH",
      `${packageName} does not match the observed version; this tool does not upgrade a CLI`,
    );
  }

  return {
    packageName,
    version: expectedVersion,
    executablePath:
      backend === "claude"
        ? resolveClaudeExecutable(packageDir)
        : resolveCodexExecutable(packageDir),
  };
}

interface CliManifest {
  readonly name: string;
  readonly version: string;
}

function readCliManifest(packageDir: string): CliManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileSync(join(packageDir, "package.json"), "utf8").replace(
        /^\uFEFF/,
        "",
      ),
    );
  } catch {
    throw new QualifyError(
      "CLI_MANIFEST_INVALID",
      "the installed CLI manifest is not readable JSON",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new QualifyError(
      "CLI_MANIFEST_INVALID",
      "the installed CLI manifest is not an object",
    );
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.name !== "string" || typeof record.version !== "string") {
    throw new QualifyError(
      "CLI_MANIFEST_INVALID",
      "the installed CLI manifest lacks a string name/version",
    );
  }
  return { name: record.name, version: record.version };
}

function resolveNpmGlobalRoot(): string {
  const appData = readEnvCaseInsensitive(process.env, "APPDATA");
  if (appData !== undefined && appData.length > 0) {
    return join(appData, "npm");
  }
  const home = readEnvCaseInsensitive(process.env, "USERPROFILE");
  if (home !== undefined && home.length > 0) {
    return join(home, "AppData", "Roaming", "npm");
  }
  throw new QualifyError(
    "NPM_ROOT_UNKNOWN",
    "the npm global root could not be located",
  );
}

function resolveClaudeExecutable(packageDir: string): string {
  const executablePath = join(packageDir, "bin", "claude.exe");
  if (!isFile(executablePath)) {
    throw new QualifyError(
      "CLI_EXECUTABLE_MISSING",
      "the Claude CLI executable is missing",
    );
  }
  return executablePath;
}

function resolveCodexExecutable(packageDir: string): string {
  // win32-x64 native binary; this SDK has no platform package, so the explicit
  // codexPathOverride points at the npm global `@openai/codex`.
  const executablePath = join(
    packageDir,
    "node_modules",
    "@openai",
    "codex-win32-x64",
    "vendor",
    "x86_64-pc-windows-msvc",
    "bin",
    "codex.exe",
  );
  if (!isFile(executablePath)) {
    throw new QualifyError(
      "CLI_EXECUTABLE_MISSING",
      "the Codex native binary is missing",
    );
  }
  return executablePath;
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

interface Isolation {
  readonly runDir: string;
  readonly workDir: string;
}

function prepareIsolation(): Isolation {
  if (!isDirectory(LOCAL_TOOLS_DIR)) {
    throw new QualifyError(
      "ISOLATION_PARENT_MISSING",
      "the isolation parent directory does not exist",
    );
  }
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const runDir = join(LOCAL_TOOLS_DIR, "qualify", runId);
  const workDir = join(runDir, "work");
  try {
    mkdirSync(workDir, { recursive: true });
  } catch {
    throw new QualifyError(
      "ISOLATION_CREATE_FAILED",
      "the isolated work directory could not be created",
    );
  }
  return { runDir, workDir };
}

interface ClaudeQuery extends AsyncIterable<Record<string, unknown>> {
  /** Public SDK surface: release the CLI transport. Safe after an abort. */
  close(): void;
}

interface ClaudeSdkModule {
  query(params: {
    prompt: string;
    options: Record<string, unknown>;
  }): ClaudeQuery;
}

interface CodexSdkModule {
  Codex: new (options?: Record<string, unknown>) => {
    startThread(options?: Record<string, unknown>): {
      runStreamed(
        input: string,
        turnOptions?: Record<string, unknown>,
      ): Promise<{ events: AsyncIterable<Record<string, unknown>> }>;
    };
  };
}

async function importClaudeSdk(modulePath: string): Promise<ClaudeSdkModule> {
  const module = (await import(
    pathToFileURL(modulePath).href
  )) as unknown as Record<string, unknown>;
  if (typeof module.query !== "function") {
    throw new QualifyError(
      "SDK_EXPORT_MISSING",
      "the Claude SDK has no query() export",
    );
  }
  return module as unknown as ClaudeSdkModule;
}

async function importCodexSdk(modulePath: string): Promise<CodexSdkModule> {
  const module = (await import(
    pathToFileURL(modulePath).href
  )) as unknown as Record<string, unknown>;
  if (typeof module.Codex !== "function") {
    throw new QualifyError(
      "SDK_EXPORT_MISSING",
      "the Codex SDK has no Codex export",
    );
  }
  return module as unknown as CodexSdkModule;
}

export type Outcome = "passed" | "failed" | "blocked";

export type QualificationErrorCode =
  | "AUTH_UNAVAILABLE"
  | "TIMEOUT"
  | "BLOCKED"
  | "TOOL_EVENT_OBSERVED"
  | "TURN_FAILED"
  | "NO_TERMINAL_EVENT"
  | "SDK_EXIT_NONZERO"
  | "RESULT_FAILED"
  | "TOKEN_MISMATCH"
  | "NO_RESULT"
  | "EXECUTION_ERROR";

const AUTH_PATTERN =
  /not logged in|please run \/login|not authenticated|unauthorized|authentication (failed|required)|invalid api key|api key (is )?(missing|invalid|expired)|\b401\b/i;
const BLOCKED_PATTERN =
  /EACCES|EPERM|permission denied|access is denied|operation not permitted|not permitted|sandbox/i;
const EXIT_PATTERN = /exited with (code|signal)|non-zero exit/i;

/** Codex item types that are not tool activity. */
const SAFE_CODEX_ITEM_TYPES: ReadonlySet<string> = new Set([
  "agent_message",
  "reasoning",
]);

export interface Assessment {
  readonly status: Outcome;
  readonly errorCode: QualificationErrorCode | null;
  readonly diagnostic: string | null;
  readonly responseMatched: boolean;
  readonly toolEventObserved: boolean;
}

function assessment(
  status: Outcome,
  errorCode: QualificationErrorCode | null,
  diagnostic: string | null,
  responseMatched: boolean,
  toolEventObserved = false,
): Assessment {
  return { status, errorCode, diagnostic, responseMatched, toolEventObserved };
}

export interface CodexReduction {
  readonly completed: boolean;
  readonly failed: boolean;
  readonly toolEventObserved: boolean;
  readonly agentText: string;
}

/**
 * Reduces Codex events without deciding success. Any item event whose type is
 * not message/reasoning is a tool violation; an item with no usable type is
 * treated conservatively as one too.
 */
export function reduceCodexEvents(
  events: readonly Record<string, unknown>[],
): CodexReduction {
  let completed = false;
  let failed = false;
  let toolEventObserved = false;
  const agentTexts: string[] = [];

  for (const event of events) {
    const type = event.type;
    if (type === "turn.completed") {
      completed = true;
    } else if (type === "turn.failed") {
      failed = true;
    }
    if (typeof type !== "string" || !type.startsWith("item.")) {
      continue;
    }
    const item = event.item;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      toolEventObserved = true;
      continue;
    }
    const record = item as Record<string, unknown>;
    const itemType = record.type;
    if (typeof itemType !== "string") {
      toolEventObserved = true;
      continue;
    }
    if (!SAFE_CODEX_ITEM_TYPES.has(itemType)) {
      toolEventObserved = true;
      continue;
    }
    if (itemType === "agent_message" && typeof record.text === "string") {
      agentTexts.push(record.text);
    }
  }
  return {
    completed,
    failed,
    toolEventObserved,
    agentText: agentTexts.join("\n"),
  };
}

/** Turns a reduction into a fixed outcome; a tool item always fails. */
export function assessCodexEvents(reduction: CodexReduction): Assessment {
  const matched = reduction.agentText.includes(PROMPT_TOKEN);
  if (reduction.toolEventObserved) {
    return assessment(
      "failed",
      "TOOL_EVENT_OBSERVED",
      "a tool item appeared during the no-tool qualification",
      matched,
      true,
    );
  }
  if (reduction.failed) {
    return assessment(
      "failed",
      "TURN_FAILED",
      "Codex reported a failed turn",
      matched,
    );
  }
  if (!reduction.completed) {
    return assessment(
      "failed",
      "NO_TERMINAL_EVENT",
      "the stream ended without a successful terminal event",
      matched,
    );
  }
  if (!matched) {
    return assessment(
      "failed",
      "TOKEN_MISMATCH",
      "the model replied without the qualification token",
      false,
    );
  }
  return assessment("passed", null, null, true);
}

/** Classifies a finished Claude result; auth text maps to a fixed code only. */
export function assessClaudeResult(
  succeeded: boolean,
  text: string,
): Assessment {
  const matched = text.includes(PROMPT_TOKEN);
  if (succeeded && matched) {
    return assessment("passed", null, null, true);
  }
  if (AUTH_PATTERN.test(text)) {
    return assessment(
      "failed",
      "AUTH_UNAVAILABLE",
      "the CLI reported the existing login is not usable",
      matched,
    );
  }
  if (!succeeded) {
    return assessment(
      "failed",
      "RESULT_FAILED",
      "the SDK reported a failed result",
      matched,
    );
  }
  return assessment(
    "failed",
    "TOKEN_MISMATCH",
    "the model replied without the qualification token",
    matched,
  );
}

export interface ExecutionFailure {
  readonly status: Outcome;
  readonly errorCode: QualificationErrorCode;
  readonly diagnostic: string;
  readonly timedOut: boolean;
}

function failure(
  status: Outcome,
  errorCode: QualificationErrorCode,
  diagnostic: string,
  timedOut: boolean,
): ExecutionFailure {
  return { status, errorCode, diagnostic, timedOut };
}

/**
 * Classifies a thrown execution error into a fixed code. Raw text is inspected
 * only here and is never returned or printed.
 */
export function classifyExecutionFailure(
  error: unknown,
  aborted: boolean,
): ExecutionFailure {
  if (aborted) {
    return failure("failed", "TIMEOUT", "the bounded timeout elapsed", true);
  }
  const raw = error instanceof Error ? `${error.name} ${error.message}` : "";
  if (BLOCKED_PATTERN.test(raw)) {
    return failure("blocked", "BLOCKED", "the host denied the call", false);
  }
  if (AUTH_PATTERN.test(raw)) {
    return failure(
      "failed",
      "AUTH_UNAVAILABLE",
      "the CLI reported the existing login is not usable",
      false,
    );
  }
  if (EXIT_PATTERN.test(raw)) {
    return failure(
      "failed",
      "SDK_EXIT_NONZERO",
      "the CLI exited before a successful terminal event",
      false,
    );
  }
  return failure(
    "failed",
    "EXECUTION_ERROR",
    "the SDK reported an execution error",
    false,
  );
}

/**
 * Fully drains a stream into an existing accumulator so events already yielded
 * are kept even if the stream throws at the end (for example on a non-zero CLI
 * exit). Returns the same accumulator.
 */
export async function drainEvents(
  events: AsyncIterable<Record<string, unknown>>,
  into: Array<Record<string, unknown>> = [],
): Promise<Array<Record<string, unknown>>> {
  for await (const event of events) {
    into.push(event);
  }
  return into;
}

interface Preflight {
  readonly backend: RunnableBackend;
  readonly sdk: ResolvedSdkModule;
  readonly cli: ResolvedCli;
  readonly isolation: Isolation;
  readonly childEnv: Record<string, string>;
  readonly credentialKeys: readonly string[];
  readonly excludedSensitiveKeys: readonly string[];
  readonly credentialSource: "env" | "existing-login" | "none";
  readonly existingLoginPresent: boolean;
}

async function runPreflight(backend: RunnableBackend): Promise<Preflight> {
  assertVerifiedPlatform();
  // All three SDKs share base-action/node_modules. The registry's default
  // root is this base-action checkout, so no per-backend runtime directory is
  // assumed here; the CLI stays the preinstalled one resolved below.
  const sdk = resolveSdkModule(backend);
  const cli = resolveCli(backend);
  const isolation = prepareIsolation();
  const built = buildChildEnvironment(backend);
  const existingLoginPresent = detectExistingLogin(backend);

  // Importing the real module proves Bun can load the pinned SDK and that its
  // entry exports what the model call uses. This is offline.
  if (backend === "claude") {
    await importClaudeSdk(sdk.modulePath);
  } else {
    await importCodexSdk(sdk.modulePath);
  }

  return {
    backend,
    sdk,
    cli,
    isolation,
    childEnv: built.env,
    credentialKeys: built.credentialKeys,
    excludedSensitiveKeys: built.excludedSensitiveKeys,
    credentialSource:
      built.credentialKeys.length > 0
        ? "env"
        : existingLoginPresent
          ? "existing-login"
          : "none",
    existingLoginPresent,
  };
}

function detectExistingLogin(backend: RunnableBackend): boolean {
  const home =
    readEnvCaseInsensitive(process.env, "USERPROFILE") ??
    readEnvCaseInsensitive(process.env, "HOME");
  if (home === undefined || home.length === 0) {
    return false;
  }
  return backend === "claude"
    ? existsSync(join(home, ".claude.json")) ||
        existsSync(join(home, ".claude", ".credentials.json"))
    : existsSync(join(home, ".codex", "auth.json"));
}

interface QualificationResult {
  readonly status: Outcome;
  readonly mode: "preflight" | "model";
  readonly backend: RunnableBackend;
  readonly isolationDir: string;
  readonly sdk: { package: string; version: string; modulePath: string };
  readonly cli: { package: string; version: string; executablePath: string };
  readonly credentialSource: Preflight["credentialSource"];
  readonly existingLoginPresent: boolean;
  readonly credentialEnvKeys: readonly string[];
  readonly excludedSensitiveEnvKeys: readonly string[];
  readonly responseMatched: boolean;
  readonly toolEventObserved: boolean;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly errorCode: QualificationErrorCode | null;
  readonly diagnostic: string | null;
}

function baseResult(
  preflight: Preflight,
  overrides: Partial<QualificationResult> &
    Pick<QualificationResult, "status" | "mode">,
): QualificationResult {
  return {
    backend: preflight.backend,
    isolationDir: preflight.isolation.runDir,
    sdk: {
      package: preflight.sdk.packageName,
      version: preflight.sdk.version,
      modulePath: preflight.sdk.modulePath,
    },
    cli: {
      package: preflight.cli.packageName,
      version: preflight.cli.version,
      executablePath: preflight.cli.executablePath,
    },
    credentialSource: preflight.credentialSource,
    existingLoginPresent: preflight.existingLoginPresent,
    credentialEnvKeys: preflight.credentialKeys,
    excludedSensitiveEnvKeys: preflight.excludedSensitiveKeys,
    responseMatched: false,
    toolEventObserved: false,
    durationMs: 0,
    timedOut: false,
    errorCode: null,
    diagnostic: null,
    ...overrides,
  };
}

function assessmentResult(
  preflight: Preflight,
  startedAt: number,
  result: Assessment,
): QualificationResult {
  return baseResult(preflight, {
    status: result.status,
    mode: "model",
    durationMs: Date.now() - startedAt,
    responseMatched: result.responseMatched,
    toolEventObserved: result.toolEventObserved,
    errorCode: result.errorCode,
    diagnostic: result.diagnostic,
  });
}

function runModelQualification(
  preflight: Preflight,
  timeoutMs: number,
): Promise<QualificationResult> {
  return preflight.backend === "claude"
    ? runClaudeQualification(preflight, timeoutMs)
    : runCodexQualification(preflight, timeoutMs);
}

async function runClaudeQualification(
  preflight: Preflight,
  timeoutMs: number,
): Promise<QualificationResult> {
  const sdk = await importClaudeSdk(preflight.sdk.modulePath);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  const messages: Array<Record<string, unknown>> = [];
  let resultMessage: Record<string, unknown> | undefined;
  let session: ClaudeQuery | undefined;

  try {
    session = sdk.query({
      prompt: READONLY_PROMPT,
      options: {
        pathToClaudeCodeExecutable: preflight.cli.executablePath,
        cwd: preflight.isolation.workDir,
        env: preflight.childEnv,
        maxTurns: 1,
        persistSession: false,
        settingSources: [],
        mcpServers: {},
        strictMcpConfig: true,
        tools: [],
        permissionMode: "dontAsk",
        abortController: controller,
      },
    });
    for await (const message of session) {
      messages.push(message);
      // A result message is terminal by SDK contract; break so a post-result
      // hang cannot stall the bounded qualification.
      if (message.type === "result") {
        resultMessage = message;
        break;
      }
    }
  } catch (error) {
    return failureResult(
      preflight,
      startedAt,
      classifyExecutionFailure(error, controller.signal.aborted),
    );
  } finally {
    clearTimeout(timer);
    // Release the transport explicitly on a normal result break and on abort
    // instead of relying on the iterator break to clean up.
    session?.close();
  }

  if (resultMessage === undefined) {
    return baseResult(preflight, {
      status: "failed",
      mode: "model",
      durationMs: Date.now() - startedAt,
      errorCode: "NO_RESULT",
      diagnostic: "the SDK produced no result message",
    });
  }

  const text = claudeText(resultMessage, messages);
  const succeeded =
    resultMessage.subtype === "success" && resultMessage.is_error === false;
  return assessmentResult(
    preflight,
    startedAt,
    assessClaudeResult(succeeded, text),
  );
}

async function runCodexQualification(
  preflight: Preflight,
  timeoutMs: number,
): Promise<QualificationResult> {
  const sdk = await importCodexSdk(preflight.sdk.modulePath);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  const events: Array<Record<string, unknown>> = [];

  try {
    const codex = new sdk.Codex({
      codexPathOverride: preflight.cli.executablePath,
      env: preflight.childEnv,
    });
    const thread = codex.startThread({
      workingDirectory: preflight.isolation.workDir,
      sandboxMode: "read-only",
      approvalPolicy: "never",
      skipGitRepoCheck: true,
      webSearchEnabled: false,
    });
    const streamed = await thread.runStreamed(READONLY_PROMPT, {
      signal: controller.signal,
    });
    // Drain to the end into the live accumulator: a non-zero CLI exit is
    // reported only after the stream ends, so events yielded before that throw
    // must already be retained for the catch below.
    await drainEvents(streamed.events, events);
  } catch (error) {
    const reduction = reduceCodexEvents(events);
    if (reduction.toolEventObserved || reduction.failed) {
      return assessmentResult(
        preflight,
        startedAt,
        assessCodexEvents(reduction),
      );
    }
    return failureResult(
      preflight,
      startedAt,
      classifyExecutionFailure(error, controller.signal.aborted),
    );
  } finally {
    clearTimeout(timer);
  }

  return assessmentResult(
    preflight,
    startedAt,
    assessCodexEvents(reduceCodexEvents(events)),
  );
}

function failureResult(
  preflight: Preflight,
  startedAt: number,
  failure: ExecutionFailure,
): QualificationResult {
  return baseResult(preflight, {
    status: failure.status,
    mode: "model",
    durationMs: Date.now() - startedAt,
    timedOut: failure.timedOut,
    errorCode: failure.errorCode,
    diagnostic: failure.diagnostic,
  });
}

/** Internal only: never printed; used to match the token and detect auth. */
function claudeText(
  resultMessage: Record<string, unknown>,
  messages: readonly Record<string, unknown>[],
): string {
  if (typeof resultMessage.result === "string") {
    return resultMessage.result;
  }
  return messages
    .filter((message) => message.type === "assistant")
    .map((message) => JSON.stringify(message))
    .join("\n");
}

async function main(argv: readonly string[]): Promise<number> {
  let options: CommandOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`qualify-local: ${error.message}`);
      console.error(usage());
      return 2;
    }
    throw error;
  }

  if (options.help) {
    console.log(usage());
    return 0;
  }
  if (options.requestedBackend === undefined) {
    console.error(
      "qualify-local: refusing to run a model without an explicit --backend",
    );
    console.error(usage());
    return 2;
  }
  if (options.backend === undefined) {
    console.error(
      `qualify-local: unsupported backend ${options.requestedBackend}; this tool supports ${RUNNABLE_BACKENDS.join(", ")}`,
    );
    return 2;
  }

  const preflight = await runPreflight(options.backend);
  if (options.preflight) {
    console.log(
      JSON.stringify(
        baseResult(preflight, { status: "passed", mode: "preflight" }),
        null,
        2,
      ),
    );
    return 0;
  }

  console.error(
    `qualify-local: running ${options.backend} read-only model qualification (timeout ${options.timeoutMs}ms)`,
  );
  const result = await runModelQualification(preflight, options.timeoutMs);
  console.log(JSON.stringify(result, null, 2));
  return result.status === "passed" ? 0 : result.status === "blocked" ? 3 : 1;
}

function codeOf(error: unknown): string | undefined {
  if (error instanceof QualifyError) {
    return error.code;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Fixed, non-sensitive message for any uncaught top-level failure. */
function safeTopLevelMessage(code: string | undefined): string {
  switch (code) {
    case "UNSUPPORTED_PLATFORM":
      return "only the verified win32-x64 layout is supported";
    case "CLI_NOT_FOUND":
    case "CLI_MANIFEST_INVALID":
    case "CLI_NAME_MISMATCH":
    case "CLI_VERSION_MISMATCH":
    case "CLI_EXECUTABLE_MISSING":
    case "NPM_ROOT_UNKNOWN":
      return "the local CLI prerequisite check failed";
    case "ISOLATION_PARENT_MISSING":
    case "ISOLATION_CREATE_FAILED":
      return "the isolated work directory could not be prepared";
    case "SDK_NOT_FOUND":
    case "SDK_MANIFEST_NOT_FOUND":
    case "SDK_MANIFEST_INVALID":
    case "SDK_NAME_MISMATCH":
    case "SDK_VERSION_MISMATCH":
    case "INVALID_BACKEND":
    case "INVALID_TRUSTED_ROOT":
      return "the pinned SDK could not be resolved";
    case "SDK_EXPORT_MISSING":
      return "the pinned SDK entry did not expose the expected export";
    default:
      return "the qualification tool could not complete";
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const code = codeOf(error);
      const prefix = code === undefined ? "" : ` [${code}]`;
      console.error(`qualify-local:${prefix} ${safeTopLevelMessage(code)}`);
      process.exitCode = 1;
    });
}
