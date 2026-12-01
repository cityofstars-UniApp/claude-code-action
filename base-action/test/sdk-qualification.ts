#!/usr/bin/env bun

/**
 * SDK transmission qualification for the pinned Claude, Codex and CodeBuddy
 * SDKs (`BACKEND_CANDIDATES` in `src/backends/registry.ts`).
 *
 * Every case drives the real, installed SDK against a fake CLI, so the SDK's
 * own argv building, environment handling, cwd handling, stderr capture,
 * streaming decode, control channel and process management all run for real.
 * A fake CLI can prove transmission and plumbing only:
 *
 *   - the explicit executable path is the one the SDK launched,
 *   - the cwd and environment the child actually received,
 *   - streaming success, streaming failure and non-zero exits,
 *   - cancellation and whether the child PID really stopped,
 *   - schema, resume, config and MCP parameters that reached the CLI,
 *   - the control channel the SDK opened: permission asks answered per
 *     request id, MCP status replies, interrupt acknowledgement.
 *
 * It proves nothing about a real CLI, a real credential, real model output or
 * real policy enforcement. The control-protocol cases drive a simulated peer:
 * an allowed or denied `can_use_tool` ask and an `mcp_status` reply prove the
 * request/response plumbing, not that a real CLI would ask, allow or report
 * the same. A schema handed over through `extraArgs` proves the flag reached
 * the CLI, not that a real CLI accepts that flag. No fake protocol can show
 * that a sandbox mode, an approval policy, a permission mode or an MCP
 * isolation boundary is enforced, so the registry matrix must stay `candidate`
 * / `realControlVerified: false` after this file runs (asserted below).
 *
 * Cancellation is judged by the child's PID (`process.kill(pid, 0)`), never by
 * a heartbeat alone: a suspended process stops ticking without being gone, and
 * the fixture's own 30s safety stop writes a marker so it can never pass as an
 * SDK-initiated exit. The PID covers the direct child only — a real CLI's own
 * grandchildren and process-tree control stay unverified.
 *
 * Run this file explicitly —
 * `bun test ./base-action/test/sdk-qualification.ts` (the `./` makes Bun treat
 * the argument as a path instead of a filename filter) — because it must not
 * be part of the default `bun test` run: other test files call `mock.module()`
 * on the Claude Agent SDK, and a mocked SDK would never spawn the fake CLI
 * these cases depend on. The file is deliberately not named `*.test.ts`, so
 * Bun's discovery skips it; that also keeps a checkout without the optional
 * runtime SDKs installable and green for the default run.
 *
 * Environment requirements, all satisfied by the checked-in project tree:
 *   - `base-action/node_modules/@anthropic-ai/claude-agent-sdk@0.3.333`,
 *   - `base-action/runtime-sdks/{codex,codebuddy}/node_modules`,
 *   - a Node.js 22.15+/23.5+ on PATH for the Codex entry proxy. Without one the
 *     four Codex cases are skipped and every other case still runs.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BACKEND_CANDIDATES,
  getBackendSupport,
  resolveSdkModule,
} from "../src/backends/registry";
import type { BackendId } from "../src/backends/registry";

// These cases spawn real child processes; the slowest one waits for the Claude
// SDK to escalate to a hard kill, so the default 5s per test is too short.
setDefaultTimeout(30_000);

const BASE_ACTION_ROOT = resolve(import.meta.dir, "..");
const FIXTURE_DIR = join(import.meta.dir, "fixtures", "sdk-qualification");

const CLAUDE_CLI = join(FIXTURE_DIR, "claude-cli.mjs");
const CODEBUDDY_CLI = join(FIXTURE_DIR, "codebuddy-cli.mjs");
// The Codex SDK has no JavaScript entry point, so `codex-preload.cjs` is
// preloaded into a Node.js runtime and redirects the entry to `codex-cli.mjs`.
const CODEX_PRELOAD = join(FIXTURE_DIR, "codex-preload.cjs");

/** Sent through `options.env`; its presence proves the SDK forwarded it. */
const ENV_SENTINEL_KEY = "SDKQ_ENV_SENTINEL";
const ENV_SENTINEL_VALUE = "sdk-qualification-env-sentinel";
/** Set on this process only; it must not reach a child that replaces env. */
const PARENT_ONLY_KEY = "SDKQ_PARENT_ONLY";
const PARENT_ONLY_VALUE = "sdk-qualification-parent-only";

/** Prompt text asserted on the CLI's stdin. */
const PROMPT_TEXT = "qualification prompt";

/** Schema requested from every backend that supports one. */
const JSON_SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" }, note: { type: "string" } },
  required: ["ok"],
} as const;

/** MCP server definition in the common stdio shape all three SDKs accept. */
const MCP_SERVERS = {
  "fake-mcp": {
    type: "stdio",
    command: "node",
    args: ["fake-mcp-server.js"],
    env: { FAKE_MCP_FLAG: "1" },
  },
} as const;

/** Values the fake CLI answers with; kept in sync with `fake-cli.mjs`. */
const FAKE_ANSWER_TEXT = "fake-cli answer";
const FAKE_STDERR_MARKER = "fake-cli stderr marker";
const FAKE_THREAD_ID = "0199a0c0-0000-7000-8000-000000000001";
/** Request ids the fixture's two simulated `can_use_tool` asks carry. */
const FAKE_PERMISSION_REQUEST_IDS = [
  "sdkq-can-use-tool-1",
  "sdkq-can-use-tool-2",
];
const FAKE_STRUCTURED_OUTPUT = { ok: true, note: "fake-cli" };

// ---------------------------------------------------------------------------
// types for the dynamically imported SDKs (the packages are not dependencies
// of base-action, so their own types are not resolvable from this file)
// ---------------------------------------------------------------------------

interface SdkMessage {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  errors?: unknown;
  structured_output?: unknown;
  [key: string]: unknown;
}

/**
 * A control_response the SDK wrote back to the fake CLI. The envelope is the
 * same in both streaming SDKs: the answer echoes the request's `request_id`.
 */
interface ControlResponseRecord {
  type: string;
  response: {
    subtype?: string;
    request_id?: string;
    response?: {
      behavior?: string;
      message?: string;
      updatedInput?: Record<string, unknown>;
      toolUseID?: string;
      mcpServers?: unknown;
    };
    error?: string;
  };
}

