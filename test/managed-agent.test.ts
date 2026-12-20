import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
  RESULT_SOCKET_TARGET,
} from "../base-action/src/runtime/result-ipc-contract";

import {
  MANAGED_AGENT_PINS,
  attachManagedAgentDiagnostics,
  readManagedAgentDiagnostics,
  workspaceContextPathForMountTargets,
  workspaceToolsMcpArguments,
  runManagedAgent,
} from "../src/managed-agent";
import {
  RESULT_MCP_SERVER_ID,
  RESULT_TOOL_NAMES,
} from "../src/mcp/result-broker";

const PROJECT_ROOT = resolve(import.meta.dir, "..");
const MANAGED_MODULE = resolve(PROJECT_ROOT, "src/managed-agent.ts");
const GATEWAY_MODULE = resolve(PROJECT_ROOT, "src/codex/responses-gateway.ts");
const ISOLATED_CLI_MODULE = resolve(
  PROJECT_ROOT,
  "base-action/src/runtime/isolated-cli.ts",
);

function workerSource(fixture: {
  readonly root: string;
  readonly workspace: string;
  readonly tempRoot: string;
  readonly runtime: string;
  readonly resultFile: string;
  readonly managedModule: string;
  readonly isolatedCliModule: string;
  readonly diagnosticAgentName?: string;
  readonly diagnosticStageId?: string;
  readonly diagnosticsRoot?: string;
  readonly scenario:
    | "codex"
    | "codex request failure"
    | "codex pre-aborted"
    | "codebuddy"
    | "missing key"
    | "timeout"
    | "gateway"
    | "gateway missing key"
    | "pre-model stale"
    | "codex flow"
    | "codex writable flow"
    | "codex warm reuse flow"
    | "codex root rg flow"
    | "codex workspace staging flow"
    | "codebuddy flow";
}): string {
  return `
import { expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { startResponsesGateway } from ${JSON.stringify(GATEWAY_MODULE)};

const fixture = ${JSON.stringify(fixture)};
const isolatedCalls = [];
const useGateway = fixture.scenario.startsWith("gateway");
const ownedRequest = fixture.scenario === "codex" || fixture.scenario === "codex request failure";
const failedRequest = fixture.scenario === "codex request failure";
const loopbackFetch = fetch.bind(globalThis);
const upstreamCalls = [];
if (ownedRequest) {
  spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    upstreamCalls.push({
      url: String(url),
      method: init.method,
      auth: new Headers(init.headers).get("authorization"),
      body: await new Response(init.body).text(),
    });
    return new Response("fixture upstream body", { status: failedRequest ? 401 : 200 });
  });
}
const isolatedFlow = fixture.scenario.endsWith(" flow");
const writableFlow = fixture.scenario === "codex writable flow";
const rootOnlyRipgrep = fixture.scenario === "codex root rg flow";
const backend = fixture.scenario.startsWith("codebuddy")
    ? "codebuddy"
    : "codex";
const version = backend === "codebuddy"
  ? "2.188.1"
    : "0.173.0";
const credential = backend === "codebuddy"
  ? "CODEBUDDY_API_KEY"
    : undefined;
const profile =
  backend === "codex" && (!isolatedFlow || writableFlow) ? "workspace-write" : "read-only";
let terminated = false;
let gatewayBaseUrl;
let clockMs = 0;
const timers = new Map();
function advance(to) {
  clockMs = to;
  for (const [callback, at] of timers) {
    if (at > to) continue;
    timers.delete(callback);
    callback();
  }
}
let upstreamAttempts = 0;
const sharedGateway = writableFlow ? startResponsesGateway({
  signal: new AbortController().signal,
  policy: { maxAttempts: 1 },
  clock: {
    now: () => clockMs,
    wallNow: () => clockMs,
    schedule: (delay, callback) => {
      timers.set(callback, clockMs + delay);
      return () => timers.delete(callback);
    },
  },
  fetchUpstream: async () => ++upstreamAttempts === 1
    ? new Response("upstream error private text", { status: 429, headers: { "retry-after": "5" } })
    : new Response("ok"),
}) : undefined;
const gatewayConnections = [];
function sendToGateway({ baseUrl, token }) {
  return loopbackFetch(baseUrl + "/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ model: "gpt-6.2-sol" }),
  });
}
async function waitForQueued(count) {
  const deadline = Date.now() + 2000;
  while (sharedGateway.summary().queued < count) {
    if (Date.now() >= deadline) throw new Error("Expected a managed gateway waiter");
    await Bun.sleep(1);
  }
}


function executable(path, contents) {
  writeFileSync(path, contents, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function makeFakeProcess(output) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exited = new Promise((resolveExit) => {
    stdout.once("finish", () => resolveExit({ code: 0, signal: null }));
  });
  if (output !== undefined) {
    void Promise.resolve(output).then((text) => stdout.end(text), (error) => {
      stderr.write(String(error));
      stdout.end();
    });
  }
  return { process: { stdin, stdout, stderr, once: () => undefined }, exited, terminate: async () => {
    terminated = true;
    stdout.end();
  } };
}

mock.module(fixture.isolatedCliModule, () => ({
  probeIsolatedCli: async () => {},
  spawnIsolatedCli: (options) => {
    isolatedCalls.push({
      args: [...options.args],
      env: { ...options.env },
      mounts: options.mounts,
      readOnly: options.readOnly,
      command: options.command,
    });
    if (options.args.includes("--version")) {
      return makeFakeProcess("cli " + version + "\\n");
    }
    if (options.command.endsWith("bun")) {
      const responses = [
        { jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "workspace" } } },
        {
          jsonrpc: "2.0",
          id: 2,
          result: { tools: [{ name: "Read" }, { name: "Glob" }, { name: "Grep" }] },
        },
        { jsonrpc: "2.0", id: 3, result: { isError: false } },
        { jsonrpc: "2.0", id: 4, result: { isError: false } },
      ];
      return makeFakeProcess(responses.map((response) => JSON.stringify(response)).join("\\n") + "\\n");
    }
    if (useGateway) {
      const option = (key) => JSON.parse(options.args.find((arg) => arg.startsWith(key + "=")).slice(key.length + 1));
      gatewayBaseUrl = option("model_providers.ci_gateway.base_url");
      const gatewayUrl = new URL(gatewayBaseUrl);
      expect(gatewayUrl.protocol).toBe("http:");
      expect(gatewayUrl.hostname).toBe("127.0.0.1");
      expect(gatewayUrl.port).not.toBe("");
      expect(gatewayUrl.pathname).toMatch(new RegExp("^/nodes/[0-9a-f]{32}/v1$"));
      expect(option("model_providers.ci_gateway.env_key")).toBe("CODEX_GATEWAY_TOKEN");
      expect(option("agents.default_subagent_model")).toBe("deepseek-v4.1-flash");
      expect(option("agents.default_subagent_reasoning_effort")).toBe("high");
      expect(option("features.multi_agent_v2")).toBe(false);
      expect(options.args).toContain("--ignore-user-config");
      const catalog = option("model_catalog_json");
      expect(catalog).toBe(join(options.runtimeDir, "codex-model-catalog.json"));
      const { models } = JSON.parse(readFileSync(catalog, "utf8"));
      expect(models.map(({ slug }) => slug)).toEqual([
        "gpt-6.2-sol",
        "deepseek-v4.1-flash",
      ]);
      for (const model of models) {
        expect(model).toMatchObject({
          tool_mode: "direct",
          multi_agent_version: "v1",
          supported_reasoning_levels: expect.any(Array),
          shell_type: "unified_exec",
          visibility: "list",
          supported_in_api: true,
          priority: 0,
          support_verbosity: false,
          truncation_policy: { mode: "tokens", limit: 10000 },
          experimental_supported_tools: [],
          base_instructions: expect.any(String),
        });
      }
    }
    if (fixture.scenario === "timeout") return makeFakeProcess();
    if (backend === "codebuddy") {
      return makeFakeProcess([
        { type: "system", subtype: "init", session_id: "session-1" },
        { type: "result", subtype: "success", is_error: false, session_id: "session-1",
          result: "managed answer", num_turns: 1, total_cost_usd: 0,
          usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1 } },
      ].map((event) => JSON.stringify(event)).join("\\n"));
    }
    const success = [
        JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "managed answer" },
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: {
            input_tokens: 2,
            output_tokens: 3,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
          },
        }),
      ].join("\\n") + "\\n";
    if (!sharedGateway && !ownedRequest) return makeFakeProcess(success);
    const baseUrlOption = "model_providers.ci_gateway.base_url=";
    const connection = {
      baseUrl: JSON.parse(options.args.find((arg) => arg.startsWith(baseUrlOption)).slice(baseUrlOption.length)),
      token: options.env.CODEX_GATEWAY_TOKEN,
    };
    gatewayConnections.push(connection);
    return makeFakeProcess(sendToGateway(connection).then(async (response) => {
      const body = await response.text();
      if (response.ok) {
        if (ownedRequest) expect(body).toBe("fixture upstream body");
        return success;
      }
      expect(response.status).toBe(failedRequest ? 401 : 429);
      expect(body).not.toContain("fixture upstream body");
      return [
        { type: "thread.started", thread_id: "thread-1" },
        { type: "error", message: "native private text" },
        { type: "turn.failed" },
      ].map((event) => JSON.stringify(event)).join("\\n") + "\\n";
    }));
  },
}));

mock.module("node:child_process", () => ({
  spawn: (_command, args) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {
      child.exitCode = 1;
      child.emit("exit", 1, null); child.emit("close", 1, null);
      return true;
    };

    queueMicrotask(() => {
      const prefixIndex = args.indexOf("--prefix");
      const runtimeDir = args[prefixIndex + 1];
      const spec = args.at(-1);
      if (prefixIndex < 0 || runtimeDir === undefined || spec === undefined) {
        child.exitCode = 1;
        child.emit("exit", 1, null); child.emit("close", 1, null);
        return;
      }

      if (spec.startsWith("@openai/codex@")) {
        const packageRoot = join(runtimeDir, "node_modules", "@openai", "codex");
        const platformRoot = join(
          packageRoot,
          "vendor",
          "x86_64-unknown-linux-musl",
        );
        const binary = join(platformRoot, "bin", "codex");
        mkdirSync(join(binary, ".."), { recursive: true });
        writeFileSync(
          join(packageRoot, "package.json"),
          JSON.stringify({
            name: "@openai/codex",
            version: "0.173.0-linux-x64",
          }),
        );
        writeFileSync(
          join(platformRoot, "codex-package.json"),
          JSON.stringify({
            layoutVersion: 1,
            version: "0.173.0",
            target: "x86_64-unknown-linux-musl",
            pathDir: "codex-path",
          }),
        );
        executable(binary, "fake-native-codex");
        const ripgrep = rootOnlyRipgrep
          ? join(packageRoot, "codex-path", "rg")
          : join(platformRoot, "codex-path", "rg");
        mkdirSync(join(ripgrep, ".."), { recursive: true });
        executable(ripgrep, "fake-ripgrep");
        if (fixture.scenario === "codex workspace staging flow") {
          writeFileSync(
            join(runtimeDir, "workspace-tools-bunfig.toml"),
            "host-owned conflict",
          );
        }
      } else if (spec === "@tencent-ai/codebuddy-code@2.188.1") {
        const packageRoot = join(runtimeDir, "node_modules", "@tencent-ai", "codebuddy-code");
        const binary = join(packageRoot, "bin", "codebuddy");
        mkdirSync(join(binary, ".."), { recursive: true });
        writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
          name: "@tencent-ai/codebuddy-code", version, bin: { codebuddy: "bin/codebuddy" },
        }));
        executable(binary, "#!/usr/bin/env node\\n");
      } else {
        child.exitCode = 1;
        child.emit("exit", 1, null); child.emit("close", 1, null);
        return;
      }

      child.exitCode = 0;
      child.emit("exit", 0, null); child.emit("close", 0, null);
    });
    return child;
  },
}));

Object.defineProperty(process, "platform", {
  configurable: true,
  value: "linux",
});
delete process.env.CODEX_API_KEY;
delete process.env.CODEBUDDY_API_KEY;
delete process.env.CODEX_MAIN_API_KEY;
delete process.env.CODEX_SUBAGENT_API_KEY;
if (fixture.scenario === "missing key" || fixture.scenario === "gateway missing key") {
  process.env.CLAUDE_MAIN_API_KEY = "removed-credential-fixture";
  process.env.CLAUDE_SUBAGENT_API_KEY = "removed-credential-fixture";
}
if (backend === "codebuddy" && fixture.scenario !== "missing key") {
  process.env[credential] = "fixture-api-key";
}
if (backend === "codex" && fixture.scenario !== "missing key" && fixture.scenario !== "gateway missing key") {
  process.env.CODEX_MAIN_API_KEY = "fixture-main-upstream-key";
}
if (useGateway && fixture.scenario !== "gateway missing key") {
  process.env.CODEX_MAIN_API_KEY = "fixture-main-upstream-key";
  process.env.CODEX_SUBAGENT_API_KEY = "fixture-subagent-upstream-key";
}

spyOn(Bun, "which").mockImplementation((name) => {
  if (name === "npm") return join(fixture.runtime, "npm");
  if (name === "node") return join(fixture.runtime, "node");
  if (name === "bun") return join(fixture.runtime, "bun");
  return null;
});

test("managed worker fixture", async () => {
  mkdirSync(fixture.runtime);
  mkdirSync(join(fixture.root, "ipc"));
  mkdirSync(join(fixture.root, "context"));
  if (writableFlow) mkdirSync(join(fixture.workspace, ".git"));
  executable(join(fixture.runtime, "npm"), "#!/bin/sh\\nexit 0\\n");
  executable(join(fixture.runtime, "node"), "fake-node");
  executable(join(fixture.runtime, "bun"), "fake-bun");

  const { runManagedAgent } = await import(fixture.managedModule);
  const baseFlow = isolatedFlow
    ? {
        taskRoot: fixture.root,
        mounts: [
          {
            scope: writableFlow ? "worktree" : "head",
            source: fixture.workspace,
            target: "/agent/workspace",
            readOnly: !writableFlow,
          },
          ...(fixture.scenario === "codex warm reuse flow"
            ? [
                {
                  scope: "context",
                  source: join(fixture.root, "context"),
                  target: "/agent/context",
                  readOnly: true,
                },
              ]
            : []),
          {
            scope: ${JSON.stringify(RESULT_IPC_SCOPE)},
            source: join(fixture.root, "ipc"),
            target: ${JSON.stringify(RESULT_IPC_MOUNT_TARGET)},
            readOnly: true,
          },
        ],
        workingDirectory: "/agent/workspace",
        runtimeRoot: join(fixture.root, "runtime", "managed-cli"),
        nativeTools: ["mcp__workspace__Read", "mcp__workspace__Glob", "mcp__workspace__Grep"],
        enableSubagents: backend === "codex",
        enableSkills: false,
        shellEnabled: writableFlow,
        applyPatchEnabled: false,
        workspaceTools:
          backend === "codex"
            ? ["mcp__workspace__Read", "mcp__workspace__Glob", "mcp__workspace__Grep"]
            : [],
        homeFiles: [],
        resultMcp: {
          serverId: ${JSON.stringify(RESULT_MCP_SERVER_ID)},
          socketPath: ${JSON.stringify(RESULT_SOCKET_TARGET)},
        },
      }
    : undefined;
  const invocation = new AbortController();
  if (fixture.scenario === "codex pre-aborted") invocation.abort();
  const runManaged = (reuseRuntime, retainRuntime, resume, attemptIndex = 1) =>
    runManagedAgent({
      backend,
      responsesGateway: sharedGateway,
      attemptIndex,
      inputs: {
        INPUT_AGENT_BACKEND: backend,
        INPUT_AGENT_CONFIG: "",
        INPUT_AGENT_ARGS: "[]",
        INPUT_CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
        INPUT_INSTALL_POLICY: "managed",
        ...(backend === "codex"
          ? {
              INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
              INPUT_CODEX_SUBAGENT_MODEL: useGateway
                ? "opencode/deepseek-v4.1-flash"
                : "allin-ai/gpt-6.2-sol",
            }
            : backend === "codebuddy"
              ? { INPUT_MODEL: "codebuddy-model" }
              : {}),
        INPUT_TIMEOUT_SECONDS: fixture.scenario === "timeout" ? "1" : "30",
      },
      cwd: fixture.workspace,
      ...(fixture.diagnosticAgentName === undefined
        ? {}
        : { agentName: fixture.diagnosticAgentName }),
      ...(fixture.diagnosticStageId === undefined
        ? {}
        : { stageId: fixture.diagnosticStageId }),
      ...(fixture.diagnosticsRoot === undefined
        ? {}
        : { diagnosticsRoot: fixture.diagnosticsRoot }),
      tempRoot: fixture.tempRoot,
      prompt: "perform the task",
      signal: invocation.signal,
      profile,
      ...(baseFlow === undefined
        ? {}
        : { flow: { ...baseFlow, reuseRuntime, retainRuntime, resume } }),
      ...(fixture.scenario === "pre-model stale"
        ? {
            beforeModelRequest: async () => {
              throw new Error("stale fixture");
            },
          }
        : {}),
    });
  const outcome = await runManaged(
    false,
    fixture.scenario === "codex warm reuse flow" || writableFlow,
  );
  if (fixture.scenario === "codex pre-aborted") {
    expect(outcome).toMatchObject({ status: "cancelled", error: {code: "CANCELLED"}, artifacts: {} });
    expect(JSON.parse(readFileSync(outcome.diagnostics.agentFile, "utf8"))).toMatchObject({
      status: "cancelled", runId: outcome.runId,
    });
    expect(readFileSync(outcome.diagnostics.summaryFile, "utf8")).toContain("- Error code: CANCELLED");
    expect(isolatedCalls).toHaveLength(0);
    return;
  }
  if (ownedRequest) {
    expect(gatewayConnections).toHaveLength(1);
    const connection = gatewayConnections[0];
    const url = new URL(connection.baseUrl);
    expect(url.origin).toMatch(new RegExp("^http://127[.]0[.]0[.]1:[0-9]+$"));
    expect(url.pathname).toMatch(new RegExp("^/nodes/[0-9a-f]{32}/v1$"));
    expect(connection.token).not.toBe("fixture-main-upstream-key");
    expect(upstreamCalls).toEqual([{
      url: "https://allincode.top/v1/responses",
      method: "POST",
      auth: "Bearer fixture-main-upstream-key",
      body: JSON.stringify({model: "gpt-6.2-sol"}),
    }]);
    const evidence = readFileSync(join(outcome.diagnostics.directory, "gateway.jsonl"), "utf8");
    expect(JSON.parse(evidence)).toMatchObject({ model: "gpt-6.2-sol", status: failedRequest ? 401 : 200 });
    await expect(sendToGateway(connection)).rejects.toThrow();
    if (failedRequest) {
      expect(outcome.error?.code).toBe("BACKEND_ERROR");
      return;
    }
  }
  if (writableFlow) {
    expect(outcome.error?.code).toBe("BACKEND_ERROR");
    expect((await sendToGateway(gatewayConnections[0])).status).toBe(404);
    const resumePending = runManaged(true, true, { backend: "codex", id: "thread-1" });
    await waitForQueued(1);
    advance(4999);
    expect(upstreamAttempts).toBe(1);
    advance(5000);
    const resumed = await resumePending;
    expect(resumed.status).toBe("success");
    expect((await sendToGateway(gatewayConnections[1])).status).toBe(404);
    const retryPending = runManaged(true, false, undefined, 2);
    await waitForQueued(2);
    expect(upstreamAttempts).toBe(2);
    advance(5250);
    const retried = await retryPending;
    expect(retried.status).toBe("success");
    const retryDiagnostic = readFileSync(join(retried.diagnostics.directory, "gateway.jsonl"), "utf8");
    expect(JSON.parse(retryDiagnostic)).toMatchObject({ attemptIndex: 2, turnKind: "initial", queueWaitMs: 250 });
    expect(new Set(gatewayConnections.map(({ token }) => token)).size).toBe(1);
    expect(new Set(gatewayConnections.map(({ baseUrl }) => new URL(baseUrl).origin)).size).toBe(1);
    expect(new Set(gatewayConnections.map(({ baseUrl }) => baseUrl)).size).toBe(3);
    expect((await sendToGateway(gatewayConnections[2])).status).toBe(404);
    await sharedGateway.stop();
    await expect(sendToGateway(gatewayConnections[2])).rejects.toThrow();
    const turns = isolatedCalls.filter((call) => call.args.includes("exec"));
    expect(turns).toHaveLength(3);
    for (const turn of turns) {
      expect(turn.mounts).toContainEqual({
        scope: "worktree",
        source: fixture.workspace,
        target: "/agent/workspace",
        readOnly: false,
      });
      expect(turn.args.slice(2, 5)).toEqual(["--add-dir", "/agent/workspace/.git", "exec"]);
      expect(turn.args).toContain("features.shell_tool=true");
      expect(turn.args).toContain("features.unified_exec=true");
      expect(turn.args.some((value, index) =>
        value === "-c" && turn.args[index + 1] === "sandbox_workspace_write.network_access=false"
      )).toBe(true);
      expect(turn.args).not.toContain("danger-full-access");
      expect(turn.env).toEqual({ CODEX_GATEWAY_TOKEN: expect.stringMatching(/^[a-f0-9]{64}$/) });
    }
    const [initial, resume] = turns.map(({ args }) => args);
    expect(initial[initial.indexOf("--sandbox") + 1]).toBe("workspace-write");
    expect(resume.slice(4, 7)).toEqual(["exec", "resume", "thread-1"]);
    expect(resume.some((value, index) =>
      value === "-c" && resume[index + 1] === 'sandbox_mode="workspace-write"'
    )).toBe(true);
    expect(resume).not.toContain("--sandbox");
    return;
  }
  if (fixture.scenario === "codex warm reuse flow") {
    const stagedScriptRelative = [
      ...new Bun.Glob("**/result-stdio-main.ts").scanSync({ cwd: fixture.root }),
    ][0];
    if (stagedScriptRelative === undefined) {
      throw new Error("result MCP script was not staged");
    }
    const stagedScript = join(fixture.root, stagedScriptRelative);
    const sentinel = "// warm reuse sentinel\\n";
    writeFileSync(stagedScript, sentinel);
    const warmOutcome = await runManaged(true, true);
    expect(warmOutcome.status).toBe("success");
    expect(readFileSync(stagedScript, "utf8")).toBe(sentinel);
    writeFileSync(fixture.resultFile, JSON.stringify({ outcome: warmOutcome, isolatedCalls }));
    return;
  }

  if (fixture.scenario === "codex root rg flow") {
    expect(outcome.status).toBe("failure");
    expect(outcome.error?.code).toBe("INSTALL_ERROR");
    const hostLog = outcome.diagnostics?.summaryFile
      ? readFileSync(join(dirname(outcome.diagnostics.summaryFile), "host.log"), "utf8")
      : "";
    expect(hostLog).toContain("failure phase=bundle-validation");
    expect(hostLog).toContain(
      "Pinned Codex package is missing its bundled ripgrep executable",
    );
    writeFileSync(fixture.resultFile, JSON.stringify({ outcome, isolatedCalls }));
    return;
  }

  if (fixture.scenario === "codex workspace staging flow") {
    expect(outcome.status).toBe("success");
    writeFileSync(fixture.resultFile, JSON.stringify({ outcome, isolatedCalls }));
    return;
  }

  if (fixture.scenario === "missing key" || fixture.scenario === "gateway missing key") {
    expect(outcome.error?.code).toBe("AUTH_ERROR");
    expect(isolatedCalls.map((call) => call.args)).toEqual([["--version"]]);
    return;
  }
  if (fixture.scenario === "timeout") {
    expect(outcome.status).toBe("timed_out");
    expect(terminated).toBe(true);
    return;
  }
  if (fixture.scenario === "pre-model stale") {
    expect(outcome.status).toBe("failure");
    expect(outcome.error?.code).toBe("BACKEND_ERROR");
    expect(isolatedCalls.map((call) => call.args)).toEqual([["--version"]]);
    return;
  }
  const hostLog = outcome.diagnostics?.summaryFile
    ? readFileSync(join(dirname(outcome.diagnostics.summaryFile), "host.log"), "utf8")
    : "";
  expect(
    outcome.status,
    JSON.stringify({
      error: outcome.error,
      diagnostics: outcome.diagnostics,
      hostLog,
      calls: isolatedCalls.map((call) => ({ command: call.command, args: call.args })),
    }),
  ).toBe("success");
  expect(outcome.backend).toBe(backend);
  expect(outcome.backendVersion).toBe(version);
  expect(outcome.finalText).toBe("managed answer");
  expect(isolatedCalls.length).toBeGreaterThanOrEqual(2);
  const versionCall = isolatedCalls.find((call) => call.args.includes("--version"));
  const executionCall = isolatedCalls.find(
    (call) => !call.args.includes("--version") && !call.command.endsWith("bun"),
  );
  expect(versionCall.env).toEqual({});
  if (useGateway) {
    expect(executionCall.env).toEqual({ CODEX_GATEWAY_TOKEN: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await expect(fetch(gatewayBaseUrl + "/responses")).rejects.toThrow();
  } else if (backend === "codebuddy") {
    expect(executionCall.env).toEqual({
      CODEBUDDY_API_KEY: "fixture-api-key",
      CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
      NODE_USE_SYSTEM_CA: "1",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
    });
    expect(executionCall.args).not.toContain("-c");
  } else {
    expect(executionCall.env).toEqual({
      CODEX_GATEWAY_TOKEN: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(executionCall.args).toContain("-c");
  }
  if (!isolatedFlow) expect(executionCall.readOnly).toBe(profile === "read-only");
  expect(executionCall.args).not.toContain("project_doc_max_bytes=0");
  expect(executionCall.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_CLAUDE_MDS");
  expect(executionCall.env).not.toHaveProperty("CODEBUDDY_DISABLE_AUTO_MEMORY");
  expect(executionCall.env).not.toHaveProperty("CODEBUDDY_CODE_DISABLE_AUTO_MEMORY");
  expect(executionCall.env).not.toHaveProperty("CODEBUDDY_DISABLE_PARENT_MEMORY");
  expect(executionCall.args).toContain(
    backend === "codebuddy"
      ? "codebuddy-model"
        : "gpt-6.2-sol",
  );

  writeFileSync(
    fixture.resultFile,
    JSON.stringify({
      outcome,
      isolatedCalls,
    }),
  );
});
`;
}

