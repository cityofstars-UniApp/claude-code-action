/**
 * Codex SDK composition tests.
 *
 * The registry gate (`createCodexBackend().prepare()`) stays fail-closed and is
 * exercised in `codex-adapter.test.ts`; nothing here reopens production. These
 * tests drive the shared host-internal composition (`prepareCodexExecution()` +
 * `executeCodex()`) instead:
 *
 *  - the real pinned `@openai/codex-sdk` public API against a fake CLI for a
 *    success path, a `turn.completed`-then-exit-3 path and cancellation;
 *  - the lifecycle convergence that the adapter cannot rely on a public
 *    close/PID/exit observation for:
 *      * an SDK event iterator that ignores the abort signal must not let
 *        cleanup delete a possibly-live CLI's CODEX_HOME/credentials, and the
 *        critical registration must report an unverified (bounded) exit;
 *      * a cleanup drained while `mkdtemp` is still in flight must join the
 *        late allocation and remove the directory instead of leaking it.
 *
 * No real CLI, model or network is used. The fake CLI records its own PID and
 * self-stops at 30s behind a marker so a self-stop can never be mistaken for
 * cancellation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  access,
  copyFile,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prepareCodexExecution } from "../src/backends/codex/adapter";
import {
  executeCodex,
  type CodexSdkModule,
  type CodexSdkOptionsLike,
  type CodexThreadLike,
} from "../src/backends/codex/execution";
import { BACKEND_CANDIDATES } from "../src/backends/registry";
import { createAgentRunner } from "../src/run-agent";
import {
  createTrustedHostContext,
  parseBackendEvent,
  type AgentBackend,
  type AgentRunRequest,
  type BackendContext,
  type BackendEvent,
} from "../src/contracts";
import { createCleanupRegistry } from "../src/runtime/cleanup";

const roots: string[] = [];
const helperPids = new Set<number>();

afterEach(async () => {
  for (const pid of helperPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    helperPids.delete(pid);
  }
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const CODEX_CLI_VERSION = BACKEND_CANDIDATES.codex.cliVersion;
const FIXTURE_DIR = join(import.meta.dir, "fixtures", "codex-sdk-composition");

/** Real Node.js used as the fixed native entry for the fake CLI. */
const NODE_RUNTIME = Bun.which("node");
// Without a Node.js binary there is no native entry the real SDK can spawn for
// the fake CLI. That is an explicit environment limitation, not a production
// qualification, so these cases skip rather than waiting on a spawn that can
// never succeed.
const nodeTest = test.skipIf(NODE_RUNTIME === null);

const SYSTEM_ENV: Readonly<Record<string, string | undefined>> = {
  SystemRoot: process.env.SystemRoot,
  ComSpec: process.env.ComSpec,
  WINDIR: process.env.WINDIR,
};

/* --------------------------------------------------------------------------
 * helpers
 * ------------------------------------------------------------------------ */

async function createRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function hostFor(root: string) {
  return createTrustedHostContext(
    {
      target: "windows-local",
      approvedWorkspaceRoots: [root],
      approvedTempRoots: [root],
      requiredControls: [],
      enforcedNativeDenyRules: {},
      protectedMcpServerIds: [],
      trustedConfigPaths: [],
      toolEnvGrants: ["CODEX_API_KEY"],
      verifiedExternalControls: [],
    },
    [],
  );
}

/** Writes an offline native executable placeholder (never executed). */
async function writeNativePlaceholder(root: string): Promise<string> {
  const executablePath = join(
    root,
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  await writeFile(executablePath, "MZoffline-codex-binary");
  return executablePath;
}

async function makeRequest(
  root: string,
  executablePath: string,
): Promise<AgentRunRequest> {
  const requestFile = join(root, "request.txt");
  await writeFile(requestFile, "composition request");
  return {
    backend: "codex",
    cwd: root,
    prompt: { requestFile },
    installation: {
      policy: "preinstalled",
      version: CODEX_CLI_VERSION,
      executablePath,
    },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "read-only", requiredControls: [] },
    backendOptions: {},
  };
}