/**
 * The `query()` handle the streaming SDKs return.
 *
 * Every member below is public API of the pinned package; the comments name
 * where it is declared, because the packages are not dependencies of
 * base-action and their types cannot be imported here:
 *   - `mcpServerStatus()` / `interrupt()` / `close()`:
 *     `@anthropic-ai/claude-agent-sdk@0.3.333` `sdk.d.ts` (3411 / 3233 / 3661),
 *   - `mcpServerStatus()` / `interrupt()` / `return()` (`AsyncGenerator`):
 *     `@tencent-ai/agent-sdk@0.3.308` `lib/query.d.ts`. Its one-shot `Query`
 *     has no `close()`; the transport is closed by a private `cleanup()`.
 */
interface StreamingQuery extends AsyncIterable<SdkMessage> {
  close?(): void;
  interrupt?(): Promise<unknown>;
  mcpServerStatus?(): Promise<unknown>;
  return?(): Promise<unknown>;
}

interface StreamingSdk {
  query(params: {
    prompt: string;
    options: Record<string, unknown>;
  }): StreamingQuery;
}

/** The `canUseTool` callback's third argument, narrowed to what is asserted. */
interface CanUseToolOptions {
  toolUseID?: string;
}

interface CodexThreadHandle {
  readonly id: string | null;
  runStreamed(
    input: string,
    turnOptions?: Record<string, unknown>,
  ): Promise<{ events: AsyncIterable<SdkMessage> }>;
}

interface CodexAgentHandle {
  startThread(options?: Record<string, unknown>): CodexThreadHandle;
  resumeThread(
    id: string,
    options?: Record<string, unknown>,
  ): CodexThreadHandle;
}

interface CodexSdkModule {
  Codex: new (options?: Record<string, unknown>) => CodexAgentHandle;
}

interface LaunchCapture {
  backend: string;
  sdkArgv: string[];
  processArgv: string[];
  execPath: string;
  isBun: boolean;
  runtimeVersions: { bun: string | null; node: string | null };
  cwd: string;
  env: Record<string, string>;
  envPresent: Record<string, boolean>;
}

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

let sandboxRoots: string[] = [];
const savedPath = process.env.PATH;
const savedParentOnly = process.env[PARENT_ONLY_KEY];
const savedExitGrace = process.env.CBC_CLI_EXIT_GRACE_MS;

/** Node.js used as the Codex entry proxy; `null` when none is usable. */
const codexRuntime = findCodexRuntime();

function findCodexRuntime(): string | null {
  const nodePath = Bun.which("node");
  if (nodePath === null) {
    return null;
  }

  // The proxy needs `module.registerHooks`; an older Node must skip, not fail.
  const probe = Bun.spawnSync([
    nodePath,
    "-e",
    "process.exit(typeof require('node:module').registerHooks === 'function' ? 0 : 1)",
  ]);
  return probe.exitCode === 0 ? nodePath : null;
}

beforeAll(() => {
  // The Claude SDK launches a JavaScript CLI with its default runtime *name*
  // ("bun" under Bun, "node" otherwise), resolved through PATH. The project
  // Bun is intentionally not installed globally, so add its directory.
  process.env.PATH = `${dirname(process.execPath)}${delimiter}${savedPath ?? ""}`;
  process.env[PARENT_ONLY_KEY] = PARENT_ONLY_VALUE;
  // The CodeBuddy transport waits 8s before hard-killing a Windows child. Only
  // the SDK host reads this; shortening it keeps the cancellation case short.
  process.env.CBC_CLI_EXIT_GRACE_MS = "400";
});

afterAll(() => {
  if (savedPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = savedPath;
  }
  if (savedParentOnly === undefined) {
    delete process.env[PARENT_ONLY_KEY];
  } else {
    process.env[PARENT_ONLY_KEY] = savedParentOnly;
  }
  if (savedExitGrace === undefined) {
    delete process.env.CBC_CLI_EXIT_GRACE_MS;
  } else {
    process.env.CBC_CLI_EXIT_GRACE_MS = savedExitGrace;
  }
});

afterEach(() => {
  for (const root of sandboxRoots) {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  }
  sandboxRoots = [];
});

function createSandbox(): string {
  const root = mkdtempSync(join(tmpdir(), "sdk-qualification-"));
  sandboxRoots.push(root);
  return root;
}

async function waitForReadable(
  path: string,
  timeoutMs = 20_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      await Bun.sleep(25);
    }
  }
  throw new Error(`Timed out waiting for the fake CLI to write ${path}`);
}

async function readLaunchCapture(capturePath: string): Promise<LaunchCapture> {
  return JSON.parse(
    await waitForReadable(`${capturePath}.json`),
  ) as LaunchCapture;
}

async function readJsonFile<T>(path: string): Promise<T> {
  return JSON.parse(await waitForReadable(path)) as T;
}

async function readJsonLines<T>(path: string): Promise<T[]> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);
}

function readOptionalText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function heartbeatTicks(path: string): number {
  const text = readOptionalText(path);
  if (text === null) {
    return -1;
  }
  return (JSON.parse(text) as { ticks: number }).ticks;
}

/** Reads the PID the fake CLI recorded of itself. */
function readChildPid(capture: string): number | null {
  const text = readOptionalText(`${capture}.pid`);
  if (text === null) {
    return null;
  }
  const parsed = JSON.parse(text) as { pid?: unknown };
  return typeof parsed.pid === "number" ? parsed.pid : null;
}

/**
 * Probes one PID without signalling it: `process.kill(pid, 0)` only reports
 * whether the process still exists. A PID that was never started, or was
 * already reaped, answers ESRCH and counts as gone.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Waits until the direct child the SDK spawned is really gone, judged by its
 * PID rather than by a heartbeat: a suspended process stops writing heartbeats
 * while it is still alive. Returns how long the exit took.
 */
async function waitForPidToExit(
  pid: number,
  deadlineMs = 20_000,
): Promise<number> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < deadlineMs) {
    if (!isProcessAlive(pid)) {
      return Date.now() - startedAt;
    }
    await Bun.sleep(50);
  }

  throw new Error(
    `The fake CLI (pid ${pid}) was still alive ${deadlineMs}ms after the SDK was asked to stop it`,
  );
}

/**
 * Waits until the fixture has recorded its PID and shown one heartbeat tick,
 * i.e. until the child is demonstrably running. A cancellation case starts
 * from this point so a child that never started cannot pass as cancelled.
 */
async function waitForRunningChild(capture: string): Promise<number> {
  await readLaunchCapture(capture);

  const pid = readChildPid(capture);
  if (pid === null) {
    throw new Error(`The fake CLI did not record a pid at ${capture}.pid`);
  }

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (heartbeatTicks(`${capture}.heartbeat`) > 0) {
      return pid;
    }
    await Bun.sleep(50);
  }

  throw new Error(`The fake CLI (pid ${pid}) never wrote a heartbeat`);
}

