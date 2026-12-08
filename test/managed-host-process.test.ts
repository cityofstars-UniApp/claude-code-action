import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";

import { createDiagnosticSession } from "../src/diagnostics/session";
import { runHostProcess } from "../src/managed-agent";

const roots: string[] = [];
const PROJECT_ROOT = resolve(import.meta.dir, "..");
const MANAGED_MODULE = resolve(PROJECT_ROOT, "src/managed-agent.ts");
const SESSION_MODULE = resolve(PROJECT_ROOT, "src/diagnostics/session.ts");

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "managed-host-process-"));
  roots.push(root);
  const session = createDiagnosticSession({
    runnerTempRoot: join(root, "diagnostics"),
    backend: "codex",
  });
  return { root, session };
}

interface MutableChild extends EventEmitter {
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ChildProcess["kill"];
}

function fakeChild(): MutableChild {
  const child = new EventEmitter() as MutableChild;
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = ((signal?: NodeJS.Signals) => {
    child.signalCode = signal ?? "SIGTERM";
    queueMicrotask(() => {
      child.emit("exit", null, child.signalCode);
      child.emit("close", null, child.signalCode);
    });
    return true;
  }) as ChildProcess["kill"];
  return child;
}

function runFixture(
  session: ReturnType<typeof createDiagnosticSession>,
  options: {
    readonly spawnProcess?: typeof spawn;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
) {
  return runHostProcess("npm", ["install"], {
    cwd: tmpdir(),
    env: {},
    signal: options.signal ?? new AbortController().signal,
    timeoutMs: options.timeoutMs ?? 1_000,
    failureMessage: "Managed CLI installation failed",
    phase: "install",
    operation: "npm install fixture",
    diagnosticSession: session,
    ...(options.spawnProcess === undefined
      ? {}
      : { spawnProcess: options.spawnProcess }),
  });
}

function hostLog(session: ReturnType<typeof createDiagnosticSession>): string {
  return readFileSync(join(session.directory, "host.log"), "utf8");
}

test("records spawn failure with structured fields and no stderr text", async () => {
  const { session } = fixture();
  const spawnProcess = (() => {
    throw new Error("spawn unavailable");
  }) as unknown as typeof spawn;

  await expect(runFixture(session, { spawnProcess })).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  const log = hostLog(session);
  expect(log).toContain("host-process-failure");
  expect(log).toContain("phase: install");
  expect(log).toContain("operation: npm install fixture");
  expect(log).toContain("exitCode: null");
  expect(log).toContain("timedOut: false");
  expect(log).toContain("cancelled: false");
  expect(log).toContain("stdioError: false");
  expect(log).toContain("closeTimedOut: false");
  expect(log).toContain("stderrBytes: 0");
  expect(log).toContain("stderrOverflow: false");
  expect(log).not.toContain("stderrTail:");
});

test("never persists short stderr content", async () => {
  const { session } = fixture();
  const child = fakeChild();
  const sentinel = "short-stderr-secret-sentinel";
  const spawnProcess = (() => {
    queueMicrotask(() => {
      child.stderr.write(sentinel);
      child.exitCode = 2;
      child.emit("exit", 2, null);
      child.emit("close", 2, null);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  await expect(runFixture(session, { spawnProcess })).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  const log = hostLog(session);
  expect(log).toContain(`stderrBytes: ${Buffer.byteLength(sentinel)}`);
  expect(log).toContain("stderrOverflow: false");
  expect(log).not.toContain(sentinel);
  expect(log).not.toContain("stderrTail:");
});

test("never persists split, multiline, or oversized stderr chunks", async () => {
  const { session } = fixture();
  const child = fakeChild();
  const payload = [
    "cross-chunk-prefix",
    "Authorization: Bearer multiline-secret-sentinel",
    "//registry.npmjs.org/:_authToken=npm-secret-sentinel",
    "https://user:url-secret-sentinel@registry.npmjs.org/pkg",
    "X".repeat(70 * 1024),
    "cross-chunk-suffix",
  ].join("\n");
  const chunks = [
    payload.slice(0, 7),
    payload.slice(7, 73),
    payload.slice(73, 4096),
    payload.slice(4096, 70 * 1024),
    payload.slice(70 * 1024),
  ];
  const spawnProcess = (() => {
    queueMicrotask(() => {
      for (const chunk of chunks) child.stderr.write(chunk);
      child.exitCode = 1;
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  await expect(runFixture(session, { spawnProcess })).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  const log = hostLog(session);
  for (const fragment of [
    "cross-chunk-prefix",
    "multiline-secret-sentinel",
    "npm-secret-sentinel",
    "url-secret-sentinel",
    "XXXXXXXX",
    "cross-chunk-suffix",
  ]) {
    expect(log).not.toContain(fragment);
  }
  expect(log).toContain(`stderrBytes: ${Buffer.byteLength(payload)}`);
  expect(log).toContain("stderrOverflow: true");
  expect(log).not.toContain("stderrTail:");
});

test("records production timeout after bounded termination", async () => {
  const { session } = fixture();
  const child = fakeChild();
  const sentinel = "timeout-stderr-sentinel";
  const spawnProcess = (() => {
    child.stderr.write(sentinel);
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  await expect(
    runFixture(session, { spawnProcess, timeoutMs: 20 }),
  ).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  const log = hostLog(session);
  expect(log).toContain("timedOut: true");
  expect(log).toContain("cancelled: false");
  expect(log).toContain("stderrBytes: " + Buffer.byteLength(sentinel));
  expect(log).not.toContain(sentinel);
});

test("keeps the timeout outcome when cancellation arrives during termination", async () => {
  const { session } = fixture();
  const controller = new AbortController();
  const child = fakeChild();
  child.kill = ((signal?: NodeJS.Signals) => {
    child.signalCode = signal ?? "SIGTERM";
    setTimeout(() => {
      child.emit("exit", null, child.signalCode);
      child.emit("close", null, child.signalCode);
    }, 100);
    return true;
  }) as ChildProcess["kill"];
  const spawnProcess = (() =>
    child as unknown as ChildProcess) as unknown as typeof spawn;
  const running = runFixture(session, {
    spawnProcess,
    timeoutMs: 20,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 40);

  await expect(running).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  const log = hostLog(session);
  expect(log).toContain("timedOut: true");
  expect(log).toContain("cancelled: false");
  expect(log).toContain("closeTimedOut: false");
});

test("waits for delayed stderr and counts it without persisting content", async () => {
  const { session } = fixture();
  const child = fakeChild();
  const sentinel = "delayed-final-stderr-sentinel";
  const spawnProcess = (() => {
    queueMicrotask(() => {
      child.exitCode = 1;
      child.emit("exit", 1, null);
      setTimeout(() => {
        child.stderr.write(sentinel);
        child.emit("close", 1, null);
      }, 20);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  await expect(runFixture(session, { spawnProcess })).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  const log = hostLog(session);
  expect(log).toContain(`stderrBytes: ${Buffer.byteLength(sentinel)}`);
  expect(log).toContain("closeTimedOut: false");
  expect(log).not.toContain(sentinel);
});

test("exit without close resolves at the 250 ms close grace", async () => {
  const { session } = fixture();
  const child = fakeChild();
  const spawnProcess = (() => {
    queueMicrotask(() => {
      child.exitCode = 1;
      child.emit("exit", 1, null);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  const started = performance.now();

  await expect(
    runFixture(session, { spawnProcess, timeoutMs: 5_000 }),
  ).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  expect(performance.now() - started).toBeLessThan(1_500);
  const log = hostLog(session);
  expect(log).toContain("timedOut: false");
  expect(log).toContain("closeTimedOut: true");
});

test("records cancellation before cleanup even when terminate fails", async () => {
  const { session } = fixture();
  const controller = new AbortController();
  const child = fakeChild();
  child.kill = (() => {
    throw new Error("terminate failed");
  }) as ChildProcess["kill"];
  const spawnProcess = (() => {
    setTimeout(() => child.emit("close", null, null), 50);
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  const running = runFixture(session, {
    spawnProcess,
    timeoutMs: 5_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 10);

  await expect(running).rejects.toMatchObject({
    code: "CANCELLED",
    message: "Agent run was cancelled",
  });
  const log = hostLog(session);
  expect(log).toContain("cancelled: true");
  expect(log).toContain("timedOut: false");
  expect(log).not.toContain("terminate failed");
});

test("stdio error is structured and stderr content remains absent", async () => {
  const { session } = fixture();
  const child = fakeChild();
  const sentinel = "stdio-error-sentinel";
  const spawnProcess = (() => {
    queueMicrotask(() => {
      child.stderr.write(sentinel);
      child.stderr.emit("error", new Error("stdio failed"));
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  await expect(runFixture(session, { spawnProcess })).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  const log = hostLog(session);
  expect(log).toContain("stdioError: true");
  expect(log).toContain(`stderrBytes: ${Buffer.byteLength(sentinel)}`);
  expect(log).not.toContain(sentinel);
});

test("backfills closeTimedOut on cancellation after exit without close", async () => {
  const { session } = fixture();
  const controller = new AbortController();
  const child = fakeChild();
  const spawnProcess = (() => {
    queueMicrotask(() => {
      child.exitCode = 1;
      child.emit("exit", 1, null);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  const running = runFixture(session, {
    spawnProcess,
    timeoutMs: 5_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 20);

  await expect(running).rejects.toMatchObject({
    code: "CANCELLED",
    message: "Agent run was cancelled",
  });
  const log = hostLog(session);
  expect(log).toContain("cancelled: true");
  expect(log).toContain("timedOut: false");
  expect(log).toContain("closeTimedOut: true");
});

test("backfills closeTimedOut on timeout after exit without close", async () => {
  const { session } = fixture();
  const child = fakeChild();
  const spawnProcess = (() => {
    queueMicrotask(() => {
      child.exitCode = 1;
      child.emit("exit", 1, null);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  await expect(
    runFixture(session, { spawnProcess, timeoutMs: 20 }),
  ).rejects.toMatchObject({
    code: "INSTALL_ERROR",
    message: "Managed CLI installation failed",
  });
  const log = hostLog(session);
  expect(log).toContain("timedOut: true");
  expect(log).toContain("cancelled: false");
  expect(log).toContain("closeTimedOut: true");
});

test("real child with two failed signals cannot keep the worker alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "managed-real-child-"));
  roots.push(root);
  const workerPath = join(root, "worker.ts");
  const pidFile = join(root, "child.pid");
  writeFileSync(
    workerPath,
    `
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { runHostProcess } = await import(${JSON.stringify(MANAGED_MODULE)});
const { createDiagnosticSession } = await import(${JSON.stringify(SESSION_MODULE)});
const root = mkdtempSync(join(tmpdir(), "managed-real-child-worker-"));
const session = createDiagnosticSession({
  runnerTempRoot: join(root, "diagnostics"),
  backend: "codex",
});
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
  stdio: ["ignore", "ignore", "pipe"],
});
if (!child.pid) throw new Error("child has no pid");
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
let signalCount = 0;
child.kill = ((_signal) => {
  signalCount += 1;
  throw new Error("signal failed");
});
const controller = new AbortController();
const running = runHostProcess("ignored", [], {
  cwd: root,
  env: {},
  signal: controller.signal,
  timeoutMs: 5000,
  failureMessage: "Managed CLI installation failed",
  phase: "install",
  operation: "real child cancel fixture",
  diagnosticSession: session,
  spawnProcess: () => child,
});
setTimeout(() => controller.abort(), 20);
let errorCode;
try {
  await running;
} catch (error) {
  errorCode = error && typeof error === "object" ? error.code : undefined;
}
if (errorCode !== "CANCELLED") throw new Error("expected CANCELLED, got " + errorCode);
if (signalCount !== 2) throw new Error("expected two failed signals, got " + signalCount);
const log = readFileSync(join(session.directory, "host.log"), "utf8");
if (!log.includes("cancelled: true")) throw new Error("missing cancelled diagnostic");
`,
  );
  const worker = Bun.spawn([process.execPath, "test", workerPath], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolveTimeout) => {
    timeout = setTimeout(() => resolveTimeout("timeout"), 8_000);
  });
  const stdoutPromise = new Response(worker.stdout).text();
  const stderrPromise = new Response(worker.stderr).text();
  let childPid: number | undefined;
  try {
    const outcome = await Promise.race([worker.exited, timedOut]);
    try {
      childPid = Number(readFileSync(pidFile, "utf8"));
    } catch {
      // The worker may fail before it records the fixture child PID.
    }
    if (outcome === "timeout") {
      worker.kill("SIGKILL");
      await worker.exited.catch(() => {});
    }
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    if (outcome === "timeout") {
      throw new Error(
        `worker remained alive after cancel cleanup\n${stdout}\n${stderr}`,
      );
    }
    if (outcome !== 0) {
      throw new Error(`worker failed (${outcome})\n${stdout}\n${stderr}`);
    }
  } finally {
    clearTimeout(timeout);
    if (worker.exitCode === null) {
      worker.kill("SIGKILL");
      await worker.exited.catch(() => {});
    }
    if (childPid !== undefined) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // The child may already have exited.
      }
    }
  }
});