interface Harness {
  root: string;
  executablePath: string;
  request: AgentRunRequest;
  context: BackendContext;
  controller: AbortController;
  events: BackendEvent[];
  cleanups: (() => void | Promise<void>)[];
  emit: (event: BackendEvent) => Promise<void>;
}

async function unitHarness(): Promise<Harness> {
  const root = await createRoot("codex-composition-unit-");
  const executablePath = await writeNativePlaceholder(root);
  const request = await makeRequest(root, executablePath);
  const controller = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const events: BackendEvent[] = [];
  const context: BackendContext = {
    runId: "codex-composition",
    runDir: root,
    signal: controller.signal,
    host: hostFor(root),
    registerCleanup(cleanup) {
      cleanups.push(cleanup);
    },
  };
  return {
    root,
    executablePath,
    request,
    context,
    controller,
    events,
    cleanups,
    emit: async (event) => {
      events.push(parseBackendEvent(event));
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const TURN_COMPLETED = {
  type: "turn.completed",
  usage: {
    input_tokens: 3,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 5,
    reasoning_output_tokens: 0,
  },
};

async function* eventsFrom(events: readonly unknown[]) {
  for (const event of events) yield event;
}

class FakeSdk {
  readonly constructorOptions: CodexSdkOptionsLike[] = [];
  constructed = 0;
}

function responsiveSdk(calls: FakeSdk): CodexSdkModule {
  return {
    Codex: class {
      constructor(options?: CodexSdkOptionsLike) {
        calls.constructed += 1;
        calls.constructorOptions.push(options ?? {});
      }
      startThread(): CodexThreadLike {
        return {
          id: null,
          async runStreamed() {
            return {
              events: eventsFrom([
                { type: "thread.started", thread_id: "thread-late" },
                { type: "turn.started" },
                {
                  type: "item.completed",
                  item: { id: "m", type: "agent_message", text: "late" },
                },
                TURN_COMPLETED,
              ]),
            };
          },
        };
      }
    },
  };
}

/** SDK iterator that never settles and ignores the turn AbortSignal. */
function nonResponsiveSdk(
  calls: FakeSdk,
  released: Promise<void>,
  onNext: () => void,
): CodexSdkModule {
  return {
    Codex: class {
      constructor(options?: CodexSdkOptionsLike) {
        calls.constructed += 1;
        calls.constructorOptions.push(options ?? {});
      }
      startThread(): CodexThreadLike {
        return {
          id: null,
          async runStreamed() {
            return {
              events: {
                [Symbol.asyncIterator]() {
                  return {
                    async next(): Promise<IteratorResult<unknown>> {
                      onNext();
                      await released;
                      return { done: true, value: undefined };
                    },
                  };
                },
              },
            };
          },
        };
      }
    },
  };
}

/* --------------------------------------------------------------------------
 * lifecycle convergence (fake SDK, no child process)
 * ------------------------------------------------------------------------ */

describe("Codex lifecycle convergence", () => {
  test("an iterator that ignores abort keeps a possibly-live config dir until a bounded critical cleanup reports it", async () => {
    const h = await unitHarness();
    const calls = new FakeSdk();
    let releaseNext!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    let nextStarted = false;
    const registry = createCleanupRegistry({ timeoutMs: 300 });
    const context: BackendContext = {
      ...h.context,
      registerCleanup: registry.register,
    };

    const run = executeCodex({
      request: h.request,
      context,
      sdk: nonResponsiveSdk(calls, released, () => {
        nextStarted = true;
      }),
      emit: h.emit,
    });

    await waitFor(() => nextStarted && calls.constructed === 1, "stream start");
    const configDir = calls.constructorOptions[0]?.env?.HOME;
    expect(configDir).toBeDefined();
    expect(configDir!.startsWith(join(h.root, "codex-isolated-"))).toBe(true);

    // The runner aborts the host signal and detaches; the stream never answers.
    h.controller.abort();
    expect(await settlesWithin(run, 80)).toBe(false);

    // Draining the critical cleanup is bounded and must report an unverified
    // exit rather than claim the directory was safely released.
    const cleanupErrors = await registry.drain();
    expect(
      cleanupErrors.some(
        (error) => error.critical && error.code === "CLEANUP_ERROR",
      ),
    ).toBe(true);

    // A live CLI could still be reading CODEX_HOME/credentials: the directory
    // must still exist, not be silently destroyed.
    await access(configDir!);

    // Only once the stream finally ends may cleanup remove it.
    releaseNext();
    const result = await run;
    expect(result.status).toBe("cancelled");
    expect(result.error?.code).toBe("CANCELLED");
    expect(result.exitCode).toBeUndefined();
    expect(result.error?.message).toContain("unverified");
    await waitFor(async () => {
      try {
        await access(configDir!);
        return false;
      } catch {
        return true;
      }
    }, "late config dir removal");
  });

  test("an in-flight allocation joined after cancellation is removed, not leaked", async () => {
    const h = await unitHarness();
    const calls = new FakeSdk();
    const registry = createCleanupRegistry({ timeoutMs: 2_000 });
    const context: BackendContext = {
      ...h.context,
      registerCleanup: registry.register,
    };

    // Hold the real allocation open: mkdtemp has already created the directory,
    // but `configDir` is still unassigned when cancellation arrives.
    let allocationCreated!: (dir: string) => void;
    const allocationCreatedPromise = new Promise<string>((resolve) => {
      allocationCreated = resolve;
    });
    let releaseAllocation!: () => void;
    const allocationReleased = new Promise<void>((resolve) => {
      releaseAllocation = resolve;
    });

    const run = executeCodex({
      request: h.request,
      context,
      sdk: responsiveSdk(calls),
      configDirAllocator: async (runDir) => {
        const dir = await mkdtemp(join(runDir, "codex-isolated-"));
        allocationCreated(dir);
        await allocationReleased;
        return dir;
      },
      emit: h.emit,
    });

    const inFlightDir = await allocationCreatedPromise;
    expect(calls.constructed).toBe(0);
    // The directory exists on disk but has not been handed to the adapter yet.
    await access(inFlightDir);

    // Cancel and drain exactly as the runner does while the allocation is in
    // flight, then let the allocation resolve.
    h.controller.abort();
    const drain = registry.drain();
    releaseAllocation();

    const result = await run;
    const cleanupErrors = await drain;

    expect(result.status).toBe("cancelled");
    expect(result.error?.code).toBe("CANCELLED");
    // The fake SDK was never reached: cancellation won before the child start.
    expect(calls.constructed).toBe(0);
    // Joining the in-flight allocation removed it rather than leaking it.
    await expect(access(inFlightDir)).rejects.toThrow();
    expect(
      (await readdir(h.root)).filter((name) =>
        name.startsWith("codex-isolated-"),
      ),
    ).toEqual([]);
    expect(cleanupErrors).toEqual([]);
  });
});

/* --------------------------------------------------------------------------
 * real SDK public API + fake CLI through the shared composition
 * ------------------------------------------------------------------------ */

describe("Codex real SDK + fake CLI composition", () => {
  interface CompositionHarness extends Harness {
    capture: string;
    system: Readonly<Record<string, string | undefined>>;
  }

  async function compositionHarness(): Promise<CompositionHarness> {
    const root = await createRoot("codex-composition-sdk-");
    // The pinned native entry is a real Node.js; the extensionless `exec`
    // script next to it is what Node actually runs from the inherited cwd.
    const executablePath = realpathSync(NODE_RUNTIME!);
    await copyFile(join(FIXTURE_DIR, "fake-cli.cjs"), join(root, "exec"));
    const request = await makeRequest(root, executablePath);
    const controller = new AbortController();
    const cleanups: (() => void | Promise<void>)[] = [];
    const events: BackendEvent[] = [];
    const context: BackendContext = {
      runId: "codex-composition",
      runDir: root,
      signal: controller.signal,
      host: hostFor(root),
      registerCleanup(cleanup) {
        cleanups.push(cleanup);
      },
    };
    return {
      root,
      capture: join(root, "capture"),
      executablePath,
      request,
      context,
      controller,
      events,
      cleanups,
      system: SYSTEM_ENV,
      emit: async (event) => {
        events.push(parseBackendEvent(event));
      },
    };
  }

  async function writeSpec(
    h: CompositionHarness,
    scenario: "success" | "exit-after-completed" | "hang",
  ): Promise<void> {
    await writeFile(
      join(h.root, "spec.json"),
      JSON.stringify({
        capture: h.capture,
        scenario,
        answer: "composition answer",
        threadId: "thread-fake-1",
      }),
    );
  }

  /**
   * Drives prepare+execute with the inherited cwd set to the fixture so Node
   * resolves the extensionless `exec` entry. Restored in `finally`.
   */
  async function compose<T>(
    h: CompositionHarness,
    body: () => Promise<T>,
  ): Promise<T> {
    const previous = process.cwd();
    process.chdir(h.root);
    try {
      return await body();
    } finally {
      process.chdir(previous);
    }
  }

  /**
   * Wraps the same shared `prepareCodexExecution()` as the runner's backend.
   * This does not reopen `createCodexBackend()`'s registry/process gate; it
   * exercises the host-internal composition through the real runner lifecycle
   * (one terminal outcome, artifact finalize, bounded cleanup drain).
   */
  function codexRunner(h: CompositionHarness) {
    const backend: AgentBackend = {
      id: "codex",
      prepare: (request, context) =>
        prepareCodexExecution(request, context, { system: h.system }),
    };
    return createAgentRunner({
      backend,
      artifactRoot: join(h.root, "artifacts"),
      abortGraceMs: 200,
      cleanupTimeoutMs: 2_500,
    });
  }

  nodeTest(
    "real SDK + fake CLI succeeds through the shared prepare and real runner",
    async () => {
      const h = await compositionHarness();
      await writeSpec(h, "success");

      const outcome = await compose(h, () =>
        codexRunner(h)(h.request, {
          host: h.context.host,
          signal: h.context.signal,
        }),
      );

      expect(outcome.status).toBe("success");
      expect(outcome.conclusion).toBe("success");
      expect(outcome.error).toBeUndefined();
      expect(outcome.exitCode).toBeUndefined();
      expect(outcome.session).toEqual({
        backend: "codex",
        id: "thread-fake-1",
      });
      expect(outcome.backendVersion).toBe(CODEX_CLI_VERSION);
      expect(outcome.sdkPackage).toBe("@openai/codex-sdk");
      expect(outcome.sdkVersion).toBe("0.172.0");
      expect(
        (outcome.cleanupErrors ?? []).some((error) => error.critical),
      ).toBe(false);

      // The persisted result records the same single terminal state.
      const persisted = await readJson<Record<string, unknown>>(
        outcome.artifacts.resultFile!,
      );
      expect(persisted).toMatchObject({
        status: "success",
        conclusion: "success",
        backend: "codex",
      });

      // The controlled replacement environment reached the child unchanged.
      // The runner owns the run directory, so the isolated config dir lives
      // under its artifact root rather than the request cwd.
      const env = await readJson<Record<string, string | null>>(
        `${h.capture}.env.json`,
      );
      expect(env.CODEX_HOME).toBeTruthy();
      expect(env.CODEX_HOME!).toContain("codex-isolated-");
      expect(env.CODEX_HOME!.startsWith(join(h.root, "artifacts"))).toBe(true);
      expect(env.PATH).toBe("");
      expect(env.GITHUB_TOKEN).toBeNull();
      expect(env.NODE_OPTIONS).toBeNull();
      expect(await readFile(`${h.capture}.prompt.txt`, "utf8")).toBe(
        "composition request",
      );

      // The isolated directory is gone after the runner finalized.
      await expect(access(env.CODEX_HOME!)).rejects.toThrow();
      const entries = await readdir(h.root);
      expect(
        entries.filter((name) => name.startsWith("codex-isolated-")),
      ).toEqual([]);
    },
  );

  nodeTest(
    "the shared prepare still reports a candidate, non-production descriptor",
    async () => {
      const h = await compositionHarness();
      const prepared = await prepareCodexExecution(h.request, h.context, {
        system: h.system,
      });
      expect(prepared.descriptor).toMatchObject({
        id: "codex",
        version: CODEX_CLI_VERSION,
        sdkPackage: "@openai/codex-sdk",
        sdkVersion: "0.172.0",
      });
      // Candidate only: the public API has no close/PID supervision.
      expect(prepared.descriptor.capabilities).toEqual(
        new Set(["sdk-managed-process", "no-public-close"]),
      );
    },
  );

  nodeTest(
    "a turn.completed followed by exit 3 is a backend failure through the real runner",
    async () => {
      const h = await compositionHarness();
      await writeSpec(h, "exit-after-completed");

      const outcome = await compose(h, () =>
        codexRunner(h)(h.request, {
          host: h.context.host,
          signal: h.context.signal,
        }),
      );

      // `terminalSeen` keeps the session but the late non-zero exit is
      // irreversible; the SDK exposes no exit code to forward.
      expect(outcome.status).toBe("failure");
      expect(outcome.conclusion).toBe("failure");
      expect(outcome.error?.code).toBe("BACKEND_ERROR");
      expect(outcome.exitCode).toBeUndefined();
      expect(outcome.session).toEqual({
        backend: "codex",
        id: "thread-fake-1",
      });
      expect(
        (outcome.cleanupErrors ?? []).some((error) => error.critical),
      ).toBe(false);

      const persisted = await readJson<Record<string, unknown>>(
        outcome.artifacts.resultFile!,
      );
      expect(persisted).toMatchObject({
        status: "failure",
        conclusion: "failure",
        error: { code: "BACKEND_ERROR" },
      });

      const env = await readJson<Record<string, string | null>>(
        `${h.capture}.env.json`,
      );
      await expect(access(env.CODEX_HOME!)).rejects.toThrow();
    },
  );

  nodeTest(
    "cancellation aborts the turn, the real child PID exits, and the config dir is released",
    async () => {
      const h = await compositionHarness();
      await writeSpec(h, "hang");

      let pid: number | undefined;
      try {
        const result = await compose(h, async () => {
          const prepared = await prepareCodexExecution(h.request, h.context, {
            system: h.system,
          });
          const run = prepared.execute(h.emit);

          await waitFor(async () => {
            try {
              const record = await readJson<{ pid: number }>(
                `${h.capture}.pid`,
              );
              pid = record.pid;
              return pidAlive(record.pid);
            } catch {
              return false;
            }
          }, "fake codex child pid");

          // The child really started before we cancel.
          expect(pidAlive(pid!)).toBe(true);
          h.controller.abort();
          return run;
        });

        expect(result.status).toBe("cancelled");
        expect(result.error?.code).toBe("CANCELLED");
        expect(result.exitCode).toBeUndefined();
        expect(result.error?.message).toContain("unverified");

        // PID check, not a heartbeat: the SDK killed the real child...
        await waitFor(() => !pidAlive(pid!), "child exit");
        // ...and it was not the fixture's own 30s hard stop.
        await expect(access(`${h.capture}.safety-exit`)).rejects.toThrow();

        // The isolated config directory is released after the child is gone.
        expect(
          (await readdir(h.root)).filter((name) =>
            name.startsWith("codex-isolated-"),
          ),
        ).toEqual([]);
      } finally {
        if (pid !== undefined) helperPids.add(pid);
      }
    },
  );
});