/**
 * Best-effort stop used from `finally` blocks: it signals the PID this run's
 * fixture recorded — never any other process — and bounded-waits for it. It
 * returns whether the child is gone instead of throwing, so a cleanup problem
 * cannot replace the assertion failure that is already being reported.
 */
async function stopRecordedChild(capture: string): Promise<boolean> {
  const pid = readChildPid(capture);
  if (pid === null || !isProcessAlive(pid)) {
    return true;
  }

  try {
    process.kill(pid);
  } catch {
    return !isProcessAlive(pid);
  }

  try {
    await waitForPidToExit(pid, 10_000);
    return true;
  } catch {
    return false;
  }
}

/**
 * The fixture's own 30s safety stop writes this marker before exiting, so a
 * cancellation case can prove the exit it observed was the SDK's doing.
 */
function safetyExitMarker(capture: string): string | null {
  return readOptionalText(`${capture}.safety-exit`);
}

/**
 * Reads `--flag value` or `--flag=value` from an argv array.
 */
function argumentValue(argv: readonly string[], flag: string): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (current === undefined) {
      continue;
    }
    if (current === flag) {
      return argv[index + 1] ?? null;
    }
    if (current.startsWith(`${flag}=`)) {
      return current.slice(flag.length + 1);
    }
  }
  return null;
}

/** Reads every occurrence of a repeated `--flag value` pair. */
function argumentValues(argv: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === flag) {
      const value = argv[index + 1];
      if (value !== undefined) {
        values.push(value);
      }
    }
  }
  return values;
}

function stdinPromptText(messages: readonly SdkMessage[]): string {
  const userMessages = messages.filter((message) => message.type === "user");
  return JSON.stringify(userMessages);
}

async function loadClaudeSdk(): Promise<StreamingSdk> {
  const resolved = resolveSdkModule("claude");
  const module = await import(pathToFileURL(resolved.modulePath).href);
  assertRealSdkModule(module, "EXIT_REASONS", "claude");
  return module as unknown as StreamingSdk;
}

async function loadCodeBuddySdk(): Promise<StreamingSdk> {
  const resolved = resolveSdkModule("codebuddy");
  const module = await import(pathToFileURL(resolved.modulePath).href);
  assertRealSdkModule(module, "ExecutionError", "codebuddy");
  return module as unknown as StreamingSdk;
}

/**
 * Guards against a `mock.module()` from another test file having replaced the
 * SDK in this process. A mock exposes only the few functions its own file
 * needs, so a marker export that only the real package has decides it; without
 * this guard the substitution would surface as a 20s capture timeout.
 */
function assertRealSdkModule(
  module: Record<string, unknown>,
  marker: string,
  backend: BackendId,
): void {
  if (!(marker in module)) {
    throw new Error(
      `The ${backend} SDK module was replaced in this process (no "${marker}" export). ` +
        "Run this file on its own: bun test ./base-action/test/sdk-qualification.ts",
    );
  }
}

async function loadCodexSdk(): Promise<{
  sdk: CodexSdkModule;
  runtimePath: string;
}> {
  if (codexRuntime === null) {
    throw new Error("no usable Node.js runtime for the Codex entry proxy");
  }
  const module = (await import(
    pathToFileURL(resolveSdkModule("codex").modulePath).href
  )) as unknown as CodexSdkModule;
  if (typeof module.Codex !== "function") {
    throw new Error(
      "The codex SDK module has no Codex constructor; run this file on its own",
    );
  }
  return { sdk: module, runtimePath: codexRuntime };
}

function baseChildEnv(
  capturePath: string,
  scenario: string,
): Record<string, string> {
  return {
    // Required for the default runtime name lookup inside the child.
    PATH: process.env.PATH ?? "",
    SDKQ_CAPTURE: capturePath,
    SDKQ_SCENARIO: scenario,
    [ENV_SENTINEL_KEY]: ENV_SENTINEL_VALUE,
  };
}

// ---------------------------------------------------------------------------
// registry facts this qualification depends on
// ---------------------------------------------------------------------------

describe("registry pins used by this qualification", () => {
  test("resolves the installed Claude Agent SDK from the base-action dependency", () => {
    const resolved = resolveSdkModule("claude");

    expect(resolved.version).toBe(BACKEND_CANDIDATES.claude.sdkVersion);
    expect(resolved.packageName).toBe("@anthropic-ai/claude-agent-sdk");
    expect(
      resolved.modulePath.startsWith(join(BASE_ACTION_ROOT, "node_modules")),
    ).toBe(true);
  });

  test("resolves the installed CodeBuddy SDK from runtime-sdks/codebuddy", () => {
    const resolved = resolveSdkModule("codebuddy");

    expect(resolved.version).toBe(BACKEND_CANDIDATES.codebuddy.sdkVersion);
    expect(resolved.packageName).toBe("@tencent-ai/agent-sdk");
    expect(
      resolved.modulePath.startsWith(
        join(BASE_ACTION_ROOT, "runtime-sdks", "codebuddy"),
      ),
    ).toBe(true);
  });

  test("resolves the installed Codex SDK from runtime-sdks/codex", () => {
    const resolved = resolveSdkModule("codex");

    expect(resolved.version).toBe(BACKEND_CANDIDATES.codex.sdkVersion);
    expect(resolved.packageName).toBe("@openai/codex-sdk");
    expect(
      resolved.modulePath.startsWith(
        join(BASE_ACTION_ROOT, "runtime-sdks", "codex"),
      ),
    ).toBe(true);
  });

  test("keeps every backend candidate and unverified after this run", () => {
    // Transmission evidence is not policy evidence: no case in this file may
    // move a combination to `verified` or claim a real control works.
    for (const backend of ["claude", "codex", "codebuddy"] as const) {
      const support = getBackendSupport(backend, "win32", "read-only");

      expect(support.status).toBe("candidate");
      expect(support.verified).toBe(false);
      expect(support.realControlVerified).toBe(false);

      // The cancellation cases probe one direct child PID. They say nothing
      // about a real CLI's own children, so process-tree control stays
      // unverified even on a platform that does not mark it unsupported.
      const linux = getBackendSupport(backend, "linux", "read-only");
      expect(linux.processTreeControl).not.toBe("verified");
      expect(linux.persistence).not.toBe("verified");
    }
  });
});

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

