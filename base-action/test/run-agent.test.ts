import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fsPromises from "fs/promises";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { isAbsolute, join } from "path";
import { createArtifactWriter } from "../src/artifacts/writer";
import { createTrustedHostContext } from "../src/contracts";
import type {
  AgentBackend,
  AgentRunRequest,
  BackendContext,
  BackendDescriptor,
  BackendExecutionResult,
  PreparedBackend,
  TrustedHostContext,
} from "../src/contracts";
import { createAgentRunner, runAgent } from "../src/run-agent";
import type { AgentRunnerDependencies } from "../src/run-agent";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const descriptor: BackendDescriptor = {
  id: "claude",
  version: "fake-1",
  sdkPackage: "fake-sdk",
  sdkVersion: "1.0.0",
  platform: "win32",
  architecture: "x64",
  capabilities: new Set(["structured-output"]),
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-run-test-"));
  roots.push(root);
  const requestFile = join(root, "prompt.txt");
  writeFileSync(requestFile, "fake prompt");
  const host = createTrustedHostContext({
    target: "windows-local",
    approvedWorkspaceRoots: [root],
    approvedTempRoots: [root],
    requiredControls: [],
    enforcedNativeDenyRules: {},
    protectedMcpServerIds: [],
    trustedConfigPaths: [],
    toolEnvGrants: [],
    verifiedExternalControls: [],
  });
  const request: AgentRunRequest = {
    backend: "claude",
    cwd: root,
    prompt: { requestFile },
    installation: { policy: "preinstalled" },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "workspace-write", requiredControls: [] },
    backendOptions: {},
  };
  return { root, host, request };
}

