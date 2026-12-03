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

import { MANAGED_AGENT_PINS, runManagedAgent } from "../src/managed-agent";

const PROJECT_ROOT = resolve(import.meta.dir, "..");
const MANAGED_MODULE = resolve(PROJECT_ROOT, "src/managed-agent.ts");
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
  readonly scenario: "codex" | "codebuddy" | "missing key" | "timeout";
}): string {
  return `
import { expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";

const fixture = ${JSON.stringify(fixture)};
const isolatedCalls = [];
const backend = fixture.scenario === "codebuddy" ? "codebuddy" : "codex";
const version = backend === "codebuddy" ? "2.188.1" : "0.173.0";
const credential = backend === "codebuddy" ? "CODEBUDDY_API_KEY" : "CODEX_API_KEY";
const profile = backend === "codebuddy" ? "read-only" : "workspace-write";
let terminated = false;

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
  if (output !== undefined) queueMicrotask(() => stdout.end(output));
  return { process: { stdin, stdout, stderr }, exited, terminate: async () => {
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
      readOnly: options.readOnly,
      command: options.command,
    });
    if (options.args.includes("--version")) {
      return makeFakeProcess("cli " + version + "\\n");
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
    return makeFakeProcess(
      [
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
      ].join("\\n") + "\\n",
    );
  },
}));

mock.module("node:child_process", () => ({
  spawn: (_command, args) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {
      child.exitCode = 1;
      child.emit("exit", 1, null);
      return true;
    };

    queueMicrotask(() => {
      const prefixIndex = args.indexOf("--prefix");
      const runtimeDir = args[prefixIndex + 1];
      const spec = args.at(-1);
      if (prefixIndex < 0 || runtimeDir === undefined || spec === undefined) {
        child.exitCode = 1;
        child.emit("exit", 1, null);
        return;
      }

      if (spec.startsWith("@openai/codex@")) {
        const packageRoot = join(runtimeDir, "node_modules", "@openai", "codex");
        const binary = join(
          packageRoot,
          "vendor",
          "x86_64-unknown-linux-musl",
          "bin",
          "codex",
        );
        mkdirSync(join(binary, ".."), { recursive: true });
        writeFileSync(
          join(packageRoot, "package.json"),
          JSON.stringify({
            name: "@openai/codex",
            version: "0.173.0-linux-x64",
          }),
        );
        executable(binary, "fake-native-codex");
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
        child.emit("exit", 1, null);
        return;
      }

      child.exitCode = 0;
      child.emit("exit", 0, null);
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
if (fixture.scenario !== "missing key") process.env[credential] = "fixture-api-key";

spyOn(Bun, "which").mockImplementation((name) => {
  if (name === "npm") return join(fixture.runtime, "npm");
  if (name === "node") return join(fixture.runtime, "node");
  if (name === "bun") return join(fixture.runtime, "bun");
  return null;
});

test("managed worker fixture", async () => {
  mkdirSync(fixture.runtime);
  executable(join(fixture.runtime, "npm"), "#!/bin/sh\\nexit 0\\n");
  executable(join(fixture.runtime, "node"), "fake-node");
  executable(join(fixture.runtime, "bun"), "fake-bun");

  const { runManagedAgent } = await import(fixture.managedModule);
  const outcome = await runManagedAgent({
    backend,
    inputs: {
      INPUT_AGENT_BACKEND: backend,
      INPUT_AGENT_CONFIG: "",
      INPUT_AGENT_ARGS: "[]",
      INPUT_INSTALL_POLICY: "managed",
      INPUT_MODEL: "gpt-test",
      INPUT_TIMEOUT_SECONDS: fixture.scenario === "timeout" ? "1" : "30",
    },
    cwd: fixture.workspace,
    tempRoot: fixture.tempRoot,
    prompt: "perform the task",
    signal: new AbortController().signal,
    profile,
  });

  if (fixture.scenario === "missing key") {
    expect(outcome.error?.code).toBe("AUTH_ERROR");
    expect(isolatedCalls.map((call) => call.args)).toEqual([["--version"]]);
    return;
  }
  if (fixture.scenario === "timeout") {
    expect(outcome.status).toBe("timed_out");
    expect(terminated).toBe(true);
    return;
  }
  expect(outcome.status).toBe("success");
  expect(outcome.backend).toBe(backend);
  expect(outcome.backendVersion).toBe(version);
  expect(outcome.finalText).toBe("managed answer");
  expect(isolatedCalls.length).toBeGreaterThanOrEqual(2);
  const versionCall = isolatedCalls.find((call) => call.args.includes("--version"));
  const executionCall = isolatedCalls.find((call) => !call.args.includes("--version"));
  expect(versionCall.env).toEqual({});
  expect(executionCall.env).toEqual({ [credential]: "fixture-api-key" });
  expect(executionCall.readOnly).toBe(profile === "read-only");
  expect(executionCall.args).toContain("gpt-test");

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
      credentialNames: ["CODEX_API_KEY"],
      codexFallbackEntry: "vendor/x86_64-unknown-linux-musl/bin/codex",
    });
    expect(MANAGED_AGENT_PINS.codebuddy).toMatchObject({
      packageName: "@tencent-ai/codebuddy-code",
      packageVersion: "2.188.1",
      cliVersion: "2.188.1",
      credentialNames: ["CODEBUDDY_API_KEY"],
    });
  });

  test("rejects custom config, version, executable and agent args from INPUT_* inputs", async () => {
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
      runManagedAgent({ ...base, inputs: { INPUT_AGENT_VERSION: "0.173.0" } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
    await expect(
      runManagedAgent({
        ...base,
        inputs: { INPUT_PATH_TO_AGENT_EXECUTABLE: "/tmp/codex" },
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
    await expect(
      runManagedAgent({ ...base, inputs: { INPUT_AGENT_ARGS: '["--model"]' } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  test.each(["codex", "codebuddy", "missing key", "timeout"] as const)(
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
      if (scenario !== "codex") return;

      const result = JSON.parse(readFileSync(resultFile, "utf8")) as {
        outcome: { status: string; backend: string; backendVersion: string };
        isolatedCalls: Array<{
          args: string[];
          env: Record<string, string>;
          readOnly: boolean;
        }>;
      };
      expect(result.outcome.status).toBe("success");
      expect(result.outcome.backend).toBe("codex");
      expect(result.outcome.backendVersion).toBe("0.173.0");
      const versionCall = result.isolatedCalls.find((call) =>
        call.args.includes("--version"),
      );
      const executionCall = result.isolatedCalls.find(
        (call) => !call.args.includes("--version"),
      );
      expect(versionCall?.env).toEqual({});
      expect(executionCall?.env).toEqual({ CODEX_API_KEY: "fixture-api-key" });
      expect(executionCall?.args).toContain("workspace-write");
      expect(executionCall?.readOnly).toBe(false);
    },
  );

  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    roots.length = 0;
  });
});