describe("Claude Agent SDK 0.3.333 driven by a fake CLI", () => {
  test("launches the explicit path with the expected cwd, env, resume, schema and MCP argv", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "claude");
    const sdk = await loadClaudeSdk();

    const messages: SdkMessage[] = [];
    const query = sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToClaudeCodeExecutable: CLAUDE_CLI,
        cwd: sandbox,
        env: baseChildEnv(capture, "success"),
        maxTurns: 4,
        model: "claude-fake-model",
        resume: "qualification-session",
        permissionMode: "default",
        mcpServers: MCP_SERVERS,
        mcpServersDelivery: "argv",
        strictMcpConfig: true,
        settingSources: ["project"],
        outputFormat: { type: "json_schema", schema: JSON_SCHEMA },
      },
    });
    for await (const message of query) {
      messages.push(message);
    }

    const launch = await readLaunchCapture(capture);

    // The fake CLI ran at all, under the SDK's own default JS runtime.
    expect(launch.backend).toBe("claude");
    expect(launch.isBun).toBe(Boolean(process.versions.bun));
    expect(launch.execPath.length).toBeGreaterThan(0);

    // Streamed messages: init, assistant text, terminal result.
    expect(messages.map((message) => message.type)).toEqual([
      "system",
      "assistant",
      "result",
    ]);
    expect(messages[0]?.subtype).toBe("init");
    expect(JSON.stringify(messages[1])).toContain(FAKE_ANSWER_TEXT);
    expect(messages[2]?.subtype).toBe("success");
    expect(messages[2]?.is_error).toBe(false);
    expect(messages[2]?.structured_output).toEqual(FAKE_STRUCTURED_OUTPUT);

    // argv the SDK built from the options above.
    expect(argumentValue(launch.sdkArgv, "--output-format")).toBe(
      "stream-json",
    );
    expect(argumentValue(launch.sdkArgv, "--input-format")).toBe("stream-json");
    // `--verbose` is a bare flag, so it has no value to read.
    expect(launch.sdkArgv).toContain("--verbose");
    expect(argumentValue(launch.sdkArgv, "--max-turns")).toBe("4");
    expect(argumentValue(launch.sdkArgv, "--model")).toBe("claude-fake-model");
    expect(argumentValue(launch.sdkArgv, "--resume")).toBe(
      "qualification-session",
    );
    expect(argumentValue(launch.sdkArgv, "--permission-mode")).toBe("default");
    expect(launch.sdkArgv).toContain("--strict-mcp-config");
    expect(argumentValue(launch.sdkArgv, "--setting-sources")).toBe("project");
    expect(
      JSON.parse(argumentValue(launch.sdkArgv, "--json-schema") ?? "null"),
    ).toEqual(JSON_SCHEMA);
    expect(
      JSON.parse(argumentValue(launch.sdkArgv, "--mcp-config") ?? "null"),
    ).toEqual({
      mcpServers: MCP_SERVERS,
    });

    // The child really started in the requested cwd, not just with a flag.
    expect(launch.cwd).toBe(sandbox);

    // options.env replaces the parent environment and is then extended with
    // the SDK's own markers.
    expect(launch.env[ENV_SENTINEL_KEY]).toBe(ENV_SENTINEL_VALUE);
    expect(launch.envPresent[PARENT_ONLY_KEY]).toBe(false);
    expect(launch.env.CLAUDE_CODE_ENTRYPOINT).toBe("sdk-ts");
    expect(launch.env.CLAUDE_AGENT_SDK_VERSION).toBe(
      BACKEND_CANDIDATES.claude.sdkVersion,
    );

    // The prompt reached the CLI over stdin.
    const stdin = await readJsonLines<SdkMessage>(`${capture}.stdin.jsonl`);
    expect(stdin.some((message) => message.type === "user")).toBe(true);
    expect(stdinPromptText(stdin)).toContain(PROMPT_TEXT);
  });

  test("delivers MCP servers over the initialize control channel by default", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "claude");
    const sdk = await loadClaudeSdk();

    for await (const _message of sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToClaudeCodeExecutable: CLAUDE_CLI,
        cwd: sandbox,
        env: baseChildEnv(capture, "success"),
        mcpServers: MCP_SERVERS,
      },
    })) {
      // Drain: the run has to finish so the capture is complete.
    }

    const launch = await readLaunchCapture(capture);
    const initialize = await readJsonFile<{
      request?: { subtype?: string; mcpServers?: unknown };
    }>(`${capture}.initialize.json`);

    expect(initialize.request?.subtype).toBe("initialize");
    expect(initialize.request?.mcpServers).toEqual(MCP_SERVERS);
    // Delivery over the control channel replaces the argv flag entirely.
    expect(launch.sdkArgv).toContain("--await-initialize");
    expect(argumentValue(launch.sdkArgv, "--mcp-config")).toBeNull();
  });

  test("surfaces a failed result without throwing", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "claude");
    const sdk = await loadClaudeSdk();

    const messages: SdkMessage[] = [];
    for await (const message of sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToClaudeCodeExecutable: CLAUDE_CLI,
        cwd: sandbox,
        env: baseChildEnv(capture, "fail"),
      },
    })) {
      messages.push(message);
    }

    const result = messages.at(-1);
    expect(result?.type).toBe("result");
    expect(result?.subtype).toBe("error_max_turns");
    expect(result?.is_error).toBe(true);
    expect(result?.errors).toEqual(["fake-cli reported max turns"]);
  });

  test("reports a non-zero CLI exit with the CLI's stderr", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "claude");
    const sdk = await loadClaudeSdk();

    const run = (async () => {
      for await (const _message of sdk.query({
        prompt: PROMPT_TEXT,
        options: {
          pathToClaudeCodeExecutable: CLAUDE_CLI,
          cwd: sandbox,
          env: baseChildEnv(capture, "exit-error"),
        },
      })) {
        // Drain until the transport fails.
      }
    })();

    await expect(run).rejects.toThrow(/exited with code 4/);
    await expect(run).rejects.toThrow(FAKE_STDERR_MARKER);
  });

  test("cancels by aborting and the child PID really exits", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "claude");
    const sdk = await loadClaudeSdk();
    const controller = new AbortController();

    const run = (async () => {
      for await (const _message of sdk.query({
        prompt: PROMPT_TEXT,
        options: {
          pathToClaudeCodeExecutable: CLAUDE_CLI,
          cwd: sandbox,
          env: baseChildEnv(capture, "hang"),
          abortController: controller,
        },
      })) {
        // A hanging CLI never produces a message.
      }
    })();
    // Attach a handler now so the rejection is never unhandled.
    const settled = run.then(
      () => ({ threw: false as const }),
      (error: unknown) => ({ threw: true as const, error }),
    );

    const pid = await waitForRunningChild(capture);
    try {
      controller.abort();

      const outcome = await settled;
      expect(outcome.threw).toBe(true);
      if (outcome.threw) {
        expect(String(outcome.error)).toMatch(/abort/i);
      }

      // The abort only proves the transport gave up; the process has to go
      // too. On Windows this SDK suspends a silent child with a hard kill
      // about 7s after the abort, so the window is generous on purpose.
      await waitForPidToExit(pid);
      // The fixture's own 30s stop was not what ended the child.
      expect(safetyExitMarker(capture)).toBeNull();
    } finally {
      controller.abort();
      await stopRecordedChild(capture);
    }
  });

  test("answers a canUseTool ask per request id for both allow and deny", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "claude");
    const sdk = await loadClaudeSdk();

    // `canUseTool` is the host side of the CLI's `can_use_tool` control
    // request; the fixture asks twice, so a response that ignored the request
    // id would answer the wrong ask.
    const asked: Array<{
      toolName: string;
      toolUseID: string | undefined;
      input: Record<string, unknown>;
    }> = [];

    for await (const _message of sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToClaudeCodeExecutable: CLAUDE_CLI,
        cwd: sandbox,
        env: baseChildEnv(capture, "permission"),
        canUseTool: async (
          toolName: string,
          input: Record<string, unknown>,
          options?: CanUseToolOptions,
        ) => {
          asked.push({ toolName, toolUseID: options?.toolUseID, input });
          return toolName === "Bash"
            ? {
                behavior: "allow",
                updatedInput: { ...input, command: "echo allowed" },
              }
            : { behavior: "deny", message: "denied by qualification" };
        },
      },
    })) {
      // Drain: the run only finishes after both asks are answered.
    }

    expect(asked.map((entry) => entry.toolName)).toEqual(["Bash", "Write"]);
    expect(asked.map((entry) => entry.toolUseID)).toEqual([
      "toolu_sdkq_1",
      "toolu_sdkq_2",
    ]);

    const responses = await readJsonLines<ControlResponseRecord>(
      `${capture}.permissions.jsonl`,
    );
    expect(responses.map((entry) => entry.response.request_id).sort()).toEqual(
      [...FAKE_PERMISSION_REQUEST_IDS].sort(),
    );

    const allowed = responses.find(
      (entry) => entry.response.request_id === "sdkq-can-use-tool-1",
    );
    expect(allowed?.response.subtype).toBe("success");
    expect(allowed?.response.response?.behavior).toBe("allow");
    expect(allowed?.response.response?.updatedInput).toEqual({
      command: "echo allowed",
    });
    expect(allowed?.response.response?.toolUseID).toBe("toolu_sdkq_1");

    const denied = responses.find(
      (entry) => entry.response.request_id === "sdkq-can-use-tool-2",
    );
    expect(denied?.response.response?.behavior).toBe("deny");
    expect(denied?.response.response?.message).toBe("denied by qualification");
    // A simulated protocol answer only: nothing here proves that a real CLI
    // would ask, or that a denied tool would be blocked by a real policy.
    expect(readOptionalText(`${capture}.permissions.timeout`)).toBeNull();
  });

  test("round-trips an mcp_status control request through the simulated reply", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "claude");
    const sdk = await loadClaudeSdk();
    const query = sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToClaudeCodeExecutable: CLAUDE_CLI,
        cwd: sandbox,
        env: baseChildEnv(capture, "hang"),
        mcpServers: MCP_SERVERS,
      },
    });
    expect(typeof query.mcpServerStatus).toBe("function");

    const drained = (async () => {
      for await (const _message of query) {
        // A hanging CLI keeps the session open; the case closes it itself.
      }
    })().then(
      () => null,
      (error: unknown) => error,
    );

    // Waits for the launch snapshot and PID so the control request below hits
    // a connected session rather than a process that has not started yet.
    await waitForRunningChild(capture);
    try {
      const status = (await query.mcpServerStatus?.()) as Array<{
        name?: string;
        status?: string;
      }>;

      // The rows are the fixture's simulated reply. This proves the SDK asked
      // over the control channel and parsed the answer, not that an MCP server
      // would ever report "connected".
      expect(status.map((entry) => entry.name)).toEqual([
        "fake-mcp",
        "fake-mcp-down",
      ]);
      expect(status.map((entry) => entry.status)).toEqual([
        "connected",
        "failed",
      ]);
      expect(readOptionalText(`${capture}.mcp-status.json`)).not.toBeNull();
    } finally {
      query.close?.();
      await stopRecordedChild(capture);
      await drained;
    }
  });

  test("transmits the settingSources default differently per SDK", async () => {
    const sdk = await loadClaudeSdk();
    const buddy = await loadCodeBuddySdk();

    // `@anthropic-ai/claude-agent-sdk`: omitting the option leaves the CLI's
    // own default (no flag); `[]` sends the flag with an empty value.
    for (const [label, settingSources] of [
      ["omitted", undefined],
      ["empty", [] as string[]],
    ] as const) {
      const sandbox = createSandbox();
      const capture = join(sandbox, "claude");
      const options: Record<string, unknown> = {
        pathToClaudeCodeExecutable: CLAUDE_CLI,
        cwd: sandbox,
        env: baseChildEnv(capture, "success"),
      };
      if (settingSources !== undefined) {
        options.settingSources = settingSources;
      }
      for await (const _message of sdk.query({
        prompt: PROMPT_TEXT,
        options,
      })) {
        // Drain.
      }

      const launch = await readLaunchCapture(capture);
      if (label === "omitted") {
        expect(launch.sdkArgv).not.toContain("--setting-sources");
      } else {
        expect(argumentValue(launch.sdkArgv, "--setting-sources")).toBe("");
      }

      // `@tencent-ai/agent-sdk@0.3.308` collapses both cases to `none`, so an
      // adapter cannot rely on Claude's distinction here.
      const buddySandbox = createSandbox();
      const buddyCapture = join(buddySandbox, "codebuddy");
      const buddyOptions: Record<string, unknown> = {
        pathToCodebuddyCode: CODEBUDDY_CLI,
        executable: process.execPath,
        cwd: buddySandbox,
        env: baseChildEnv(buddyCapture, "success"),
      };
      if (settingSources !== undefined) {
        buddyOptions.settingSources = settingSources;
      }
      for await (const _message of buddy.query({
        prompt: PROMPT_TEXT,
        options: buddyOptions,
      })) {
        // Drain.
      }

      const buddyLaunch = await readLaunchCapture(buddyCapture);
      expect(argumentValue(buddyLaunch.sdkArgv, "--setting-sources")).toBe(
        "none",
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

describe("Codex SDK 0.172.0 driven by a fake CLI", () => {
  const codexTest = test.skipIf(codexRuntime === null);

  codexTest(
    "launches the explicit path with config, cwd, env, schema and prompt transmitted",
    async () => {
      const sandbox = createSandbox();
      const capture = join(sandbox, "codex");
      const { sdk, runtimePath } = await loadCodexSdk();

      const events: SdkMessage[] = [];
      const codex = new sdk.Codex({
        codexPathOverride: runtimePath,
        env: {
          ...baseChildEnv(capture, "success"),
          NODE_OPTIONS: `--require ${CODEX_PRELOAD}`,
        },
        config: {
          mcp_servers: {
            "fake-mcp": { command: "node", args: ["fake-mcp-server.js"] },
          },
          sandbox_workspace_write: { network_access: false },
        },
      });
      const thread = codex.startThread({
        workingDirectory: sandbox,
        sandboxMode: "read-only",
        approvalPolicy: "never",
        model: "codex-fake-model",
        skipGitRepoCheck: true,
      });

      const streamed = await thread.runStreamed(PROMPT_TEXT, {
        outputSchema: JSON_SCHEMA,
      });
      for await (const event of streamed.events) {
        events.push(event);
      }

      const launch = await readLaunchCapture(capture);

      expect(launch.backend).toBe("codex");
      // Only the Codex entry proxy needs a specific runtime; the proxy is the
      // project tree's Node.js, never an SDK private patch.
      expect(launch.execPath.length).toBeGreaterThan(0);

      expect(events.map((event) => event.type)).toEqual([
        "thread.started",
        "turn.started",
        "item.completed",
        "turn.completed",
      ]);
      expect(thread.id).toBe(FAKE_THREAD_ID);
      expect(JSON.stringify(events[2])).toContain(FAKE_ANSWER_TEXT);

      // `exec` is the SDK's first token; the proxy consumes it as the entry
      // script path, so the snapshot restores it.
      expect(launch.sdkArgv[0]).toBe("exec");
      expect(launch.sdkArgv[1]).toBe("--experimental-json");
      const configs = argumentValues(launch.sdkArgv, "--config");
      expect(configs).toContain('mcp_servers.fake-mcp.command="node"');
      expect(configs).toContain(
        'mcp_servers.fake-mcp.args=["fake-mcp-server.js"]',
      );
      expect(configs).toContain("sandbox_workspace_write.network_access=false");
      expect(configs).toContain('approval_policy="never"');
      expect(argumentValue(launch.sdkArgv, "--model")).toBe("codex-fake-model");
      expect(argumentValue(launch.sdkArgv, "--sandbox")).toBe("read-only");
      expect(launch.sdkArgv).toContain("--skip-git-repo-check");

      // cwd is a `--cd` argument, not the spawned process's working directory:
      // the CLI starts in the inherited cwd and has to honour the flag itself.
      expect(argumentValue(launch.sdkArgv, "--cd")).toBe(sandbox);
      expect(launch.cwd).not.toBe(sandbox);

      // The schema travels as a file whose contents are the requested schema.
      const schemaArgument = argumentValue(launch.sdkArgv, "--output-schema");
      expect(schemaArgument).not.toBeNull();
      expect(
        JSON.parse(await waitForReadable(`${capture}.output-schema.json`)),
      ).toEqual(JSON_SCHEMA);

      expect(await waitForReadable(`${capture}.prompt.txt`)).toBe(PROMPT_TEXT);

      // `CodexOptions.env` replaces the parent environment and the SDK adds
      // only its own originator marker.
      expect(launch.env[ENV_SENTINEL_KEY]).toBe(ENV_SENTINEL_VALUE);
      expect(launch.envPresent[PARENT_ONLY_KEY]).toBe(false);
      expect(launch.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe(
        "codex_sdk_ts",
      );
    },
  );

  codexTest("resumes a thread by id", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codex");
    const { sdk, runtimePath } = await loadCodexSdk();

    const codex = new sdk.Codex({
      codexPathOverride: runtimePath,
      env: {
        ...baseChildEnv(capture, "success"),
        NODE_OPTIONS: `--require ${CODEX_PRELOAD}`,
      },
    });
    const thread = codex.resumeThread("thread-to-resume", {
      workingDirectory: sandbox,
      skipGitRepoCheck: true,
    });

    const streamed = await thread.runStreamed(PROMPT_TEXT);
    for await (const _event of streamed.events) {
      // Drain.
    }

    const launch = await readLaunchCapture(capture);
    const resumeIndex = launch.sdkArgv.indexOf("resume");
    expect(resumeIndex).toBeGreaterThan(0);
    expect(launch.sdkArgv[resumeIndex + 1]).toBe("thread-to-resume");
    expect(argumentValue(launch.sdkArgv, "--cd")).toBe(sandbox);
  });

  codexTest(
    "surfaces turn.failed on a zero exit and throws on a non-zero exit",
    async () => {
      const failedSandbox = createSandbox();
      const failedCapture = join(failedSandbox, "codex");
      const { sdk, runtimePath } = await loadCodexSdk();
      const envFor = (capture: string, scenario: string) => ({
        ...baseChildEnv(capture, scenario),
        NODE_OPTIONS: `--require ${CODEX_PRELOAD}`,
      });

      // A `turn.failed` event with exit code 0 does not throw: the caller has to
      // detect the terminal event itself, exactly as the architecture requires.
      const failedEvents: SdkMessage[] = [];
      const failedCodex = new sdk.Codex({
        codexPathOverride: runtimePath,
        env: envFor(failedCapture, "fail"),
      });
      const failedStream = await failedCodex
        .startThread({
          workingDirectory: failedSandbox,
          skipGitRepoCheck: true,
        })
        .runStreamed(PROMPT_TEXT);
      for await (const event of failedStream.events) {
        failedEvents.push(event);
      }
      expect(failedEvents.map((event) => event.type)).toEqual([
        "thread.started",
        "turn.started",
        "turn.failed",
      ]);
      expect(JSON.stringify(failedEvents.at(-1))).toContain(
        "fake-cli reported a failed turn",
      );

      // A non-zero exit after the stream does throw, and the SDK's error carries
      // the CLI's stderr.
      const errorSandbox = createSandbox();
      const errorCapture = join(errorSandbox, "codex");
      const errorCodex = new sdk.Codex({
        codexPathOverride: runtimePath,
        env: envFor(errorCapture, "exit-error"),
      });
      const errorStream = await errorCodex
        .startThread({ workingDirectory: errorSandbox, skipGitRepoCheck: true })
        .runStreamed(PROMPT_TEXT);
      const run = (async () => {
        for await (const _event of errorStream.events) {
          // Drain until the exit is reported.
        }
      })();

      await expect(run).rejects.toThrow(/exited with code 3/);
      await expect(run).rejects.toThrow(FAKE_STDERR_MARKER);
    },
  );

  codexTest(
    "cancels through the turn AbortSignal and the child PID really exits",
    async () => {
      const sandbox = createSandbox();
      const capture = join(sandbox, "codex");
      const { sdk, runtimePath } = await loadCodexSdk();
      const controller = new AbortController();

      const codex = new sdk.Codex({
        codexPathOverride: runtimePath,
        env: {
          ...baseChildEnv(capture, "hang"),
          NODE_OPTIONS: `--require ${CODEX_PRELOAD}`,
        },
      });
      const thread = codex.startThread({
        workingDirectory: sandbox,
        skipGitRepoCheck: true,
      });
      const streamed = await thread.runStreamed(PROMPT_TEXT, {
        signal: controller.signal,
      });

      const run = (async () => {
        for await (const _event of streamed.events) {
          // A hanging CLI never completes a turn.
        }
      })();
      const settled = run.then(
        () => ({ threw: false as const }),
        (error: unknown) => ({ threw: true as const, error }),
      );

      const pid = await waitForRunningChild(capture);
      try {
        controller.abort();

        const outcome = await settled;
        expect(outcome.threw).toBe(true);
        await waitForPidToExit(pid);
        expect(safetyExitMarker(capture)).toBeNull();
      } finally {
        controller.abort();
        await stopRecordedChild(capture);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// CodeBuddy
// ---------------------------------------------------------------------------

describe("CodeBuddy SDK 0.3.308 driven by a fake CLI", () => {
  test("launches the explicit path with a real cwd, merged env, resume and MCP argv", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codebuddy");
    const sdk = await loadCodeBuddySdk();

    const messages: SdkMessage[] = [];
    for await (const message of sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToCodebuddyCode: CODEBUDDY_CLI,
        executable: process.execPath,
        cwd: sandbox,
        env: baseChildEnv(capture, "success"),
        resume: "qualification-session",
        maxTurns: 3,
        permissionMode: "acceptEdits",
        mcpServers: MCP_SERVERS,
        strictMcpConfig: true,
        settingSources: ["project"],
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: "appended instructions",
        },
      },
    })) {
      messages.push(message);
    }

    const launch = await readLaunchCapture(capture);

    expect(messages.map((message) => message.type)).toEqual([
      "system",
      "assistant",
      "result",
    ]);
    expect(messages[2]?.subtype).toBe("success");
    expect(messages[2]?.is_error).toBe(false);
    // The result's structured value is passed through untouched.
    expect(messages[2]?.structured_output).toEqual(FAKE_STRUCTURED_OUTPUT);

    expect(argumentValue(launch.sdkArgv, "--input-format")).toBe("stream-json");
    expect(argumentValue(launch.sdkArgv, "--output-format")).toBe(
      "stream-json",
    );
    expect(launch.sdkArgv).toContain("--verbose");
    expect(argumentValue(launch.sdkArgv, "--max-turns")).toBe("3");
    expect(argumentValue(launch.sdkArgv, "--permission-mode")).toBe(
      "acceptEdits",
    );
    expect(argumentValue(launch.sdkArgv, "--resume")).toBe(
      "qualification-session",
    );
    expect(argumentValue(launch.sdkArgv, "--setting-sources")).toBe("project");
    expect(argumentValue(launch.sdkArgv, "--append-system-prompt")).toBe(
      "appended instructions",
    );
    expect(
      JSON.parse(argumentValue(launch.sdkArgv, "--mcp-config") ?? "null"),
    ).toEqual({
      mcpServers: MCP_SERVERS,
    });
    expect(launch.sdkArgv).toContain("--strict-mcp-config");

    // Unlike Codex, this transport spawns the child in the requested cwd.
    expect(launch.cwd).toBe(sandbox);

    // `options.env` is merged onto `process.env`, so a parent-only key is
    // still visible in the child. This is not the Codex/Claude semantics.
    expect(launch.env[ENV_SENTINEL_KEY]).toBe(ENV_SENTINEL_VALUE);
    expect(launch.envPresent[PARENT_ONLY_KEY]).toBe(true);
    expect(launch.env.CODEBUDDY_CODE_ENTRYPOINT).toBe("sdk-ts");
    expect(launch.env.CODEBUDDY_CREDENTIALS_IN_MEMORY).toBe("0");
    expect(launch.env.DISABLE_AUTOUPDATER).toBe("1");
    // The one-shot query path must keep background tasks disabled.
    expect(launch.env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");

    const initialize = await readJsonFile<{
      request?: {
        subtype?: string;
        appendSystemPrompt?: unknown;
        hasPrompt?: unknown;
      };
    }>(`${capture}.initialize.json`);
    expect(initialize.request?.subtype).toBe("initialize");
    expect(initialize.request?.appendSystemPrompt).toBe(
      "appended instructions",
    );
    expect(initialize.request?.hasPrompt).toBe(true);

    const stdin = await readJsonLines<SdkMessage>(`${capture}.stdin.jsonl`);
    expect(stdinPromptText(stdin)).toContain(PROMPT_TEXT);
  });

  test("does not transmit outputFormat, so a requested schema never reaches the CLI", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codebuddy");
    const sdk = await loadCodeBuddySdk();

    for await (const _message of sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToCodebuddyCode: CODEBUDDY_CLI,
        executable: process.execPath,
        cwd: sandbox,
        env: baseChildEnv(capture, "success"),
        // The option is declared in the SDK's types, but 0.3.308 never turns it
        // into a CLI argument. This case pins that gap: it must fail loudly if
        // a later pin starts transmitting the schema, so the adapter cannot
        // assume either behaviour silently.
        outputFormat: { type: "json_schema", schema: JSON_SCHEMA },
      },
    })) {
      // Drain.
    }

    const launch = await readLaunchCapture(capture);
    expect(
      launch.sdkArgv.some((argument) => /json[-_]schema/i.test(argument)),
    ).toBe(false);

    const initialize = readOptionalText(`${capture}.initialize.json`);
    expect(initialize === null || !/jsonSchema/i.test(initialize)).toBe(true);
  });

  test("throws an ExecutionError for a failed result", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codebuddy");
    const sdk = await loadCodeBuddySdk();

    const run = (async () => {
      for await (const _message of sdk.query({
        prompt: PROMPT_TEXT,
        options: {
          pathToCodebuddyCode: CODEBUDDY_CLI,
          executable: process.execPath,
          cwd: sandbox,
          env: baseChildEnv(capture, "fail"),
        },
      })) {
        // The transport throws before yielding the failed result.
      }
    })();

    await expect(run).rejects.toThrow(/fake-cli reported max turns/);
  });

  test("ends silently when the CLI exits non-zero without a result", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codebuddy");
    const sdk = await loadCodeBuddySdk();

    const types: Array<string | undefined> = [];
    for await (const message of sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToCodebuddyCode: CODEBUDDY_CLI,
        executable: process.execPath,
        cwd: sandbox,
        env: baseChildEnv(capture, "exit-error"),
      },
    })) {
      types.push(message.type);
    }

    // Documented gap: no result and no error, so a caller that only reacts to
    // a yielded `result` would treat this run as a clean empty stream.
    expect(types).toEqual(["system"]);
    expect(readOptionalText(`${capture}.stderr.txt`)).toContain(
      FAKE_STDERR_MARKER,
    );
  });

  test("cancels through the AbortController and the child PID really exits", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codebuddy");
    const sdk = await loadCodeBuddySdk();
    const controller = new AbortController();

    const types: Array<string | undefined> = [];
    const run = (async () => {
      for await (const message of sdk.query({
        prompt: PROMPT_TEXT,
        options: {
          pathToCodebuddyCode: CODEBUDDY_CLI,
          executable: process.execPath,
          cwd: sandbox,
          // The iterator only notices an abort while the stream is delivering
          // messages, so the chatty scenario keeps a silent child from hiding
          // that limitation. The silent case below pins the limitation itself.
          env: baseChildEnv(capture, "chatty"),
          abortController: controller,
        },
      })) {
        types.push(message.type);
      }
    })();

    const pid = await waitForRunningChild(capture);
    try {
      controller.abort();
      await run;

      // Cancellation ends the stream without a result, then the transport
      // closes the child; there is no synthetic error message.
      expect(types).not.toContain("result");
      await waitForPidToExit(pid);
      expect(safetyExitMarker(capture)).toBeNull();
    } finally {
      controller.abort();
      await stopRecordedChild(capture);
    }
  });

  test("cannot bound a silent child: abort and interrupt leave the PID alive", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codebuddy");
    const sdk = await loadCodeBuddySdk();
    const controller = new AbortController();

    const query = sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToCodebuddyCode: CODEBUDDY_CLI,
        executable: process.execPath,
        cwd: sandbox,
        env: baseChildEnv(capture, "hang"),
        abortController: controller,
        // Bounds the interrupt round-trip; the fixture does answer it.
        requestTimeoutMs: 2_000,
      },
    });

    const settled = (async () => {
      for await (const _message of query) {
        // A silent CLI never delivers a message.
      }
    })().then(
      () => ({ settled: true as const }),
      (error: unknown) => ({ settled: true as const, error }),
    );

    const pid = await waitForRunningChild(capture);
    try {
      // 1. The abort flag is only read after a message arrives, so a silent
      //    stream never observes it.
      controller.abort();
      const afterAbort = await Promise.race([
        settled,
        Bun.sleep(1_500).then(() => null),
      ]);
      expect(afterAbort).toBeNull();
      expect(isProcessAlive(pid)).toBe(true);

      // 2. `interrupt()` sends a control request the CLI acknowledges. The
      //    acknowledgement ends a turn, not the process.
      expect(typeof query.interrupt).toBe("function");
      await query.interrupt?.();
      expect(readOptionalText(`${capture}.interrupt.json`)).not.toBeNull();
      expect(isProcessAlive(pid)).toBe(true);

      // 3. `Query.return()` only delegates to `interrupt()` in this pin.
      await query.return?.();
      expect(isProcessAlive(pid)).toBe(true);

      // No public member closes the transport: `Query` has no `close()`, and
      // the private `cleanup()` only runs once the iterator settles. A host
      // that needs a bound has to own the child's lifetime itself, which is
      // what this cleanup does.
      expect(query.close).toBeUndefined();
      expect(await stopRecordedChild(capture)).toBe(true);
      // The bound came from the host, not from the fixture's 30s self-stop.
      expect(safetyExitMarker(capture)).toBeNull();
    } finally {
      controller.abort();
      await stopRecordedChild(capture);
    }
  });

  test("passes a json schema to the CLI through extraArgs, not outputFormat", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codebuddy");
    const sdk = await loadCodeBuddySdk();

    // Static API check behind this case: `Options.extraArgs` is declared in
    // `lib/types.d.ts` and `lib/transport/process-transport.js` renders each
    // entry as `--<key> <value>`, while `Options.outputFormat` is never read
    // by the transport. So the schema can only travel as a raw CLI flag.
    for await (const _message of sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToCodebuddyCode: CODEBUDDY_CLI,
        executable: process.execPath,
        cwd: sandbox,
        env: baseChildEnv(capture, "success"),
        extraArgs: { "json-schema": JSON.stringify(JSON_SCHEMA) },
      },
    })) {
      // Drain.
    }

    const launch = await readLaunchCapture(capture);
    const transmitted = argumentValue(launch.sdkArgv, "--json-schema");
    expect(transmitted).not.toBeNull();
    expect(JSON.parse(transmitted ?? "null")).toEqual(JSON_SCHEMA);
    // Passing the flag proves the CLI received it; whether a real CodeBuddy
    // CLI honours `--json-schema` stays unverified against a real CLI.

    // Static check of the pinned package, so the claim above cannot outlive a
    // pin where the SDK starts rendering `outputFormat` on its own.
    const packageRoot = dirname(
      dirname(resolveSdkModule("codebuddy").modulePath),
    );
    const declared = readFileSync(
      join(packageRoot, "lib", "types.d.ts"),
      "utf8",
    );
    expect(declared).toContain("extraArgs?: Record<string, string | null>");
    expect(declared).toContain("outputFormat?: OutputFormat");

    const transport = readFileSync(
      join(packageRoot, "lib", "transport", "process-transport.js"),
      "utf8",
    );
    expect(transport).toContain("opts.extraArgs");
    expect(transport).not.toContain("outputFormat");
  });

  test("lets env override the background-tasks default", async () => {
    const sandbox = createSandbox();
    const capture = join(sandbox, "codebuddy");
    const sdk = await loadCodeBuddySdk();

    // `query()` injects `CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS=1` unless the
    // caller already set the key, in which case the caller wins verbatim. An
    // adapter must not read the child's value as proof of its own default.
    for await (const _message of sdk.query({
      prompt: PROMPT_TEXT,
      options: {
        pathToCodebuddyCode: CODEBUDDY_CLI,
        executable: process.execPath,
        cwd: sandbox,
        env: {
          ...baseChildEnv(capture, "success"),
          CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: "0",
        },
      },
    })) {
      // Drain.
    }

    const launch = await readLaunchCapture(capture);
    expect(launch.env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS).toBe("0");
  });
});