function fakeBackend(
  prepare: AgentBackend["prepare"] = async () => ({
    descriptor,
    execute: async () => ({ status: "success", finalText: "done" }),
  }),
): AgentBackend {
  return { id: "claude", prepare };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function writerSpy(
  overrides: Partial<ReturnType<typeof createArtifactWriter>> = {},
) {
  let finalizations = 0;
  let starts = 0;
  const factory: typeof createArtifactWriter = (options) => {
    const writer = createArtifactWriter(options);
    return {
      ...writer,
      runId: writer.runId,
      runDir: writer.runDir,
      eventsFile: writer.eventsFile,
      resultFile: writer.resultFile,
      nativeFile: writer.nativeFile,
      effectiveConfigFile: writer.effectiveConfigFile,
      runMetaFile: writer.runMetaFile,
      start: async (info) => {
        starts++;
        await writer.start(info);
      },
      appendBackendEvent: writer.appendBackendEvent.bind(writer),
      appendNative: writer.appendNative.bind(writer),
      writeEffectiveConfig: writer.writeEffectiveConfig.bind(writer),
      finalize: async (outcome) => {
        finalizations++;
        return writer.finalize(outcome);
      },
      readResult: writer.readResult.bind(writer),
      readEvents: writer.readEvents.bind(writer),
      ...overrides,
    };
  };
  return {
    factory,
    get finalizations() {
      return finalizations;
    },
    get starts() {
      return starts;
    },
  };
}

function runner(
  backend: AgentBackend,
  dependencies: Omit<AgentRunnerDependencies, "backend"> = {},
) {
  return createAgentRunner({
    backend,
    abortGraceMs: 5,
    cleanupTimeoutMs: 30,
    ...dependencies,
  });
}

describe("createAgentRunner", () => {
  test("default Claude entry persists candidate profile rejection without any CLI setup", async () => {
    const { host, request } = fixture();
    // No executable, credentials, SDK injection, or CLI fixture: candidate
    // qualification must reject before any of these resources are needed.
    const outcome = await runAgent(request, { host });
    expect(outcome.status).toBe("failure");
    expect(outcome.error?.code).toBe("UNSUPPORTED_POLICY");
    expect(
      JSON.parse(readFileSync(outcome.artifacts.resultFile!, "utf8")),
    ).toMatchObject({
      runId: outcome.runId,
      status: "failure",
      error: { code: "UNSUPPORTED_POLICY" },
    });
  });

  test.each(["codex", "codebuddy"] as const)(
    "default entry explicitly rejects %s",
    async (backend) => {
      const { host, request } = fixture();
      const outcome = await runAgent({ ...request, backend }, { host });
      expect(outcome.error?.code).toBe(
        backend === "codex" ? "UNSUPPORTED_POLICY" : "UNSUPPORTED_CAPABILITY",
      );
      expect(outcome.backend).toBe(backend);
      expect(
        JSON.parse(readFileSync(outcome.artifacts.resultFile!, "utf8"))
          .conclusion,
      ).toBe("failure");
    },
  );

  test("native capture is rejected before prepare and leaves a failure result", async () => {
    const { host, request } = fixture();
    let prepared = false;
    const outcome = await runner(
      fakeBackend(async () => {
        prepared = true;
        throw new Error("not reached");
      }),
    )({ ...request, captureNativeOutput: true }, { host });
    expect(prepared).toBe(false);
    expect(outcome.error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect(outcome.artifacts.nativeFile).toBeUndefined();
    expect(
      JSON.parse(readFileSync(outcome.artifacts.resultFile!, "utf8")).status,
    ).toBe("failure");
  });

  test.each(["success", "cancelled", "timed_out"] as const)(
    "normalizes backend %s with mismatched error without losing terminal state",
    async (status) => {
      const { host, request } = fixture();
      const outcome = await runner(
        fakeBackend(async () => ({
          descriptor,
          execute: async () => ({
            status,
            error: { code: "AUTH_ERROR", message: "private" },
          }),
        })),
      )(request, { host });
      expect(outcome.status).toBe(status === "success" ? "failure" : status);
      expect(outcome.error?.code).toBe(
        status === "success" ? "PROTOCOL_ERROR" : "AUTH_ERROR",
      );
      expect(outcome.conclusion).toBe("failure");
    },
  );

  test("freezes host cancellation and deadline before a delayed finalize starts", async () => {
    const { host, request } = fixture();
    const controller = new AbortController();
    const committing = deferred<void>();
    const releaseCommit = deferred<void>();
    let signal!: AbortSignal;
    let aborts = 0;
    let finalizations = 0;
    const writerFactory: typeof createArtifactWriter = (options) => {
      const writer = writerSpy().factory(options);
      const finalize = writer.finalize;
      writer.finalize = async (outcome) => {
        finalizations++;
        committing.resolve();
        await releaseCommit.promise;
        return finalize(outcome);
      };
      return writer;
    };
    const running = runner(
      fakeBackend(async (_request, context) => {
        signal = context.signal;
        signal.addEventListener("abort", () => {
          aborts++;
        });
        return { descriptor, execute: async () => ({ status: "success" }) };
      }),
      { writerFactory },
    )({ ...request, timeoutSeconds: 1 }, { host, signal: controller.signal });
    await committing.promise;
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 1050));
    expect(signal.aborted).toBe(false);
    expect(aborts).toBe(0);
    releaseCommit.resolve();
    expect((await running).status).toBe("success");
    expect(finalizations).toBe(1);
  });

  test("default root accepts independently approved temp and its canonical parent", async () => {
    const { root, host, request } = fixture();
    const outside = fixture().root;
    const externalHost = createTrustedHostContext({
      ...host.policy,
      approvedTempRoots: [outside],
    });
    const spy = writerSpy();
    const external = await runner(fakeBackend(), {
      writerFactory: spy.factory,
    })(request, { host: externalHost });
    expect(external.status).toBe("success");
    expect(isAbsolute(external.artifacts.resultFile!)).toBe(true);
    expect(external.artifacts.resultFile).toStartWith(
      join(outside, "agent-runs"),
    );
    const parent = join(root, "temp-link");
    symlinkSync(
      outside,
      parent,
      process.platform === "win32" ? "junction" : "dir",
    );
    const linkedHost = createTrustedHostContext({
      ...host.policy,
      approvedTempRoots: [parent],
    });
    const linked = await runner(fakeBackend(), { writerFactory: spy.factory })(
      request,
      { host: linkedHost },
    );
    expect(linked.status).toBe("success");
    expect(linked.artifacts.resultFile).toStartWith(
      join(outside, "agent-runs"),
    );
    symlinkSync(
      outside,
      join(root, "agent-runs"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      runner(fakeBackend(), { writerFactory: spy.factory })(request, { host }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(spy.starts).toBe(2);
    const injected = await runner(fakeBackend(), {
      artifactRoot: join(outside, "host-owned"),
    })(request, { host });
    expect(injected.status).toBe("success");
  });

  test("default root permits a real nested approved temp directory and rejects relative injection", async () => {
    const { root, host, request } = fixture();
    const temp = join(root, "temp");
    mkdirSync(temp);
    const nestedHost = createTrustedHostContext({
      ...host.policy,
      approvedTempRoots: [temp],
    });
    const outcome = await runner(fakeBackend())(request, { host: nestedHost });
    expect(outcome.artifacts.resultFile).toStartWith(join(temp, "agent-runs"));
    await expect(
      runner(fakeBackend(), { artifactRoot: "relative" })(request, { host }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  test("pre-aborted default root performs no filesystem preflight or writer mutation", async () => {
    const { root, host, request } = fixture();
    const controller = new AbortController();
    controller.abort("private reason");
    const realpath = spyOn(fsPromises, "realpath");
    const addListener = spyOn(controller.signal, "addEventListener");
    const spy = writerSpy();
    try {
      await expect(
        runner(fakeBackend(), { writerFactory: spy.factory })(request, {
          host,
          signal: controller.signal,
        }),
      ).rejects.toEqual({
        code: "CANCELLED",
        message: "Agent run was cancelled",
      });
      expect(realpath).not.toHaveBeenCalled();
      expect(addListener).not.toHaveBeenCalled();
      expect(existsSync(join(root, "agent-runs"))).toBe(false);
      expect(spy.starts).toBe(0);
      expect(spy.finalizations).toBe(0);
    } finally {
      realpath.mockRestore();
      addListener.mockRestore();
    }
  });

  test.each(["resolve", "reject"] as const)(
    "cancels hanging default-root realpath without waiting and observes late %s",
    async (completion) => {
      const { root, host, request } = fixture();
      const controller = new AbortController();
      const entered = deferred<void>();
      const native = deferred<string>();
      const realpath = spyOn(fsPromises, "realpath").mockImplementation(
        (async () => {
          entered.resolve();
          return native.promise;
        }) as unknown as typeof fsPromises.realpath,
      );
      const addListener = spyOn(controller.signal, "addEventListener");
      const removeListener = spyOn(controller.signal, "removeEventListener");
      const spy = writerSpy();
      try {
        const running = runner(fakeBackend(), {
          artifactRootTimeoutMs: 60_000,
          writerFactory: spy.factory,
        })(request, { host, signal: controller.signal });
        await entered.promise;
        controller.abort("private reason");
        await expect(running).rejects.toEqual({
          code: "CANCELLED",
          message: "Agent run was cancelled",
        });
        expect(addListener).toHaveBeenCalledTimes(1);
        expect(removeListener).toHaveBeenCalledWith(
          "abort",
          addListener.mock.calls[0]![1],
        );
        if (completion === "resolve") native.resolve(root);
        else native.reject(new Error("private native I/O failure"));
        await native.promise.catch(() => {});
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(realpath).toHaveBeenCalledTimes(1);
        expect(existsSync(join(root, "agent-runs"))).toBe(false);
        expect(spy.starts).toBe(0);
        expect(spy.finalizations).toBe(0);
      } finally {
        native.resolve(root);
        realpath.mockRestore();
        addListener.mockRestore();
        removeListener.mockRestore();
      }
    },
    1_000,
  );

  test("default-root timeout removes its listener and blocks late filesystem mutations", async () => {
    const { root, host, request } = fixture();
    const controller = new AbortController();
    const native = deferred<string>();
    const realpath = spyOn(fsPromises, "realpath").mockImplementation(
      (() => native.promise) as unknown as typeof fsPromises.realpath,
    );
    const addListener = spyOn(controller.signal, "addEventListener");
    const removeListener = spyOn(controller.signal, "removeEventListener");
    try {
      await expect(
        runner(fakeBackend(), { artifactRootTimeoutMs: 5 })(request, {
          host,
          signal: controller.signal,
        }),
      ).rejects.toEqual({ code: "TIMEOUT", message: "Agent run timed out" });
      expect(removeListener).toHaveBeenCalledWith(
        "abort",
        addListener.mock.calls[0]![1],
      );
      native.resolve(root);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(realpath).toHaveBeenCalledTimes(1);
      expect(existsSync(join(root, "agent-runs"))).toBe(false);
    } finally {
      native.resolve(root);
      realpath.mockRestore();
      addListener.mockRestore();
      removeListener.mockRestore();
    }
  });

  test("default-root cancellation at stat completion prevents mkdir and outranks invalid input", async () => {
    const { root, host, request } = fixture();
    const controller = new AbortController();
    const originalStat = fsPromises.stat;
    const stat = spyOn(fsPromises, "stat").mockImplementation((async (
      path: Parameters<typeof fsPromises.stat>[0],
    ) => {
      const info = await originalStat(path);
      controller.abort();
      return info;
    }) as typeof fsPromises.stat);
    const spy = writerSpy();
    try {
      await expect(
        runner(fakeBackend(), { writerFactory: spy.factory })(request, {
          host,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ code: "CANCELLED" });
      expect(existsSync(join(root, "agent-runs"))).toBe(false);
      expect(spy.starts).toBe(0);
    } finally {
      stat.mockRestore();
    }
  });

  test("late critical cleanup during drain converges before a single finalization", async () => {
    const { host, request } = fixture();
    const spy = writerSpy();
    const outcome = await runner(
      fakeBackend(async (_request, context) => {
        context.registerCleanup(
          () => {
            context.registerCleanup(
              async () => {
                await new Promise((resolve) => setTimeout(resolve, 5));
                throw new Error("private cleanup");
              },
              { critical: true, timeoutMs: 20 },
            );
          },
          { critical: false, timeoutMs: 20 },
        );
        return { descriptor, execute: async () => ({ status: "success" }) };
      }),
      { writerFactory: spy.factory },
    )(request, { host });
    expect(outcome.error?.code).toBe("CLEANUP_ERROR");
    expect(outcome.cleanupErrors).toHaveLength(1);
    expect(spy.finalizations).toBe(1);
  });

  test.each(["prepare", "execute"] as const)(
    "detached %s late cleanup joins an active drain and finalizes once",
    async (stage) => {
      const { host, request } = fixture();
      const entered = deferred<BackendContext>();
      const draining = deferred<void>();
      const release = deferred<void>();
      const controller = new AbortController();
      const spy = writerSpy();
      const pending = runner(
        fakeBackend(async (_request, context) => {
          context.registerCleanup(
            async () => {
              draining.resolve();
              await release.promise;
            },
            { critical: false, timeoutMs: 200 },
          );
          if (stage === "prepare") {
            entered.resolve(context);
            return new Promise(() => {});
          }
          return {
            descriptor,
            execute: async () => {
              entered.resolve(context);
              return new Promise(() => {});
            },
          };
        }),
        { cleanupTimeoutMs: 300, writerFactory: spy.factory },
      )(request, { host, signal: controller.signal });
      const context = await entered.promise;
      controller.abort();
      await draining.promise;
      context.registerCleanup(
        async () => {
          throw new Error("late private cleanup");
        },
        { critical: true, timeoutMs: 100 },
      );
      release.resolve();
      const outcome = await pending;
      expect(outcome.status).toBe("cancelled");
      expect(outcome.cleanupErrors).toEqual([
        {
          code: "CLEANUP_ERROR",
          message: "Resource cleanup failed",
          critical: true,
        },
      ]);
      expect(outcome.warnings?.[0]).toContain("late cleanup");
      expect(spy.finalizations).toBe(1);
    },
  );

  test("retains observed session if persisting its event fails", async () => {
    const { host, request } = fixture();
    const spy = writerSpy({
      appendBackendEvent: async () => {
        throw new Error("disk failed");
      },
    });
    const outcome = await runner(
      fakeBackend(async () => ({
        descriptor,
        execute: async (emit) => {
          await emit({
            kind: "session.started",
            data: { session: { backend: "claude", id: "observed-only" } },
          });
          return { status: "success" };
        },
      })),
      { writerFactory: spy.factory },
    )(request, { host });
    expect(outcome.session?.id).toBe("observed-only");
    expect(outcome.warnings).toContain(
      "Session was observed but its event could not be persisted",
    );
    expect(outcome.error?.code).toBe("ARTIFACT_WRITE_ERROR");
    expect(readFileSync(outcome.artifacts.eventsFile!, "utf8")).not.toContain(
      "session.started",
    );
    expect(spy.finalizations).toBe(1);
  });
  test("writes this run's events/config/result and drains before a single finalization", async () => {
    const { request, host, root } = fixture();
    const order: number[] = [];
    const spy = writerSpy();
    const run = runner(
      fakeBackend(async (_request, context) => {
        expect(context.host).toBe(host);
        expect(context.runDir).toStartWith(join(root, "agent-runs"));
        context.registerCleanup(
          () => {
            order.push(1);
          },
          { critical: true, timeoutMs: 20 },
        );
        context.registerCleanup(
          () => {
            order.push(2);
          },
          { critical: true, timeoutMs: 20 },
        );
        return {
          descriptor,
          execute: async (emit) => {
            await emit({
              kind: "session.started",
              data: { session: { backend: "claude", id: "session-1" } },
            });
            await emit({
              kind: "message",
              data: { role: "assistant", text: "hello" },
            });
            return { status: "success", structuredOutput: false };
          },
        };
      }),
      { writerFactory: spy.factory },
    );
    const outcome = await run(request, { host });
    expect(outcome.status).toBe("success");
    expect(outcome.session?.id).toBe("session-1");
    expect(outcome.structuredOutput).toBe(false);
    expect(order).toEqual([2, 1]);
    expect(spy.finalizations).toBe(1);
    const events = readFileSync(outcome.artifacts.eventsFile!, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.map((event) => event.kind)).toEqual([
      "run.started",
      "session.started",
      "message",
      "run.finished",
    ]);
    expect(
      JSON.parse(readFileSync(outcome.artifacts.resultFile!, "utf8")),
    ).toMatchObject({ status: "success", runId: outcome.runId });
    const config = JSON.parse(
      readFileSync(
        join(root, "agent-runs", outcome.runId, "effective-config.json"),
        "utf8",
      ),
    );
    expect(config.versions.backendVersion).toBe("fake-1");
    expect(config.capabilities).toEqual(["structured-output"]);
  });

  test("invalid raw input still finalizes a failure with current run artifacts", async () => {
    const { request, host } = fixture();
    let prepared = false;
    const spy = writerSpy();
    const outcome = await runner(
      fakeBackend(async () => {
        prepared = true;
        throw new Error("never");
      }),
      { writerFactory: spy.factory },
    )({ ...request, artifactRoot: "untrusted" } as AgentRunRequest, { host });
    expect(prepared).toBe(false);
    expect(outcome.error?.code).toBe("INVALID_INPUT");
    expect(outcome.artifacts.resultFile).toContain(outcome.runId);
    expect(spy.finalizations).toBe(1);
  });

  test("rejects forged host identity before writer or backend use", async () => {
    const { host, request } = fixture();
    const spy = writerSpy();
    await expect(
      runner(fakeBackend(), { writerFactory: spy.factory })(request, {
        host: { ...host } as TrustedHostContext,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(spy.starts).toBe(0);
  });

  test("host path checks and malformed schema fail before prepare", async () => {
    const { host, request, root } = fixture();
    let prepared = 0;
    const run = runner(
      fakeBackend(async () => {
        prepared++;
        throw new Error("not reached");
      }),
    );
    const missing = await run(
      { ...request, prompt: { requestFile: join(root, "missing") } },
      { host },
    );
    expect(missing.error?.code).toBe("INVALID_INPUT");
    const schemaFile = join(root, "schema.json");
    writeFileSync(schemaFile, "broken secret schema");
    const malformed = await run(
      { ...request, outputSchemaFile: schemaFile },
      { host },
    );
    expect(malformed.error?.code).toBe("INVALID_INPUT");
    writeFileSync(schemaFile, JSON.stringify({ $async: true, type: "object" }));
    const unsupported = await run(
      { ...request, outputSchemaFile: schemaFile },
      { host },
    );
    expect(unsupported.error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect(prepared).toBe(0);
  });

  test.each([false, 0, null])(
    "schema validation preserves present %j",
    async (value) => {
      const { host, request, root } = fixture();
      const schemaFile = join(root, "schema.json");
      writeFileSync(schemaFile, JSON.stringify({ const: value }));
      const outcome = await runner(
        fakeBackend(async () => ({
          descriptor,
          execute: async () => ({ status: "success", structuredOutput: value }),
        })),
      )({ ...request, outputSchemaFile: schemaFile }, { host });
      expect(outcome.status).toBe("success");
      expect(outcome.structuredOutput).toBe(value);
    },
  );

  test.each([{}, { structuredOutput: "wrong" }])(
    "missing or mismatched structured output fails",
    async (extra) => {
      const { host, request, root } = fixture();
      const schemaFile = join(root, "schema.json");
      writeFileSync(schemaFile, JSON.stringify({ type: "boolean" }));
      const outcome = await runner(
        fakeBackend(async () => ({
          descriptor,
          execute: async () => ({ status: "success", ...extra }),
        })),
      )({ ...request, outputSchemaFile: schemaFile }, { host });
      expect(outcome.error?.code).toBe("SCHEMA_VALIDATION_ERROR");
    },
  );

  test.each([
    "AUTH_ERROR",
    "INSTALL_ERROR",
    "UNSUPPORTED_VERSION",
    "UNSUPPORTED_POLICY",
    "UNSUPPORTED_CAPABILITY",
    "PROTOCOL_ERROR",
    "BACKEND_ERROR",
    "ADAPTER_ERROR",
  ] as const)(
    "classifies %s without leaking messages or causes",
    async (code) => {
      const { host, request } = fixture();
      const outcome = await runner(
        fakeBackend(async () => {
          throw Object.assign(new Error("sk-secret"), {
            code,
            cause: "private",
          });
        }),
      )(request, { host });
      expect(outcome.error?.code).toBe(code);
      expect(JSON.stringify(outcome)).not.toContain("sk-secret");
      expect(outcome.error).not.toHaveProperty("cause");
    },
  );

  test("unexpected adapter failures retain emitted session", async () => {
    const { host, request } = fixture();
    const prepareFailed = await runner(
      fakeBackend(async () => {
        throw new Error("private");
      }),
    )(request, { host });
    expect(prepareFailed.error?.code).toBe("ADAPTER_ERROR");
    const outcome = await runner(
      fakeBackend(async () => ({
        descriptor,
        execute: async (emit) => {
          await emit({
            kind: "session.started",
            data: { session: { backend: "claude", id: "partial" } },
          });
          throw new Error("private");
        },
      })),
    )(request, { host });
    expect(outcome.error?.code).toBe("ADAPTER_ERROR");
    expect(outcome.session?.id).toBe("partial");
  });

  test.each([
    { ...descriptor, id: "codex" },
    { ...descriptor, version: "" },
    { ...descriptor, version: "bad\nversion" },
    { ...descriptor, capabilities: ["bad"] },
    { ...descriptor, capabilities: new Set(["invalid capability"]) },
    {
      ...descriptor,
      capabilities: new Set(
        Array.from({ length: 257 }, (_, index) => `c${index}`),
      ),
    },
  ])("rejects malformed descriptor before execution", async (invalid) => {
    const { host, request } = fixture();
    let executed = false;
    const outcome = await runner(
      fakeBackend(async () => ({
        descriptor: invalid as BackendDescriptor,
        execute: async () => {
          executed = true;
          return { status: "success" };
        },
      })),
    )(request, { host });
    expect(outcome.error?.code).toBe("ADAPTER_ERROR");
    expect(executed).toBe(false);
  });

  test("critical cleanup downgrades success; noncritical failure preserves success", async () => {
    const { host, request } = fixture();
    for (const critical of [true, false]) {
      const outcome = await runner(
        fakeBackend(async (_request, context) => {
          context.registerCleanup(
            () => {
              throw new Error("private");
            },
            { critical, timeoutMs: 10 },
          );
          return { descriptor, execute: async () => ({ status: "success" }) };
        }),
      )(request, { host });
      expect(outcome.status).toBe(critical ? "failure" : "success");
      expect(outcome.cleanupErrors?.[0]?.critical).toBe(critical);
    }
  });

  test("earlier execution failure survives critical cleanup failure", async () => {
    const { host, request } = fixture();
    const outcome = await runner(
      fakeBackend(async (_request, context) => {
        context.registerCleanup(
          () => {
            throw new Error("private cleanup");
          },
          { critical: true, timeoutMs: 10 },
        );
        return {
          descriptor,
          execute: async () => {
            throw { code: "AUTH_ERROR", message: "secret" };
          },
        };
      }),
    )(request, { host });
    expect(outcome.error?.code).toBe("AUTH_ERROR");
    expect(outcome.cleanupErrors).toHaveLength(1);
  });

  test("pre-aborted host with explicit root skips prepare and finalizes cancelled", async () => {
    const { root, host, request } = fixture();
    const controller = new AbortController();
    controller.abort("private reason");
    let prepared = false;
    const outcome = await runner(
      fakeBackend(async () => {
        prepared = true;
        throw new Error();
      }),
      { artifactRoot: join(root, "explicit-artifacts") },
    )(request, { host, signal: controller.signal });
    expect(outcome.status).toBe("cancelled");
    expect(prepared).toBe(false);
  });

  test("non-returning prepare is bounded; late registrations release and late rejection is observed", async () => {
    const { host, request } = fixture();
    const entered = deferred<BackendContext>();
    const pending = deferred<PreparedBackend>();
    const controller = new AbortController();
    const running = runner(
      fakeBackend(async (_request, context) => {
        entered.resolve(context);
        return pending.promise;
      }),
    )(request, { host, signal: controller.signal });
    const context = await entered.promise;
    controller.abort();
    const outcome = await running;
    expect(context.signal.aborted).toBe(true);
    expect(outcome.status).toBe("cancelled");
    expect(outcome.warnings?.[0]).toContain("late cleanup");
    let released = false;
    context.registerCleanup(
      () => {
        released = true;
      },
      { critical: true, timeoutMs: 10 },
    );
    pending.reject(new Error("late private rejection"));
    await Promise.resolve();
    expect(released).toBe(true);
  });

  test("non-returning execute is bounded, preserves session and rejects emit after finalization", async () => {
    const { host, request } = fixture();
    const entered = deferred<Parameters<PreparedBackend["execute"]>[0]>();
    const pending = deferred<BackendExecutionResult>();
    const controller = new AbortController();
    const spy = writerSpy();
    const running = runner(
      fakeBackend(async () => ({
        descriptor,
        execute: async (emit) => {
          await emit({
            kind: "session.started",
            data: { session: { backend: "claude", id: "partial" } },
          });
          entered.resolve(emit);
          return pending.promise;
        },
      })),
      { writerFactory: spy.factory },
    )(request, { host, signal: controller.signal });
    const emit = await entered.promise;
    controller.abort();
    const outcome = await running;
    expect(outcome.session?.id).toBe("partial");
    const before = readFileSync(outcome.artifacts.eventsFile!, "utf8");
    await expect(
      emit({ kind: "message", data: { role: "assistant", text: "late" } }),
    ).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
    pending.reject(new Error("observed late rejection"));
    expect(readFileSync(outcome.artifacts.eventsFile!, "utf8")).toBe(before);
    expect(spy.finalizations).toBe(1);
  });

  test("total timeout covers prepare; host cancellation during cleanup outranks timeout", async () => {
    const { host, request } = fixture();
    const controller = new AbortController();
    const outcome = await runner(
      fakeBackend(async (_request, context) => {
        context.registerCleanup(
          () => {
            controller.abort();
            throw new Error("cleanup");
          },
          { critical: true, timeoutMs: 10 },
        );
        return new Promise(() => {});
      }),
    )({ ...request, timeoutSeconds: 1 }, { host, signal: controller.signal });
    expect(outcome.status).toBe("cancelled");
    expect(outcome.error?.code).toBe("CANCELLED");
  });

  test("total timeout covers execute and hanging cleanup remains bounded", async () => {
    const { host, request } = fixture();
    const began = performance.now();
    const outcome = await runner(
      fakeBackend(async (_request, context) => {
        context.registerCleanup(() => new Promise(() => {}), {
          critical: true,
          timeoutMs: 10_000,
        });
        return { descriptor, execute: async () => new Promise(() => {}) };
      }),
    )({ ...request, timeoutSeconds: 1 }, { host });
    expect(outcome.error?.code).toBe("TIMEOUT");
    expect(outcome.cleanupErrors).toHaveLength(1);
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  test("invalid and swallowed emit failures cannot become success", async () => {
    const { host, request } = fixture();
    const outcome = await runner(
      fakeBackend(async () => ({
        descriptor,
        execute: async (emit) => {
          try {
            await emit({ kind: "run.finished", data: {} } as never);
          } catch {
            /* malicious adapter ignores rejection */
          }
          return { status: "success" };
        },
      })),
    )(request, { host });
    expect(outcome.error?.code).toBe("PROTOCOL_ERROR");
  });

  test("artifact event failures are classified even if adapter swallows them", async () => {
    const { host, request } = fixture();
    const spy = writerSpy({
      appendBackendEvent: async () => {
        throw new Error("private path");
      },
    });
    const outcome = await runner(
      fakeBackend(async () => ({
        descriptor,
        execute: async (emit) => {
          try {
            await emit({
              kind: "message",
              data: { role: "assistant", text: "hello" },
            });
          } catch {
            /* intentionally ignored */
          }
          return { status: "success" };
        },
      })),
      { writerFactory: spy.factory },
    )(request, { host });
    expect(outcome.error?.code).toBe("ARTIFACT_WRITE_ERROR");
    expect(spy.finalizations).toBe(1);
  });

  test("prepare failure still releases resources registered during setup", async () => {
    const { host, request } = fixture();
    let released = false;
    const outcome = await runner(
      fakeBackend(async (_request, context) => {
        context.registerCleanup(
          () => {
            released = true;
          },
          { critical: true, timeoutMs: 10 },
        );
        throw { code: "INSTALL_ERROR", message: "private" };
      }),
    )(request, { host });
    expect(released).toBe(true);
    expect(outcome.error?.code).toBe("INSTALL_ERROR");
  });

  test("malformed execution result is protocol failure and explicit backend errors retain code", async () => {
    const { host, request } = fixture();
    const malformed = await runner(
      fakeBackend(async () => ({
        descriptor,
        execute: async () => ({ status: "unknown" }) as never,
      })),
    )(request, { host });
    expect(malformed.error?.code).toBe("PROTOCOL_ERROR");
    const failed = await runner(
      fakeBackend(async () => ({
        descriptor,
        execute: async () => ({
          status: "failure",
          exitCode: 7,
          error: { code: "AUTH_ERROR", message: "sk-private" },
        }),
      })),
    )(request, { host });
    expect(failed.error?.code).toBe("AUTH_ERROR");
    expect(failed.exitCode).toBe(7);
    expect(JSON.stringify(failed)).not.toContain("sk-private");
  });

  test("writer configuration policy failures keep their supported code", async () => {
    const { host, request } = fixture();
    const writerFactory: typeof createArtifactWriter = () => {
      throw { code: "UNSUPPORTED_POLICY", message: "private policy" };
    };
    await expect(
      runner(fakeBackend(), { writerFactory })(request, { host }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_POLICY",
      message: "Requested policy is unsupported",
    });
  });

  test("execute may stop during abort grace and late cancellation cannot rewrite committed outcome", async () => {
    const { host, request } = fixture();
    const controller = new AbortController();
    const entered = deferred<void>();
    const run = runner(
      fakeBackend(async (_request, context) => ({
        descriptor,
        execute: async () => {
          entered.resolve();
          await new Promise<void>((resolve) =>
            context.signal.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          return {
            status: "cancelled",
            session: { backend: "claude", id: "grace-session" },
          };
        },
      })),
    );
    const pending = run(request, { host, signal: controller.signal });
    await entered.promise;
    controller.abort();
    const outcome = await pending;
    expect(outcome.session?.id).toBe("grace-session");
    expect(outcome.warnings).toEqual([]);
    const lateController = new AbortController();
    const completed = await runner(fakeBackend())(request, {
      host,
      signal: lateController.signal,
    });
    lateController.abort();
    expect(completed.status).toBe("success");
    expect(
      JSON.parse(readFileSync(completed.artifacts.resultFile!, "utf8")).status,
    ).toBe("success");
  });

  test("start and result write failures throw a controlled artifact error", async () => {
    const { host, request } = fixture();
    for (const method of ["start", "finalize"] as const) {
      const spy = writerSpy({
        [method]: async () => {
          throw new Error("sk-private-path");
        },
      });
      try {
        await runner(fakeBackend(), { writerFactory: spy.factory })(request, {
          host,
        });
        throw new Error("must throw");
      } catch (error) {
        expect(error).toMatchObject({
          code: "ARTIFACT_WRITE_ERROR",
          message: "Run artifact write failed",
        });
        expect(error).not.toHaveProperty("cause");
      }
    }
  });

  test("writes an inline prompt privately, replaces the request path and removes it before the commit", async () => {
    const { root, host, request } = fixture();
    const promptText = "inline prompt secret text";
    const seen: { promptPath?: string; promptText?: string; runDir?: string } =
      {};
    let promptPresentAtFinalize: boolean | undefined;
    const writerFactory: typeof createArtifactWriter = (options) => {
      const writer = createArtifactWriter(options);
      const finalize = writer.finalize.bind(writer);
      writer.finalize = async (outcome) => {
        promptPresentAtFinalize =
          seen.promptPath !== undefined && existsSync(seen.promptPath);
        return finalize(outcome);
      };
      return writer;
    };
    const outcome = await runner(
      fakeBackend(async (checked, context) => {
        seen.promptPath = checked.prompt.requestFile;
        seen.runDir = context.runDir;
        seen.promptText = readFileSync(checked.prompt.requestFile, "utf8");
        return { descriptor, execute: async () => ({ status: "success" }) };
      }),
      { platform: "linux", writerFactory },
    )(request, { host, inlinePrompt: promptText });

    // The private file lives in this run's own directory, not the candidate path.
    expect(seen.promptText).toBe(promptText);
    expect(seen.runDir).toStartWith(join(root, "agent-runs"));
    expect(seen.promptPath).toBe(join(seen.runDir!, "prompt.txt"));
    expect(promptPresentAtFinalize).toBe(false);
    expect(existsSync(seen.promptPath!)).toBe(false);
    expect(outcome.status).toBe("success");
    // The inline text is never recorded as an artifact.
    expect(readFileSync(outcome.artifacts.resultFile!, "utf8")).not.toContain(
      promptText,
    );
    expect(readFileSync(outcome.artifacts.eventsFile!, "utf8")).not.toContain(
      promptText,
    );
    expect(JSON.stringify(outcome.artifacts)).not.toContain("prompt.txt");
  });

  test("Windows refuses an inline prompt without host-verified private storage", async () => {
    const { root, host, request } = fixture();
    let prepared = false;
    const outcome = await runner(
      fakeBackend(async () => {
        prepared = true;
        throw new Error("not reached");
      }),
      { platform: "win32" },
    )(request, { host, inlinePrompt: "windows inline" });

    expect(prepared).toBe(false);
    expect(outcome.status).toBe("failure");
    expect(outcome.error?.code).toBe("UNSUPPORTED_POLICY");
    expect(
      existsSync(join(root, "agent-runs", outcome.runId, "prompt.txt")),
    ).toBe(false);
    expect(
      JSON.parse(readFileSync(outcome.artifacts.resultFile!, "utf8")).error
        .code,
    ).toBe("UNSUPPORTED_POLICY");
  });

  test("Windows accepts an inline prompt with host-verified private storage", async () => {
    const { root, host, request } = fixture();
    let seenText: string | undefined;
    const outcome = await runner(
      fakeBackend(async (checked) => {
        seenText = readFileSync(checked.prompt.requestFile, "utf8");
        return { descriptor, execute: async () => ({ status: "success" }) };
      }),
      { platform: "win32", privateStorage: "host-verified" },
    )(request, { host, inlinePrompt: "windows inline" });

    expect(seenText).toBe("windows inline");
    expect(outcome.status).toBe("success");
    expect(
      existsSync(join(root, "agent-runs", outcome.runId, "prompt.txt")),
    ).toBe(false);
  });

  test("a pre-existing prompt file is never overwritten or removed", async () => {
    const { root, host, request } = fixture();
    const writerFactory: typeof createArtifactWriter = (options) => {
      const writer = createArtifactWriter(options);
      const start = writer.start.bind(writer);
      writer.start = async (info) => {
        await start(info);
        writeFileSync(join(writer.runDir, "prompt.txt"), "foreign prompt");
      };
      return writer;
    };
    const outcome = await runner(fakeBackend(), {
      platform: "linux",
      writerFactory,
    })(request, { host, inlinePrompt: "inline" });

    expect(outcome.status).toBe("failure");
    expect(outcome.error?.code).toBe("ARTIFACT_WRITE_ERROR");
    // The exclusive create failed, so the foreign file must survive untouched.
    expect(
      readFileSync(
        join(root, "agent-runs", outcome.runId, "prompt.txt"),
        "utf8",
      ),
    ).toBe("foreign prompt");
  });

  test("a failing prompt cleanup is critical and finalizes once", async () => {
    const { host, request } = fixture();
    const spy = writerSpy();
    const outcome = await runner(
      fakeBackend(async (checked) => {
        // Replace the created file with a non-empty directory so removal fails.
        rmSync(checked.prompt.requestFile);
        mkdirSync(checked.prompt.requestFile);
        writeFileSync(join(checked.prompt.requestFile, "held"), "");
        return { descriptor, execute: async () => ({ status: "success" }) };
      }),
      { platform: "linux", writerFactory: spy.factory },
    )(request, { host, inlinePrompt: "inline" });

    expect(outcome.status).toBe("failure");
    expect(outcome.error?.code).toBe("CLEANUP_ERROR");
    expect(outcome.phase).toBe("finalize");
    expect(outcome.cleanupErrors).toEqual([
      {
        code: "CLEANUP_ERROR",
        message: "Resource cleanup failed",
        critical: true,
      },
    ]);
    expect(spy.finalizations).toBe(1);
    expect(
      JSON.parse(readFileSync(outcome.artifacts.resultFile!, "utf8")),
    ).toMatchObject({ status: "failure", error: { code: "CLEANUP_ERROR" } });
  });

  test("a blank inline prompt is rejected without writing", async () => {
    const { host, request } = fixture();
    let prepared = false;
    const outcome = await runner(
      fakeBackend(async () => {
        prepared = true;
        throw new Error("not reached");
      }),
      { platform: "linux" },
    )(request, { host, inlinePrompt: "   " });

    expect(prepared).toBe(false);
    expect(outcome.error?.code).toBe("INVALID_INPUT");
  });

  test("a pre-aborted host never creates an inline prompt", async () => {
    const { root, host, request } = fixture();
    const controller = new AbortController();
    controller.abort("private reason");
    let prepared = false;
    const outcome = await runner(
      fakeBackend(async () => {
        prepared = true;
        throw new Error("not reached");
      }),
      { artifactRoot: join(root, "explicit-artifacts"), platform: "linux" },
    )(request, {
      host,
      signal: controller.signal,
      inlinePrompt: "inline",
    });

    expect(outcome.status).toBe("cancelled");
    expect(prepared).toBe(false);
    expect(
      existsSync(join(root, "explicit-artifacts", outcome.runId, "prompt.txt")),
    ).toBe(false);
  });
});
