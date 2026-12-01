import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Options, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { BACKEND_CANDIDATES } from "../src/backends/registry";
import {
  createTrustedHostContext,
  type BackendContext,
} from "../src/contracts";
import { createCleanupRegistry } from "../src/runtime/cleanup";
import { buildRuntimeEnvironment } from "../src/runtime/environment";
import { createProcessSupervisor } from "../src/runtime/process";
import { resolveExecutable } from "../src/runtime/resolve-executable";

const nodePath =
  process.platform === "win32"
    ? "C:/Program Files/nodejs/node.exe"
    : "/usr/bin/node";
const node = resolveExecutable({
  backend: "codex",
  installation: {
    policy: "preinstalled",
    executablePath: nodePath,
    version: BACKEND_CANDIDATES.codex.cliVersion,
  },
});
const roots: string[] = [];
const scopes: ReturnType<typeof createProcessSupervisor>[] = [];
function setup(
  signal = new AbortController().signal,
  register?: BackendContext["registerCleanup"],
) {
  const root = mkdtempSync(join(tmpdir(), "runtime-process-"));
  roots.push(root);
  const host = createTrustedHostContext({
    target: "linux-remote",
    approvedWorkspaceRoots: [root],
    approvedTempRoots: [root],
    requiredControls: [],
    enforcedNativeDenyRules: {},
    protectedMcpServerIds: [],
    trustedConfigPaths: [],
    toolEnvGrants: [],
    verifiedExternalControls: [],
  });
  const env = buildRuntimeEnvironment({ host, configDir: root });
  const cleanup = createCleanupRegistry({ timeoutMs: 2500 });
  const scope = createProcessSupervisor({
    context: { signal, registerCleanup: register ?? cleanup.register },
    cwd: root,
    env,
    terminateGraceMs: 30,
    killWaitMs: 1000,
  });
  scopes.push(scope);
  return { root, env, scope, cleanup };
}
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
async function text(stream: NodeJS.ReadableStream): Promise<string> {
  let output = "";
  for await (const chunk of stream) output += chunk.toString();
  return output;
}