test("attaches diagnostics to failures without changing error identity", () => {
  const error = new Error("managed failure");
  const diagnostics = {
    directory: "/tmp/agent-diagnostics",
    summaryFile: "/tmp/agent-diagnostics/summary.md",
  };

  expect(attachManagedAgentDiagnostics(error, diagnostics)).toBe(error);
  expect(readManagedAgentDiagnostics(error)).toEqual(diagnostics);
  expect(readManagedAgentDiagnostics(new Error("plain"))).toBeUndefined();
});

describe("managed agent", () => {
  const roots: string[] = [];

  function fixtureRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "managed-agent-test-"));
    roots.push(root);
    return root;
  }

  test("uses the official fixed package and API-key-only CodeBuddy pin", () => {
    expect(MANAGED_AGENT_PINS.codex).toMatchObject({
      packageName: "@openai/codex",
      packageVersion: "0.173.0-linux-x64",
      cliVersion: "0.173.0",
      credentialNames: ["CODEX_MAIN_API_KEY", "CODEX_SUBAGENT_API_KEY"],
      fallbackEntry: "vendor/x86_64-unknown-linux-musl/bin/codex",
    });
    expect(MANAGED_AGENT_PINS.codebuddy).toMatchObject({
      packageName: "@tencent-ai/codebuddy-code",
      packageVersion: "2.188.1",
      cliVersion: "2.188.1",
      credentialNames: ["CODEBUDDY_API_KEY"],
    });
  });

  test("uses trusted Bun config and tsconfig for workspace MCP", () => {
    const options = {
      launcherPath: "/runtime/workspace-tools-launcher.ts",
      serverPath: "/runtime/workspace-tools-server.ts",
      bunfigPath: "/runtime/workspace-tools-bunfig.toml",
      tsconfigPath: "/runtime/workspace-tools-tsconfig.json",
      statePath: "/runtime/home/workspace-tools-state.json",
    };
    const args = workspaceToolsMcpArguments(options);
    expect(args.slice(0, 3)).toEqual([
      "--no-env-file",
      "--config=/runtime/workspace-tools-bunfig.toml",
      "--tsconfig-override=/runtime/workspace-tools-tsconfig.json",
    ]);
    expect(args.slice(3, 6)).toEqual([
      "/runtime/workspace-tools-launcher.ts",
      "/runtime/workspace-tools-server.ts",
      "/runtime/workspace-tools-bunfig.toml",
    ]);
    expect(args).not.toContain("exclude-installed-dependencies");
    expect(
      workspaceToolsMcpArguments({
        ...options,
        dependencySearchExcluded: true,
      }),
    ).toEqual([...args, "exclude-installed-dependencies"]);
  });

  test("enables contextPath for the context root and any declared child mount", () => {
    expect(workspaceContextPathForMountTargets([])).toBeUndefined();
    expect(
      workspaceContextPathForMountTargets([
        "/agent/workspace",
        "/agent/review",
        "/agent/contextual/value.json",
      ]),
    ).toBeUndefined();
    expect(workspaceContextPathForMountTargets(["/agent/context"])).toBe(
      "/agent/context",
    );
    expect(
      workspaceContextPathForMountTargets([
        "/agent/workspace",
        "/agent/context/nodes/router/selection.json",
      ]),
    ).toBe("/agent/context");
  });

  test("rejects custom config and agent args from INPUT_* inputs", async () => {
    const base = {
      backend: "codex" as const,
      cwd: tmpdir(),
      tempRoot: tmpdir(),
      prompt: "task",
      signal: new AbortController().signal,
      profile: "workspace-write" as const,
    };

    await expect(
      runManagedAgent({ ...base, inputs: { INPUT_AGENT_CONFIG: "{}" } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
    await expect(
      runManagedAgent({ ...base, inputs: { INPUT_AGENT_ARGS: '["--model"]' } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  test("requires repository context to be read-only and sandbox-rooted", async () => {
    const context = {
      repository: "owner/repository",
      number: 8,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      headPath: tmpdir(),
      basePath: tmpdir(),
      reviewPath: tmpdir(),
      changedFiles: 1,
      snapshotEntries: 1,
      snapshotBytes: 1,
      diffBytes: 1,
      allowedTools: ["mcp__workspace__Read"],
    };
    const base = {
      backend: "codex" as const,
      cwd: tmpdir(),
      tempRoot: tmpdir(),
      prompt: "task",
      signal: new AbortController().signal,
    };

    await expect(
      runManagedAgent({
        ...base,
        profile: "workspace-write",
        sandboxRoot: tmpdir(),
        repositoryContext: context,
        inputs: {},
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      runManagedAgent({
        ...base,
        profile: "read-only",
        repositoryContext: context,
        inputs: {},
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  test.each([
    "codex",
    "codex request failure",
    "codex pre-aborted",
    "codebuddy",
    "missing key",
    "timeout",
    "gateway",
    "gateway missing key",
    "pre-model stale",
    "codex flow",
    "codex writable flow",
    "codex warm reuse flow",
    "codex root rg flow",
    "codex workspace staging flow",
    "codebuddy flow",
  ] as const)(
    "runs the managed %s case through the real runner in an isolated worker",
    async (scenario) => {
      const root = fixtureRoot();
      const workspace = join(root, "workspace");
      const tempRoot = join(root, "temp");
      const runtime = join(root, "host-runtime");
      const resultFile = join(root, "result.json");
      mkdirSync(workspace);
      mkdirSync(tempRoot);

      const workerPath = join(root, "managed-worker.ts");
      writeFileSync(
        workerPath,
        workerSource({
          root,
          workspace,
          tempRoot,
          runtime,
          resultFile,
          managedModule: MANAGED_MODULE,
          isolatedCliModule: ISOLATED_CLI_MODULE,
          ...(scenario === "codex"
            ? {
                diagnosticAgentName: "router",
                diagnosticStageId: "router",
                diagnosticsRoot: join(root, "agent-diagnostics"),
              }
            : {}),
          scenario,
        }),
      );

      const child = Bun.spawn([process.execPath, "test", workerPath], {
        cwd: PROJECT_ROOT,
        env: { ...process.env, NO_COLOR: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) {
        throw new Error(
          `Managed worker failed (${exitCode})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        );
      }
      if (
        scenario !== "codex" &&
        scenario !== "codex flow" &&
        scenario !== "codex warm reuse flow" &&
        scenario !== "codebuddy flow"
      ) {
        return;
      }

      const expectedBackend = scenario.startsWith("codebuddy")
        ? "codebuddy"
        : "codex";
      const expectedVersion =
        expectedBackend === "codebuddy" ? "2.188.1" : "0.173.0";
      const result = JSON.parse(readFileSync(resultFile, "utf8")) as {
        outcome: {
          status: string;
          backend: string;
          backendVersion: string;
          runId: string;
          diagnostics?: {
            directory: string;
            agentFile?: string;
            summaryFile: string;
          };
        };
        isolatedCalls: Array<{
          command: string;
          args: string[];
          env: Record<string, string>;
          readOnly: boolean;
        }>;
      };
      expect(result.outcome.status).toBe("success");
      expect(result.outcome.backend).toBe(expectedBackend);
      expect(result.outcome.backendVersion).toBe(expectedVersion);
      if (scenario === "codex") {
        expect(result.outcome.diagnostics?.agentFile).toBeDefined();
        expect(
          JSON.parse(
            readFileSync(result.outcome.diagnostics!.agentFile!, "utf8"),
          ),
        ).toMatchObject({
          agentName: "router",
          stageId: "router",
          backend: "codex",
          status: "success",
          runId: result.outcome.runId,
        });
      }
      const versionCall = result.isolatedCalls.find((call) =>
        call.args.includes("--version"),
      );
      const executionCall = result.isolatedCalls.find(
        (call) =>
          !call.args.includes("--version") && !call.command.endsWith("bun"),
      );
      expect(versionCall?.env).toEqual({});
      expect(executionCall?.args).not.toContain("project_doc_max_bytes=0");
      expect(executionCall?.env).not.toHaveProperty(
        "CLAUDE_CODE_DISABLE_CLAUDE_MDS",
      );
      expect(executionCall?.env).not.toHaveProperty(
        "CODEBUDDY_DISABLE_AUTO_MEMORY",
      );
      expect(executionCall?.env).not.toHaveProperty(
        "CODEBUDDY_CODE_DISABLE_AUTO_MEMORY",
      );
      expect(executionCall?.env).not.toHaveProperty(
        "CODEBUDDY_DISABLE_PARENT_MEMORY",
      );
      if (expectedBackend === "codex") {
        expect(executionCall?.env).toEqual({
          CODEX_GATEWAY_TOKEN: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        if (scenario === "codex flow" || scenario === "codex warm reuse flow") {
          expect(executionCall?.args).toContain("read-only");
          expect(executionCall?.args).not.toContain("--add-dir");
          expect(executionCall?.args).toContain("features.shell_tool=false");
          expect(executionCall?.args).toContain("features.unified_exec=false");
          expect(executionCall?.args).toContain("features.collab=true");
          expect(executionCall?.args).toContain("agents.enabled=true");
          expect(executionCall?.args).toContain(
            'mcp_servers.workspace.enabled_tools=["Read","Glob","Grep"]',
          );
          expect(executionCall?.args).toContain(
            `mcp_servers.${RESULT_MCP_SERVER_ID}.enabled_tools=${JSON.stringify([...RESULT_TOOL_NAMES])}`,
          );
          expect(executionCall?.args).not.toContain("exec_command");
          const workspaceProbe = result.isolatedCalls.find(
            (call) =>
              call.args.some((arg) =>
                arg.endsWith("workspace-tools-launcher.ts"),
              ) && call.command.endsWith("bun"),
          );
          expect(workspaceProbe?.args.at(-1)).toMatch(
            /[\\/]vendor[\\/]x86_64-unknown-linux-musl[\\/]codex-path[\\/]rg$/,
          );
          if (scenario === "codex warm reuse flow") {
            const workspaceProbes = result.isolatedCalls.filter(
              (call) =>
                call.args.some((arg) =>
                  arg.endsWith("workspace-tools-launcher.ts"),
                ) && call.command.endsWith("bun"),
            );
            expect(workspaceProbes.length).toBeGreaterThanOrEqual(2);
            expect(workspaceProbes.at(-1)?.args).toContain("/agent/context");
          }
        } else {
          expect(executionCall?.args).toContain("workspace-write");
          expect(executionCall?.readOnly).toBe(false);
        }
      } else {
        expect(executionCall?.env).toBeDefined();
        expect(executionCall?.args).toContain("--tools");
      }
    },
  );

  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    roots.length = 0;
  });
});