describe("runtime process supervisor", () => {
  test("registers cleanup immediately and honors an already drained registry", async () => {
    let registered = false;
    const registry = createCleanupRegistry();
    await registry.drain();
    const { scope } = setup(undefined, (cleanup, settings) => {
      registered = true;
      registry.register(cleanup, settings);
    });
    expect(registered).toBe(true);
    expect(() => scope.spawn(node, ["-e", "process.exit(0)"])).toThrow(
      "cancelled or closed",
    );
  });

  test("passes literal argv, isolated env and cwd with no stderr forwarding", async () => {
    const { scope, root, env } = setup();
    const literal = "a; $(echo injected) & | > secret.txt";
    const child = scope.spawn(node, [
      "-e",
      "process.stderr.write('private-output'); process.stdout.write(JSON.stringify({arg:process.argv[1],cwd:process.cwd(),env:process.env}))",
      literal,
    ]);
    const output = JSON.parse(await text(child.process.stdout));
    expect(output.arg).toBe(literal);
    expect(output.cwd).toBe(realpathSync(root));
    // The Windows execution sandbox adds OS identity and IPC fields. Check
    // every requested value plus sensitive exclusions instead of claiming to
    // control environment changes made by the enclosing host sandbox.
    for (const [key, value] of Object.entries(env))
      expect(output.env[key]).toBe(value);
    expect(output.env.HOME).toBe(root);
    expect(output.env.PATH).toBe("");
    expect(output.env.NODE_OPTIONS).toBeUndefined();
    expect(output.env.GITHUB_TOKEN).toBeUndefined();
    expect(await child.wait(2000)).toEqual({
      code: 0,
      signal: null,
      failed: false,
    });
    expect(scope.activeCount).toBe(0);
    expect(scope.capability).toBe("direct-child-only");
  });

  test("pre-aborted signals start no child", () => {
    const controller = new AbortController();
    controller.abort("raw-secret");
    const { scope } = setup(controller.signal);
    expect(() => scope.spawn(node, ["-e", "setInterval(()=>{},1000)"])).toThrow(
      "cancelled or closed",
    );
    expect(scope.activeCount).toBe(0);
    const fresh = setup();
    expect(() => fresh.scope.spawn(node, [], controller.signal)).toThrow(
      "cancelled or closed",
    );
  });

  test("scope cancellation terminates only its children, removes listeners and forbids restart", async () => {
    const controller = new AbortController();
    const { scope } = setup(controller.signal);
    const child = scope.spawn(node, ["-e", "setInterval(()=>{},1000)"]);
    expect(child.pid).not.toBe(process.pid);
    expect(scope.activeCount).toBe(1);
    controller.abort(new Error("private reason"));
    await child.wait(2000);
    await scope.dispose();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(scope.activeCount).toBe(0);
    expect(() => scope.spawn(node, [])).toThrow("cancelled or closed");
  });

  test("immediate per-child abort after acquisition is observed and detaches listeners", async () => {
    const { scope } = setup();
    const controller = new AbortController();
    const child = scope.spawn(
      node,
      ["-e", "setInterval(()=>{},1000)"],
      controller.signal,
    );
    controller.abort();
    await child.wait(2000);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(scope.activeCount).toBe(0);
  });

  test("wait is bounded; cleanup kills registered direct children once", async () => {
    const { scope, cleanup } = setup();
    const child = scope.spawn(node, ["-e", "setInterval(()=>{},1000)"]);
    const started = performance.now();
    await expect(child.wait(10)).rejects.toThrow("wait timed out");
    expect(performance.now() - started).toBeLessThan(1000);
    const first = cleanup.drain();
    expect(cleanup.drain()).toBe(first);
    expect(await first).toEqual([]);
    await child.wait(2000);
    expect(scope.activeCount).toBe(0);
    expect(child.terminate()).toBe(child.terminate());
  });

  test("natural completion removes per-child abort listener", async () => {
    const { scope } = setup();
    const controller = new AbortController();
    const child = scope.spawn(
      node,
      ["-e", "process.exit(0)"],
      controller.signal,
    );
    await child.wait(2000);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  test("SDK public hook is assignable and rejects command/env/cwd overrides", async () => {
    const { scope, root, env } = setup();
    const spawn: NonNullable<Options["spawnClaudeCodeProcess"]> =
      scope.createSdkSpawn(node);
    const signal = new AbortController().signal;
    const request = {
      command: node.command,
      args: ["-e", "process.stdout.write('ok')"],
      cwd: realpathSync(root),
      env,
      signal,
    };
    const child = spawn(request);
    expect(await text(child.stdout)).toBe("ok");
    for (const override of [
      { command: "node" },
      { cwd: "relative" },
      { env: { NODE_OPTIONS: "--require evil" } },
    ]) {
      expect(() => spawn({ ...request, ...override })).toThrow(
        "not authorized",
      );
    }
    expect(() => scope.spawn({ ...node }, [])).toThrow("not authorized");
    expect(() => scope.spawn(node, ["bad\0arg"])).toThrow("not authorized");
  });

  test("real pinned SDK query metadata passes the hook offline in an isolated process", () => {
    const { root, env } = setup();
    // A fresh Bun process cannot inherit legacy mock.module registrations.
    // No extra fixture file: the actual SDK query constructs SpawnOptions,
    // and the already-closed supervisor stops at its pre-spawn boundary.
    const url = (path: string) =>
      pathToFileURL(realpathSync(join(import.meta.dir, path))).href;
    const script = `
      import { query } from ${JSON.stringify(url("../node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"))};
      import { createTrustedHostContext } from ${JSON.stringify(url("../src/contracts/index.ts"))};
      import { buildRuntimeEnvironment } from ${JSON.stringify(url("../src/runtime/environment.ts"))};
      import { resolveExecutable } from ${JSON.stringify(url("../src/runtime/resolve-executable.ts"))};
      import { createProcessSupervisor } from ${JSON.stringify(url("../src/runtime/process.ts"))};
      const root = ${JSON.stringify(realpathSync(root))};
      const host = createTrustedHostContext({target:'linux-remote',approvedWorkspaceRoots:[root],approvedTempRoots:[root],requiredControls:[],enforcedNativeDenyRules:{},protectedMcpServerIds:[],trustedConfigPaths:[],toolEnvGrants:[],verifiedExternalControls:[]});
      const env = buildRuntimeEnvironment({host, configDir:root});
      const executable = resolveExecutable({backend:'claude',installation:{policy:'preinstalled',version:'2.1.333',executablePath:${JSON.stringify(nodePath)}}});
      const scope = createProcessSupervisor({context:{signal:new AbortController().signal,registerCleanup(){}},cwd:root,env});
      await scope.dispose();
      const hook = scope.createSdkSpawn(executable);
      let captured = false;
      try {
        const q = query({prompt:'offline hook inspection',options:{
          cwd:root,env,pathToClaudeCodeExecutable:executable.executablePath,
          persistSession:false,settingSources:[],tools:[],mcpServers:{},
          spawnClaudeCodeProcess(request){
            const expected = {CLAUDE_CODE_ENTRYPOINT:'sdk-ts',CLAUDE_AGENT_SDK_VERSION:'0.3.333',CLAUDE_CODE_SDK_READS_SESSION_STATE:'1',BUN_ENABLE_CRASH_REPORTING:'0'};
            const added = Object.fromEntries(Object.entries(request.env).filter(([key])=>!Object.hasOwn(env,key)));
            if(JSON.stringify(added)!==JSON.stringify(expected)) throw new Error('Unexpected SDK metadata');
            try { hook(request); throw new Error('Unexpected spawn'); }
            catch(error){ if(error.code!=='PROCESS_ABORTED') throw error; }
            for(const key of Object.keys(expected)) {
              try { hook({...request,env:{...request.env,[key]:'rejected-value'}}); throw new Error('Unexpected metadata override'); }
              catch(error){ if(error.code!=='INVALID_PROCESS_OPTIONS') throw error; }
            }
            captured=true;
            throw new Error('OFFLINE_HOOK_CAPTURED');
          }
        }});
        try { await q.next(); } finally { q.close(); }
      } catch(error) { if(error.message!=='OFFLINE_HOOK_CAPTURED') throw error; }
      if(!captured || scope.activeCount!==0) throw new Error('SDK hook was not intercepted');
      console.log('REAL_SDK_HOOK_OK');
    `;
    const result = spawnSync(process.execPath, ["--eval", script], {
      env: { ...env },
      cwd: root,
      shell: false,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("REAL_SDK_HOOK_OK");
  });

  test("SDK metadata cannot override host env, expand its allowlist or cross backends", async () => {
    const { scope, root, env } = setup();
    const executable = resolveExecutable({
      backend: "claude",
      installation: {
        policy: "preinstalled",
        executablePath: nodePath,
        version: BACKEND_CANDIDATES.claude.cliVersion,
      },
    });
    const hook = scope.createSdkSpawn(executable);
    const request = {
      command: executable.command,
      args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      env: {
        CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
        CLAUDE_AGENT_SDK_VERSION: "0.3.333",
        CLAUDE_CODE_SDK_READS_SESSION_STATE: "1",
        BUN_ENABLE_CRASH_REPORTING: "0",
      },
      cwd: realpathSync(root),
      signal: new AbortController().signal,
    };
    const output = JSON.parse(await text(hook(request).stdout));
    expect(output.HOME).toBe(env.HOME); // Host values survive an abbreviated SDK env.
    expect(output.CLAUDE_CODE_ENTRYPOINT).toBeUndefined(); // Metadata need not reach the child.
    for (const rejected of [
      { ...request.env, HOME: "other" },
      { ...request.env, HOME: undefined },
      { ...request.env, NODE_OPTIONS: "--require secret" },
      { ...request.env, BUN_CRASH_REPORT_URL: "https://invalid.example" },
      { ...request.env, claude_code_entrypoint: "sdk-ts" },
      { ...request.env, EXTRA_METADATA: undefined },
    ])
      expect(() => hook({ ...request, env: rejected })).toThrow(
        "not authorized",
      );
    expect(() =>
      scope.createSdkSpawn(node)({ ...request, command: node.command }),
    ).toThrow("not authorized");
    for (const invalid of [undefined, null, [], "secret"]) {
      try {
        hook({ ...request, env: invalid } as unknown as SpawnOptions);
        throw new Error("Expected failure");
      } catch (error) {
        expect((error as { code: string }).code).toBe(
          "INVALID_PROCESS_OPTIONS",
        );
        expect((error as Error).cause).toBeUndefined();
      }
    }
  });

  test("SDK Node hook requires the pinned entry exactly once", async () => {
    const { scope, root, env } = setup();
    const script = join(root, "entry.mjs");
    writeFileSync(script, "process.stdout.write(process.argv[2])");
    const executable = resolveExecutable({
      backend: "codex",
      installation: {
        policy: "preinstalled",
        executablePath: script,
        version: BACKEND_CANDIDATES.codex.cliVersion,
      },
      entry: { kind: "node-script" },
      hostNode: { path: nodePath, confirmed: true },
    });
    const spawn = scope.createSdkSpawn(executable);
    const request = {
      command: executable.command,
      args: [executable.executablePath, "literal"],
      cwd: realpathSync(root),
      env,
      signal: new AbortController().signal,
    };
    expect(await text(spawn(request).stdout)).toBe("literal");
    expect(() =>
      spawn({ ...request, args: ["-e", "process.exit(0)"] }),
    ).toThrow("not authorized");
  });

  test("Claude maps only the pinned Node token and never searches PATH", async () => {
    const { scope, root, env } = setup();
    const script = join(root, "claude-entry.mjs");
    writeFileSync(
      script,
      "process.stdout.write(JSON.stringify({entry:process.argv[1],runtime:process.execPath}))",
    );
    const executable = resolveExecutable({
      backend: "claude",
      installation: {
        policy: "preinstalled",
        executablePath: script,
        version: BACKEND_CANDIDATES.claude.cliVersion,
      },
      entry: { kind: "node-script" },
      hostNode: { path: nodePath, confirmed: true },
    });
    const hook = scope.createSdkSpawn(executable);
    const request = {
      command: "node",
      args: [executable.executablePath],
      cwd: realpathSync(root),
      env,
      signal: new AbortController().signal,
    };
    const result = JSON.parse(await text(hook(request).stdout));
    expect(result).toEqual({
      entry: executable.executablePath,
      runtime: realpathSync(nodePath),
    });
    for (const command of ["bun", "deno", "node.exe", "other-node"])
      expect(() => hook({ ...request, command })).toThrow("not authorized");
    expect(() => scope.createSdkSpawn(node)({ ...request, args: [] })).toThrow(
      "not authorized",
    );
  });

  test("native Claude executable accepts only its absolute command, never the Node token", async () => {
    const { scope, root, env } = setup();
    // Offline fixture: a local Node binary stands in for the native CLI. Only
    // the declared registry pin is checked, so the binary version is irrelevant.
    const executable = resolveExecutable({
      backend: "claude",
      installation: {
        policy: "preinstalled",
        executablePath: nodePath,
        version: BACKEND_CANDIDATES.claude.cliVersion,
      },
    });
    expect(executable.requiresNode).toBe(false);
    expect(executable.prefixArgs).toEqual([]);
    expect(executable.command).toBe(realpathSync(nodePath));
    const hook = scope.createSdkSpawn(executable);
    const request = {
      command: executable.command,
      args: ["-e", "process.stdout.write(process.argv[1])", "native"],
      cwd: realpathSync(root),
      env,
      signal: new AbortController().signal,
    };
    expect(await text(hook(request).stdout)).toBe("native");
    for (const command of ["node", "node.exe"])
      expect(() => hook({ ...request, command })).toThrow("not authorized");
  });

  test("failed critical termination is bounded, isolated and releases on late exit", () => {
    const { root, env } = setup();
    // Named ESM imports snapshot the builtin binding, so patch spawn before the
    // supervisor is imported. A fresh process keeps the patch out of every other
    // test instead of installing a global module mock.
    const baseUrl =
      pathToFileURL(realpathSync(join(import.meta.dir, ".."))).href + "/";
    const script = `
      const cp = require("node:child_process");
      const { EventEmitter } = require("node:events");
      const { PassThrough } = require("node:stream");
      const { mkdtempSync, realpathSync } = require("node:fs");
      const { tmpdir } = require("node:os");
      const { join } = require("node:path");
      const spawnCalls = [];
      const fakeChildren = [];
      cp.spawn = (command, args, options) => {
        spawnCalls.push({ command, args, cwd: options.cwd, shell: options.shell, stdio: options.stdio });
        const child = new EventEmitter();
        child.pid = 424242;
        child.killed = false;
        child.exitCode = null;
        child.signalCode = null;
        child.killCalls = [];
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        // Unkillable by design: every kill is refused and never emits exit.
        child.kill = (signal) => { child.killCalls.push(signal); return false; };
        fakeChildren.push(child);
        return child;
      };
      const url = (path) => new URL(path, ${JSON.stringify(baseUrl)}).href;
      const { createTrustedHostContext } = await import(url("src/contracts/index.ts"));
      const { buildRuntimeEnvironment } = await import(url("src/runtime/environment.ts"));
      const { createCleanupRegistry } = await import(url("src/runtime/cleanup.ts"));
      const { resolveExecutable } = await import(url("src/runtime/resolve-executable.ts"));
      const { createProcessSupervisor } = await import(url("src/runtime/process.ts"));
      const { BACKEND_CANDIDATES } = await import(url("src/backends/registry.ts"));
      const root = mkdtempSync(join(tmpdir(), "runtime-termination-"));
      const host = createTrustedHostContext({target:'linux-remote',approvedWorkspaceRoots:[root],approvedTempRoots:[root],requiredControls:[],enforcedNativeDenyRules:{},protectedMcpServerIds:[],trustedConfigPaths:[],toolEnvGrants:[],verifiedExternalControls:[]});
      const env = buildRuntimeEnvironment({host, configDir: root});
      const executable = resolveExecutable({backend:'codex',installation:{policy:'preinstalled',executablePath:${JSON.stringify(nodePath)},version:BACKEND_CANDIDATES.codex.cliVersion}});
      const controller = new AbortController();
      const cleanup = createCleanupRegistry({ timeoutMs: 500 });
      const scope = createProcessSupervisor({context:{signal:controller.signal,registerCleanup:cleanup.register},cwd:realpathSync(root),env,terminateGraceMs:10,killWaitMs:10});
      const child = scope.spawn(executable, ["-e", "ignored"]);
      const activeBeforeAbort = scope.activeCount;
      controller.abort(new Error("raw-secret-reason"));
      const errors = await cleanup.drain();
      const terminationError = await child.terminate().then(() => null, (error) => error);
      let restartCode = null;
      try { scope.spawn(executable, []); } catch (error) { restartCode = error.code; }
      const activeAfterFailure = scope.activeCount;
      const fake = fakeChildren[0];
      fake.emit("exit", null, "SIGKILL");
      const waitResult = await child.wait(2000);
      const activeAfterExit = scope.activeCount;
      const exitListeners = fake.listenerCount("exit");
      const errorListeners = fake.listenerCount("error");
      await Promise.all([fake.stdin, fake.stdout, fake.stderr].map((stream) => new Promise((resolve) => {
        stream.once("close", resolve);
        stream.destroy();
      })));
      const streamErrorListeners = [fake.stdin, fake.stdout, fake.stderr].map((stream) => stream.listenerCount("error"));
      console.log("TERMINATION_FAILURE_REPORT" + JSON.stringify({
        spawnCalls, activeBeforeAbort, errors,
        terminationError: terminationError && {
          code: terminationError.code,
          message: terminationError.message,
          causeIsUndefined: terminationError.cause === undefined,
          stack: terminationError.stack,
        },
        restartCode, activeAfterFailure, activeAfterExit, waitResult,
        exitListeners, errorListeners, streamErrorListeners,
        killCalls: fake.killCalls, fakeChildrenCount: fakeChildren.length,
      }));
    `;
    const result = spawnSync(process.execPath, ["--eval", script], {
      env: { ...env },
      cwd: root,
      shell: false,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("raw-secret");
    expect(result.stdout.startsWith("TERMINATION_FAILURE_REPORT")).toBe(true);
    const report = JSON.parse(
      result.stdout.slice("TERMINATION_FAILURE_REPORT".length).trim(),
    );
    // The patched spawn is the only one used and no real child ever starts.
    expect(report.spawnCalls).toHaveLength(1);
    expect(report.spawnCalls[0]).toMatchObject({
      args: ["-e", "ignored"],
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(report.fakeChildrenCount).toBe(1);
    expect(report.activeBeforeAbort).toBe(1);
    expect(report.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
    // Bounded escalation ends in the fixed diagnostic, without the abort reason.
    expect(report.terminationError.code).toBe("TERMINATION_FAILED");
    expect(report.terminationError.message).toBe(
      "Direct child termination did not complete within the host deadline",
    );
    expect(report.terminationError.causeIsUndefined).toBe(true);
    expect(report.terminationError.stack).not.toContain("raw-secret");
    expect(report.errors).toEqual([
      {
        code: "CLEANUP_ERROR",
        message: "Resource cleanup failed",
        critical: true,
      },
    ]);
    // A failed release still closes the scope permanently.
    expect(report.restartCode).toBe("PROCESS_ABORTED");
    expect(report.activeAfterFailure).toBe(1);
    // A late exit releases the retained entry, its listeners and its pipes.
    expect(report.activeAfterExit).toBe(0);
    expect(report.waitResult).toEqual({
      code: null,
      signal: "SIGKILL",
      failed: false,
    });
    expect(report.exitListeners).toBe(0);
    expect(report.errorListeners).toBe(0);
    expect(report.streamErrorListeners).toEqual([0, 0, 0]);
  });

  test("construction registers release before cwd validation and masks registration errors", () => {
    const { env } = setup();
    let registered = false;
    expect(() =>
      createProcessSupervisor({
        context: {
          signal: new AbortController().signal,
          registerCleanup: () => {
            registered = true;
          },
        },
        cwd: "relative-secret-path",
        env,
      }),
    ).toThrow("not authorized");
    expect(registered).toBe(true);
    try {
      createProcessSupervisor({
        context: {
          signal: new AbortController().signal,
          registerCleanup: () => {
            throw new Error("registration-secret");
          },
        },
        cwd: process.cwd(),
        env,
      });
      throw new Error("Expected failure");
    } catch (error) {
      expect(String(error)).not.toContain("registration-secret");
      expect((error as Error).cause).toBeUndefined();
    }
  });

  test("asynchronous spawn errors expose fixed text without raw executable path or cause", async () => {
    const { scope, root } = setup();
    const path = join(
      root,
      process.platform === "win32" ? "private-path.exe" : "private-path",
    );
    writeFileSync(path, "invalid binary");
    chmodSync(path, 0o700);
    const executable = resolveExecutable({
      backend: "codex",
      installation: {
        policy: "preinstalled",
        executablePath: path,
        version: BACKEND_CANDIDATES.codex.cliVersion,
      },
    });
    rmSync(path); // Deterministic ENOENT after offline resolution.
    const child = scope.spawn(executable, []);
    const failure = new Promise<Error>((resolve) =>
      child.process.once("error", resolve),
    );
    // Failed spawn can also cause a pipe error after ChildProcess.error.
    child.process.stdin.write("input", () => {});
    const error = await failure;
    expect(error.message).toBe("Runtime process could not start");
    expect(error.cause).toBeUndefined();
    expect(String(error)).not.toContain("private-path");
    expect((await child.wait(2000)).failed).toBe(true);
    expect(scope.activeCount).toBe(0);
  });

  test("pipe errors are observed until close and only safe errors reach the SDK", async () => {
    const { scope } = setup();
    const child = scope.spawn(node, ["-e", "setInterval(()=>{},1000)"]);
    const errors: Error[] = [];
    child.process.on("error", (error) => errors.push(error));
    const streams = [child.process.stdin, child.process.stdout];
    const closes = streams.map(
      (stream) => new Promise<void>((resolve) => stream.once("close", resolve)),
    );
    for (const stream of streams) {
      expect(stream.listenerCount("error")).toBeGreaterThan(0);
      stream.destroy(new Error("raw-stream-secret"));
    }
    await Promise.all(closes);
    expect(errors).toHaveLength(2);
    for (const error of errors) {
      expect(error.message).toBe("Runtime process could not start");
      expect(error.cause).toBeUndefined();
    }
    for (const stream of streams) expect(stream.listenerCount("error")).toBe(0);
    await child.terminate();
    expect((await child.wait(2000)).failed).toBe(true);
  });

  test.skipIf(process.platform === "win32")(
    "escalates SIGTERM-resistant own direct child within a bound",
    async () => {
      const { scope } = setup();
      const child = scope.spawn(node, [
        "-e",
        "process.on('SIGTERM',()=>{}); process.stdout.write('ready'); setInterval(()=>{},1000)",
      ]);
      await new Promise<void>((resolve) =>
        child.process.stdout.once("data", () => resolve()),
      );
      const start = performance.now();
      await child.terminate();
      expect((await child.wait(2000)).signal).toBe("SIGKILL");
      expect(performance.now() - start).toBeLessThan(1500);
    },
  );
});
