#!/usr/bin/env bun

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { inspect } from "util";

import {
  DEFAULT_ARTIFACT_LIMITS,
  ArtifactWriterError,
  createArtifactWriter,
  createNodeArtifactFileSystem,
} from "../src/artifacts/writer";
import type {
  ArtifactFileSystem,
  ArtifactRedactor,
  ArtifactWriter,
  CreateArtifactWriterOptions,
} from "../src/artifacts/writer";
import { ContractValidationError } from "../src/contracts";
import type { AgentRunOutcome, BackendEvent } from "../src/contracts";

/* --------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------ */

let tempRoots: string[] = [];

function makeRoot(prefix = "artifact-writer-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function makeWriter(
  root: string,
  overrides: Partial<CreateArtifactWriterOptions> = {},
): ArtifactWriter {
  return createArtifactWriter({
    root,
    backend: "codex",
    ...overrides,
  });
}

function makeOutcome(
  runId: string,
  overrides: Partial<AgentRunOutcome> = {},
): AgentRunOutcome {
  return {
    schemaVersion: 1,
    runId,
    backend: "codex",
    status: "success",
    conclusion: "success",
    phase: "execute",
    durationMs: 5,
    artifacts: {},
    ...overrides,
  };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

interface FileSystemHooks {
  appendFile?: (path: string, call: number) => Error | undefined;
  writeFile?: (path: string, call: number) => Error | undefined;
}

function instrumentFileSystem(hooks: FileSystemHooks = {}): {
  fs: ArtifactFileSystem;
  counts: { appendFile: number; writeFile: number };
} {
  const base = createNodeArtifactFileSystem();
  const counts = { appendFile: 0, writeFile: 0 };
  const fs: ArtifactFileSystem = {
    mkdir: base.mkdir,
    rename: base.rename,
    rm: base.rm,
    readFile: base.readFile,
    async appendFile(path, data, options) {
      counts.appendFile += 1;
      const failure = hooks.appendFile?.(path, counts.appendFile);
      if (failure) {
        throw failure;
      }
      await base.appendFile(path, data, options);
    },
    async writeFile(path, data, options) {
      counts.writeFile += 1;
      const failure = hooks.writeFile?.(path, counts.writeFile);
      if (failure) {
        throw failure;
      }
      await base.writeFile(path, data, options);
    },
  };
  return { fs, counts };
}

const scrub: ArtifactRedactor = (value) => {
  if (typeof value === "string") {
    return value === "known-credential-value" ? "[REDACTED]" : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrub(item));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = scrub(child);
    }
    return out;
  }
  return value;
};

const message = (text: string): BackendEvent => ({
  kind: "message",
  data: { role: "assistant", text },
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function expectSafeFailure(promise: Promise<unknown>, secret: string) {
  const error = await promise.then(
    () => {
      throw new Error("expected failure");
    },
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).cause).toBeUndefined();
  expect(inspect(error)).not.toContain(secret);
  expect(JSON.stringify(error)).not.toContain(secret);
}

function withDeadline<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("test deadline exceeded")), ms);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

/* --------------------------------------------------------------------------
 * Run directory and event stream
 * ------------------------------------------------------------------------ */

describe("run directory", () => {
  test("parallel runs get distinct unique directories under the root", async () => {
    const root = makeRoot();
    const writers = ["run-a", "run-b", "run-c"].map((runId) =>
      makeWriter(root, { runId }),
    );

    await Promise.all(
      writers.map(async (writer) => {
        await writer.start();
        await Promise.all([
          writer.appendBackendEvent(message("one")),
          writer.appendBackendEvent(message("two")),
        ]);
        await writer.finalize(makeOutcome(writer.runId));
      }),
    );

    expect(new Set(writers.map((writer) => writer.runDir)).size).toBe(3);
    for (const writer of writers) {
      expect(existsSync(writer.runDir)).toBe(true);
      const events = await writer.readEvents();
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
      expect(events[0]?.kind).toBe("run.started");
      expect(events[3]?.kind).toBe("run.finished");
      const result = await writer.readResult();
      expect(result?.runId).toBe(writer.runId);
    }
  });

  test("generates a filesystem-safe run id when one is not supplied", () => {
    const root = makeRoot();
    const writer = makeWriter(root);
    expect(writer.runId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    expect(writer.runDir).toBe(join(root, writer.runId));
  });

  test("rejects an unsafe run id", () => {
    const root = makeRoot();
    expect(() => makeWriter(root, { runId: "../escape" })).toThrow(
      ArtifactWriterError,
    );
  });

  test("exclusively creates the run directory and rejects a duplicate", async () => {
    const root = makeRoot();
    const first = makeWriter(root, { runId: "run-exclusive" });
    await first.start();

    const second = makeWriter(root, { runId: "run-exclusive" });
    await expect(second.start()).rejects.toBeInstanceOf(ArtifactWriterError);

    // The original owner's stream is untouched by the rejected writer.
    expect((await first.readEvents()).map((event) => event.kind)).toEqual([
      "run.started",
    ]);
  });

  test("rejects a pre-existing run directory", async () => {
    const root = makeRoot();
    mkdirSync(join(root, "run-preexisting"));
    const writer = makeWriter(root, { runId: "run-preexisting" });
    await expect(writer.start()).rejects.toBeInstanceOf(ArtifactWriterError);
  });

  test("rejects a preset symlink at the run directory", async () => {
    const root = makeRoot();
    const target = makeRoot("artifact-symlink-target-");
    const runId = "run-symlink";
    const link = join(root, runId);
    let created = false;
    try {
      symlinkSync(
        target,
        link,
        process.platform === "win32" ? "junction" : "dir",
      );
      created = true;
    } catch {
      // Some sandboxes/Windows profiles forbid symlink creation. The
      // exclusive-directory path is still covered by the directory test above.
      created = false;
    }
    if (!created) {
      return;
    }
    const writer = makeWriter(root, { runId });
    await expect(writer.start()).rejects.toBeInstanceOf(ArtifactWriterError);
  });
});

describe("event stream", () => {
  test("writes incremental NDJSON with monotonic seq and timestamps", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-events" });
    await writer.start({ backendVersion: "2.1.333" });
    await writer.appendBackendEvent(message("hello"));
    await writer.appendBackendEvent(message("world"));

    const events = await writer.readEvents();
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events.map((event) => event.kind)).toEqual([
      "run.started",
      "message",
      "message",
    ]);
    for (const event of events) {
      expect(event.runId).toBe("run-events");
      expect(event.backend).toBe("codex");
      expect(Number.isNaN(Date.parse(event.timestamp))).toBe(false);
    }
    expect(
      (events[0]?.data as { backendVersion?: string }).backendVersion,
    ).toBe("2.1.333");
  });

  test("the runner owns run.started and run.finished", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-owned" });
    await writer.start();

    await expect(
      writer.appendBackendEvent({
        kind: "run.started",
        data: {},
      } as unknown as BackendEvent),
    ).rejects.toBeInstanceOf(ContractValidationError);

    await expect(
      writer.appendBackendEvent({
        kind: "run.finished",
        data: {},
      } as unknown as BackendEvent),
    ).rejects.toBeInstanceOf(ContractValidationError);

    await writer.appendBackendEvent(message("ok"));
    const events = await writer.readEvents();
    expect(events.map((event) => event.kind)).toEqual([
      "run.started",
      "message",
    ]);
  });

  test("an unknown event is rejected without breaking the writer", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-unknown" });
    await writer.start();

    await expect(
      writer.appendBackendEvent({
        kind: "bogus",
        data: {},
      } as unknown as BackendEvent),
    ).rejects.toBeInstanceOf(ContractValidationError);

    await writer.appendBackendEvent(message("after"));
    const events = await writer.readEvents();
    expect(events.map((event) => event.kind)).toEqual([
      "run.started",
      "message",
    ]);
  });

  test("a second start is rejected", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-double-start" });
    await writer.start();
    await expect(writer.start()).rejects.toBeInstanceOf(ArtifactWriterError);
  });
});

/* --------------------------------------------------------------------------
 * Finalization
 * ------------------------------------------------------------------------ */

describe("finalization", () => {
  test("duplicate finalize keeps a single run.finished and result", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-double-finalize" });
    await writer.start();
    await writer.appendBackendEvent(message("done"));

    const first = await writer.finalize(makeOutcome(writer.runId));
    const second = await writer.finalize(makeOutcome(writer.runId));

    expect(second).toEqual(first);
    const events = await writer.readEvents();
    expect(
      events.filter((event) => event.kind === "run.finished"),
    ).toHaveLength(1);
  });

  test("concurrent finalize commits once", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-concurrent-finalize" });
    await writer.start();

    const [first, second] = await Promise.all([
      writer.finalize(makeOutcome(writer.runId)),
      writer.finalize(makeOutcome(writer.runId)),
    ]);

    expect(first).toEqual(second);
    const events = await writer.readEvents();
    expect(
      events.filter((event) => event.kind === "run.finished"),
    ).toHaveLength(1);
  });

  test("persists structuredOutput false, 0 and null by presence", async () => {
    const root = makeRoot();
    const cases: Array<[string, unknown]> = [
      ["run-false", false],
      ["run-zero", 0],
      ["run-null", null],
    ];

    for (const [runId, value] of cases) {
      const writer = makeWriter(root, { runId });
      await writer.start();
      await writer.finalize(
        makeOutcome(writer.runId, { structuredOutput: value }),
      );
      const persisted = readJson(writer.resultFile) as Record<string, unknown>;
      expect(
        Object.prototype.hasOwnProperty.call(persisted, "structuredOutput"),
      ).toBe(true);
      expect(persisted.structuredOutput).toBe(value);
    }

    const absentWriter = makeWriter(root, { runId: "run-absent" });
    await absentWriter.start();
    await absentWriter.finalize(makeOutcome(absentWriter.runId));
    const absent = readJson(absentWriter.resultFile) as Record<string, unknown>;
    expect(
      Object.prototype.hasOwnProperty.call(absent, "structuredOutput"),
    ).toBe(false);
  });

  test("writes result.json atomically and removes its own tmp files", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-atomic" });
    await writer.start();
    await writer.finalize(makeOutcome(writer.runId));

    expect(existsSync(writer.resultFile)).toBe(true);
    const leftovers = readdirSync(writer.runDir).filter((name) =>
      name.includes(".tmp-"),
    );
    expect(leftovers).toEqual([]);
  });

  test("a result write failure rejects and leaves no result or tmp file", async () => {
    const root = makeRoot();
    const { fs } = instrumentFileSystem({
      writeFile: (path) =>
        path.includes("result.json.tmp")
          ? new Error("injected result write failure")
          : undefined,
    });
    const writer = makeWriter(root, {
      runId: "run-result-fail",
      fileSystem: fs,
    });
    await writer.start();

    await expect(
      writer.finalize(makeOutcome(writer.runId)),
    ).rejects.toBeInstanceOf(ArtifactWriterError);

    expect(existsSync(writer.resultFile)).toBe(false);
    const leftovers = readdirSync(writer.runDir).filter((name) =>
      name.includes(".tmp-"),
    );
    expect(leftovers).toEqual([]);

    const finishedCount = () =>
      readFileSync(writer.eventsFile, "utf8")
        .split("\n")
        .filter((line) => line.includes('"run.finished"')).length;
    expect(finishedCount()).toBe(1);

    // Retrying must not append a second run.finished.
    await expect(
      writer.finalize(makeOutcome(writer.runId)),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    expect(finishedCount()).toBe(1);
  });

  test("finalize seals the writer immediately", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, {
      runId: "run-sealed",
      captureNative: true,
      platform: "linux",
    });
    await writer.start();
    await writer.appendNative({ ok: true });
    await writer.finalize(makeOutcome(writer.runId));

    await expect(
      writer.appendBackendEvent(message("late")),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    await expect(writer.appendNative({ late: true })).rejects.toBeInstanceOf(
      ArtifactWriterError,
    );
    await expect(
      writer.writeEffectiveConfig({
        schemaVersion: 1,
        backend: "codex",
        versions: {},
        sources: ["preinstalled"],
        capabilities: ["tools"],
      }),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
  });

  test("finalizing seals public methods while accepted config writes drain", async () => {
    const base = createNodeArtifactFileSystem();
    const entered = deferred(),
      release = deferred();
    const writer = makeWriter(makeRoot(), {
      fileSystem: {
        ...base,
        async writeFile(path, data, options) {
          if (path.includes("effective-config.json.tmp")) {
            entered.resolve();
            await release.promise;
          }
          await base.writeFile(path, data, options);
        },
      },
    });
    await writer.start();
    const config = {
      schemaVersion: 1 as const,
      backend: "codex" as const,
      versions: {},
      sources: ["preinstalled" as const],
      capabilities: [],
    };
    const writing = writer.writeEffectiveConfig(config);
    const queued = writer.writeEffectiveConfig({
      ...config,
      versions: { backendVersion: "second" },
    });
    await entered.promise;
    let completed = false;
    const finalizing = writer
      .finalize(makeOutcome(writer.runId))
      .then((result) => {
        completed = true;
        return result;
      });
    try {
      await expect(
        writer.appendBackendEvent(message("late")),
      ).rejects.toBeInstanceOf(ArtifactWriterError);
      await expect(writer.appendNative({ late: true })).rejects.toBeInstanceOf(
        ArtifactWriterError,
      );
      await expect(writer.writeEffectiveConfig(config)).rejects.toBeInstanceOf(
        ArtifactWriterError,
      );
      expect(completed).toBe(false);
      expect(existsSync(writer.resultFile)).toBe(false);
    } finally {
      release.resolve();
    }
    await Promise.all([writing, queued]);
    expect((await finalizing).status).toBe("success");
    expect(readJson(writer.effectiveConfigFile)).toEqual({
      ...config,
      versions: { backendVersion: "second" },
    });
  });

  test("a queued config failure is sticky and finalization records failure", async () => {
    const base = createNodeArtifactFileSystem();
    const entered = deferred(),
      release = deferred();
    let writes = 0;
    const writer = makeWriter(makeRoot(), {
      fileSystem: {
        ...base,
        async writeFile(path, data, options) {
          if (path.includes("effective-config.json.tmp")) {
            writes += 1;
            entered.resolve();
            await release.promise;
            throw new Error("sk-live-CONFIG-FAILURE");
          }
          await base.writeFile(path, data, options);
        },
      },
    });
    await writer.start();
    const config = {
      schemaVersion: 1 as const,
      backend: "codex" as const,
      versions: {},
      sources: ["preinstalled" as const],
      capabilities: [],
    };
    const first = expectSafeFailure(
      writer.writeEffectiveConfig(config),
      "sk-live-CONFIG-FAILURE",
    );
    const second = expectSafeFailure(
      writer.writeEffectiveConfig(config),
      "sk-live-CONFIG-FAILURE",
    );
    await entered.promise;
    const finalizing = writer.finalize(makeOutcome(writer.runId));
    release.resolve();
    await Promise.all([first, second]);
    const result = await finalizing;
    expect(writes).toBe(1);
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("ARTIFACT_WRITE_ERROR");
    expect(result.warnings).toContain("effective config artifact write failed");
    expect((await writer.readEvents()).at(-1)?.data).toMatchObject({
      status: "failure",
      phase: "finalize",
    });
    expect((await writer.readResult())?.status).toBe("failure");
  });

  for (const artifact of ["config", "events"] as const) {
    for (const status of ["cancelled", "timed_out", "failure"] as const) {
      test(`${artifact} failure preserves existing ${status} status, phase and error`, async () => {
        // Both a present primary error and its absence must remain unchanged.
        for (const hasError of [true, false]) {
          const root = makeRoot();
          const { fs } = instrumentFileSystem({
            writeFile: (path) =>
              artifact === "config" &&
              path.includes("effective-config.json.tmp")
                ? new Error("config unavailable")
                : undefined,
            appendFile: (_path, call) =>
              artifact === "events" && call === 2
                ? new Error("events unavailable")
                : undefined,
          });
          const writer = makeWriter(root, { fileSystem: fs });
          await writer.start();
          if (artifact === "config") {
            await expect(
              writer.writeEffectiveConfig({
                schemaVersion: 1,
                backend: "codex",
                versions: {},
                sources: ["preinstalled"],
                capabilities: [],
              }),
            ).rejects.toBeInstanceOf(ArtifactWriterError);
          } else {
            await expect(
              writer.appendBackendEvent(message("lost")),
            ).rejects.toBeInstanceOf(ArtifactWriterError);
          }
          const input = makeOutcome(writer.runId, {
            status,
            conclusion: "failure",
            phase: "configure",
            ...(hasError
              ? { error: { code: "BACKEND_ERROR", message: "primary failure" } }
              : {}),
            warnings: ["original warning"],
          });
          const result = await writer.finalize(input);
          expect(result.status).toBe(status);
          expect(result.conclusion).toBe(input.conclusion);
          expect(result.phase).toBe(input.phase);
          expect(result.error).toEqual(input.error);
          expect(Object.hasOwn(result, "error")).toBe(hasError);
          expect(result.warnings).toEqual([
            "original warning",
            artifact === "config"
              ? "effective config artifact write failed"
              : "events artifact write failed",
          ]);
          expect(await writer.readResult()).toEqual(result);
          const finished = (await writer.readEvents()).filter(
            (event) => event.kind === "run.finished",
          );
          if (artifact === "config") {
            expect(finished).toHaveLength(1);
            expect(finished[0]?.data).toEqual({
              status: result.status,
              conclusion: result.conclusion,
              phase: result.phase,
              durationMs: result.durationMs,
            });
          } else {
            // The failed stream is sticky: no false finished record or events
            // artifact is published; result retains the primary terminal state.
            expect(finished).toHaveLength(0);
            expect(result.artifacts.eventsFile).toBeUndefined();
          }
          const recovered = makeWriter(root, {
            runId: writer.runId,
            recovery: true,
          });
          await recovered.start();
          expect(await recovered.finalize(makeOutcome(writer.runId))).toEqual(
            result,
          );
        }
      });
    }
  }

  test("a timed-out accepted config write bounds and fails finalization", async () => {
    const base = createNodeArtifactFileSystem();
    const writer = makeWriter(makeRoot(), {
      writeTimeoutMs: 25,
      fileSystem: {
        ...base,
        writeFile: (path, data, options) =>
          path.includes("effective-config.json.tmp")
            ? new Promise<void>(() => {})
            : base.writeFile(path, data, options),
      },
    });
    await writer.start();
    const writing = expect(
      writer.writeEffectiveConfig({
        schemaVersion: 1,
        backend: "codex",
        versions: {},
        sources: ["preinstalled"],
        capabilities: [],
      }),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    const result = await withDeadline(
      writer.finalize(makeOutcome(writer.runId)),
    );
    await writing;
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("ARTIFACT_WRITE_ERROR");
    expect((await writer.readEvents()).at(-1)?.data).toMatchObject({
      status: "failure",
    });
    expect(existsSync(writer.effectiveConfigFile)).toBe(false);
  });

  test("run.finished is the last event even with in-flight appends", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-last" });
    await writer.start();

    // The append calls enqueue synchronously before finalize seals the writer.
    const appends = ["a", "b", "c"].map((text) =>
      writer.appendBackendEvent(message(text)),
    );
    const final = await writer.finalize(makeOutcome(writer.runId));
    await Promise.all(appends);

    expect(final.status).toBe("success");
    const events = await writer.readEvents();
    expect(events.map((event) => event.kind)).toEqual([
      "run.started",
      "message",
      "message",
      "message",
      "run.finished",
    ]);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  test("a native write failure is reported as a result warning", async () => {
    const root = makeRoot();
    const { fs } = instrumentFileSystem({
      appendFile: (path) =>
        path.endsWith("native.jsonl")
          ? new Error("injected native append failure")
          : undefined,
    });
    const writer = makeWriter(root, {
      runId: "run-native-fail",
      captureNative: true,
      platform: "linux",
      fileSystem: fs,
    });
    await writer.start();

    // Enqueue the native write, then finalize without awaiting it: the seal
    // must drain nativeTail and surface the failure as a warning.
    const nativeWrite = writer.appendNative({ secret: "x" });
    const finalizePromise = writer.finalize(makeOutcome(writer.runId));
    await expect(nativeWrite).rejects.toBeInstanceOf(ArtifactWriterError);
    const final = await finalizePromise;

    expect(final.warnings).toContain(
      "native artifact write failed (non-critical)",
    );
    expect(final.artifacts.nativeFile).toBeUndefined();
  });

  test("a failed result commit cannot be retried with a different outcome", async () => {
    const root = makeRoot();
    const { fs } = instrumentFileSystem({
      writeFile: (path) =>
        path.includes("result.json.tmp")
          ? new Error("injected result write failure")
          : undefined,
    });
    const writer = makeWriter(root, {
      runId: "run-outcome-switch",
      fileSystem: fs,
    });
    await writer.start();

    await expect(
      writer.finalize(makeOutcome(writer.runId)),
    ).rejects.toBeInstanceOf(ArtifactWriterError);

    const switched = makeOutcome(writer.runId, {
      status: "failure",
      conclusion: "failure",
      phase: "execute",
    });
    await expect(writer.finalize(switched)).rejects.toBeInstanceOf(
      ArtifactWriterError,
    );

    const finished = readFileSync(writer.eventsFile, "utf8")
      .split("\n")
      .filter((line) => line.includes('"run.finished"'));
    expect(finished).toHaveLength(1);
    expect(existsSync(writer.resultFile)).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * Unified redaction
 * ------------------------------------------------------------------------ */

describe("redaction", () => {
  test("managed full session policy preserves reasoning, messages and normalized results", async () => {
    const writer = makeWriter(makeRoot(), {
      runId: "full-session",
      sessionRedactor: (value) =>
        JSON.parse(
          JSON.stringify(value).replaceAll("host-token", "[REDACTED]"),
        ),
    });
    await writer.start();
    await writer.appendBackendEvent({
      kind: "diagnostic",
      data: {
        severity: "info",
        code: "demo",
        message: "sk-example",
        details: { reasoning: "thinking", token: "host-token" },
      },
    });
    await writer.finalize({
      ...makeOutcome(writer.runId),
      finalText: "sk-example",
    });
    const events = readFileSync(writer.eventsFile, "utf8");
    expect(events).toContain("thinking");
    expect(events).toContain("sk-example");
    expect(events).not.toContain("host-token");
    expect(JSON.parse(readFileSync(writer.resultFile, "utf8")).finalText).toBe(
      "sk-example",
    );
  });

  test("default dynamic-key redaction drops credentials without collisions or prototype setters", async () => {
    const writer = makeWriter(makeRoot(), {
      captureNative: true,
      platform: "linux",
    });
    await writer.start();
    const payload = JSON.parse(
      '{"sk-live-CANARY":"x","sk-live-SECOND":"y","[REDACTED]":"keep","nested":[{"ghp_CANARY":"z","ok":1}],"__proto__":{"polluted":"no","sk-live-PROTO":"hidden"},"constructor":"own"}',
    );
    await writer.appendBackendEvent({
      kind: "diagnostic",
      data: {
        severity: "info",
        code: "keys",
        message: "safe",
        details: payload,
      },
    });
    await writer.appendNative(payload);
    await writer.finalize(
      makeOutcome(writer.runId, { structuredOutput: payload }),
    );
    for (const file of [
      writer.eventsFile,
      writer.nativeFile,
      writer.resultFile,
    ]) {
      const raw = readFileSync(file, "utf8");
      for (const secret of [
        "sk-live-CANARY",
        "sk-live-SECOND",
        "ghp_CANARY",
        "sk-live-PROTO",
      ])
        expect(raw).not.toContain(secret);
      expect(raw).toContain('"[REDACTED]"');
    }
    const data = (
      readJson(writer.nativeFile) as { data: Record<string, unknown> }
    ).data;
    expect(data["[REDACTED]"]).toBe("keep");
    expect(data.nested).toEqual([{ ok: 1 }]);
    expect(Object.hasOwn(data, "__proto__")).toBe(true);
    expect(data["__proto__"]).toEqual({ polluted: "no" });
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(data.polluted).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(data, "constructor")?.value).toBe(
      "own",
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("custom redactor receives dynamic keys and changed keys are dropped, never renamed", async () => {
    const secret = "known-key-credential";
    const seen: string[] = [];
    const writer = makeWriter(makeRoot(), {
      captureNative: true,
      platform: "linux",
      redactor(value) {
        if (typeof value !== "string") return value;
        seen.push(value);
        return value.replaceAll(secret, "[REDACTED]");
      },
    });
    await writer.start();
    const payload = JSON.parse(
      '{"prefix-known-key-credential-suffix":"drop","prefix-[REDACTED]-suffix":"keep","nested":[{"known-key-credential":"drop","safe":1}],"__proto__":{"known-key-credential":"drop","safe":2}}',
    );
    await writer.appendBackendEvent({
      kind: "diagnostic",
      data: {
        severity: "info",
        code: "keys",
        message: "safe",
        details: payload,
      },
    });
    await writer.appendNative(payload);
    await writer.finalize(
      makeOutcome(writer.runId, { structuredOutput: payload }),
    );
    for (const file of [
      writer.eventsFile,
      writer.nativeFile,
      writer.resultFile,
    ])
      expect(readFileSync(file, "utf8")).not.toContain(secret);
    expect(seen).toContain(`prefix-${secret}-suffix`);
    expect(seen).toContain(secret);
    const data = (
      readJson(writer.nativeFile) as { data: Record<string, unknown> }
    ).data;
    expect(data["prefix-[REDACTED]-suffix"]).toBe("keep");
    expect(data.nested).toEqual([{ safe: 1 }]);
    expect(Object.hasOwn(data, "__proto__")).toBe(true);
    expect(data["__proto__"]).toEqual({ safe: 2 });
    expect(Object.keys(data)).toEqual([
      "prefix-[REDACTED]-suffix",
      "nested",
      "__proto__",
    ]);
  });

  test("ArtifactWriterError discards even explicitly supplied unsafe causes", () => {
    const secret = "sk-live-CONSTRUCTOR-CAUSE";
    const error = new ArtifactWriterError("ARTIFACT_WRITE_ERROR", "safe", {
      cause: new Error(secret),
      sticky: true,
    });
    expect(error.cause).toBeUndefined();
    expect(Object.hasOwn(error, "cause")).toBe(false);
    expect(inspect(error)).not.toContain(secret);
    expect(error.sticky).toBe(true);
  });

  test("start and complete outcome metadata use default and custom redaction", async () => {
    for (const secret of ["sk-live-METADATA", "known-credential-value"]) {
      const writer = makeWriter(makeRoot(), {
        redactor: scrub,
        captureNative: true,
        platform: "linux",
      });
      await writer.start({
        backendVersion: secret,
        sdkPackage: secret,
        sdkVersion: secret,
      });
      await writer.appendBackendEvent(message(secret));
      await writer.appendNative({ note: secret });
      await writer.writeEffectiveConfig({
        schemaVersion: 1,
        backend: "codex",
        versions: {
          backendVersion: secret,
          sdkVersion: secret,
          sdkPackage: secret,
        },
        sources: ["preinstalled"],
        capabilities: [],
      });
      const result = await writer.finalize(
        makeOutcome(writer.runId, {
          backendVersion: secret,
          sdkPackage: secret,
          sdkVersion: secret,
          session: { backend: "codex", id: secret },
          finalText: secret,
          structuredOutput: { note: secret },
          warnings: [secret],
          error: { code: "BACKEND_ERROR", message: secret },
          cleanupErrors: [
            { code: "CLEANUP_ERROR", message: secret, critical: true },
          ],
        }),
      );
      for (const file of [
        writer.eventsFile,
        writer.resultFile,
        writer.nativeFile,
        writer.effectiveConfigFile,
      ]) {
        expect(readFileSync(file, "utf8")).not.toContain(secret);
      }
      expect((await writer.readEvents())[0]?.data).toEqual({
        backendVersion: "[REDACTED]",
        sdkPackage: "[REDACTED]",
        sdkVersion: "[REDACTED]",
      });
      expect(result.session?.id).toBe("[REDACTED]");
      expect(result.cleanupErrors?.[0]?.message).toBe("[REDACTED]");
      expect(result.backendVersion).toBe("[REDACTED]");
      expect(result.sdkPackage).toBe("[REDACTED]");
      expect(result.sdkVersion).toBe("[REDACTED]");
    }
  });

  test("redactor failures never expose raw causes, including start and finalize", async () => {
    const secret = "sk-live-REDACTOR-ERROR";
    let fail = true;
    const writer = makeWriter(makeRoot(), {
      redactor: (value) => {
        if (fail) throw new Error(secret);
        return value;
      },
    });
    await expectSafeFailure(writer.start(), secret);
    expect(existsSync(writer.runDir)).toBe(false);
    fail = false;
    await writer.start();
    fail = true;
    await expectSafeFailure(writer.appendBackendEvent(message("ok")), secret);
    await expectSafeFailure(writer.finalize(makeOutcome(writer.runId)), secret);
    fail = false;
    await writer.finalize(makeOutcome(writer.runId));
    expect(readFileSync(writer.resultFile, "utf8")).not.toContain(secret);
  });

  test("redacts event data (sensitive keys, secret values, reasoning)", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-redact-event" });
    await writer.start();
    await writer.appendBackendEvent({
      kind: "diagnostic",
      data: {
        severity: "info",
        code: "demo",
        message: "sk-live-event-secret",
        details: {
          apiKey: "abc",
          keep: "ok",
          reasoning: "hidden-thought",
          nested: { token: "t", value: 5 },
        },
      },
    });
    await writer.finalize(makeOutcome(writer.runId));

    const raw = readFileSync(writer.eventsFile, "utf8");
    expect(raw).not.toContain("sk-live-event-secret");
    expect(raw).not.toContain("hidden-thought");
    expect(raw).not.toContain('"abc"');

    const events = await writer.readEvents();
    const diagnostic = events.find((event) => event.kind === "diagnostic");
    const data = diagnostic?.data as {
      message: string;
      details: {
        apiKey: string;
        keep: string;
        reasoning?: unknown;
        nested: { token: string; value: number };
      };
    };
    expect(data.message).toBe("[REDACTED]");
    expect(data.details.apiKey).toBe("[REDACTED]");
    expect(data.details.keep).toBe("ok");
    expect(data.details.reasoning).toBeUndefined();
    expect(data.details.nested.token).toBe("[REDACTED]");
    expect(data.details.nested.value).toBe(5);
  });

  test("redacts result finalText, structuredOutput, warnings and error", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-redact-result" });
    await writer.start();
    const final = await writer.finalize(
      makeOutcome(writer.runId, {
        status: "failure",
        conclusion: "failure",
        phase: "execute",
        finalText: "sk-live-final-secret",
        structuredOutput: {
          name: "ok",
          apiKey: "plain-key",
          reasoning: "hidden-thought",
          nested: { value: 7, password: "p" },
        },
        warnings: ["sk-live-warning", "ordinary warning"],
        error: { code: "BACKEND_ERROR", message: "sk-live-error" },
      }),
    );

    expect(final.finalText).toBe("[REDACTED]");
    const persisted = readJson(writer.resultFile) as {
      finalText: string;
      structuredOutput: Record<string, unknown> & {
        nested: Record<string, unknown>;
      };
      warnings: string[];
      error: { code: string; message: string };
    };
    expect(persisted.finalText).toBe("[REDACTED]");
    expect(persisted.structuredOutput.name).toBe("ok");
    expect(persisted.structuredOutput.apiKey).toBe("[REDACTED]");
    expect(persisted.structuredOutput.reasoning).toBeUndefined();
    expect(persisted.structuredOutput.nested.value).toBe(7);
    expect(persisted.structuredOutput.nested.password).toBe("[REDACTED]");
    expect(persisted.warnings).toEqual(["[REDACTED]", "ordinary warning"]);
    expect(persisted.error.code).toBe("BACKEND_ERROR");
    expect(persisted.error.message).toBe("[REDACTED]");

    const raw = readFileSync(writer.resultFile, "utf8");
    expect(raw).not.toContain("sk-live-final-secret");
    expect(raw).not.toContain("hidden-thought");
    expect(raw).not.toContain("sk-live-error");
  });
});

/* --------------------------------------------------------------------------
 * Write failure and limits
 * ------------------------------------------------------------------------ */

describe("write failure and limits", () => {
  test("a failed append is sticky and yields a failure result, not a false success", async () => {
    const root = makeRoot();
    const { fs, counts } = instrumentFileSystem({
      appendFile: (_path, call) =>
        call === 3 ? new Error("injected append failure") : undefined,
    });
    const writer = makeWriter(root, {
      runId: "run-append-fail",
      fileSystem: fs,
    });
    await writer.start();
    await writer.appendBackendEvent(message("kept"));

    await expect(
      writer.appendBackendEvent(message("lost")),
    ).rejects.toBeInstanceOf(ArtifactWriterError);

    const callsAfterFailure = counts.appendFile;
    await expect(
      writer.appendBackendEvent(message("also lost")),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    // Sticky: no further appendFile attempts are made.
    expect(counts.appendFile).toBe(callsAfterFailure);

    const partial = readFileSync(writer.eventsFile, "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(partial).toHaveLength(2);

    const final = await writer.finalize(makeOutcome(writer.runId));
    expect(final.status).toBe("failure");
    expect(final.conclusion).toBe("failure");
    expect(final.error?.code).toBe("ARTIFACT_WRITE_ERROR");
    // The events artifact is not falsely reported.
    expect(final.artifacts.eventsFile).toBeUndefined();
    expect(existsSync(writer.resultFile)).toBe(true);
    const persisted = await writer.readResult();
    expect(persisted?.status).toBe("failure");
  });

  test("rejects an event over the per-event limit but keeps the stream usable", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, {
      runId: "run-per-entry-limit",
      limits: { maxEventBytes: 256 },
    });
    await writer.start();

    await expect(
      writer.appendBackendEvent(message("x".repeat(400))),
    ).rejects.toBeInstanceOf(ArtifactWriterError);

    await writer.appendBackendEvent(message("small"));
    const final = await writer.finalize(makeOutcome(writer.runId));
    expect(final.status).toBe("success");
    expect(final.artifacts.eventsFile).toBe(writer.eventsFile);
  });

  test("a total-limit overflow stops the stream and fails finalization", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, {
      runId: "run-total-limit",
      limits: { maxEventTotalBytes: 300 },
    });
    await writer.start();

    await expect(
      writer.appendBackendEvent(message("y".repeat(400))),
    ).rejects.toBeInstanceOf(ArtifactWriterError);

    // Sticky: the next append fails without writing.
    await expect(
      writer.appendBackendEvent(message("z")),
    ).rejects.toBeInstanceOf(ArtifactWriterError);

    const final = await writer.finalize(makeOutcome(writer.runId));
    expect(final.status).toBe("failure");
    expect(final.error?.code).toBe("ARTIFACT_WRITE_ERROR");
    expect(final.artifacts.eventsFile).toBeUndefined();
  });

  test("default limits are positive", () => {
    for (const value of Object.values(DEFAULT_ARTIFACT_LIMITS)) {
      expect(value).toBeGreaterThan(0);
    }
  });

  test("rejects non-positive or non-finite limits and timeouts", () => {
    const root = makeRoot();
    expect(() => makeWriter(root, { limits: { maxEventBytes: 0 } })).toThrow(
      ArtifactWriterError,
    );
    expect(() =>
      makeWriter(root, {
        limits: { maxEventTotalBytes: Number.POSITIVE_INFINITY },
      }),
    ).toThrow(ArtifactWriterError);
    expect(() =>
      makeWriter(root, { limits: { maxNativeBytes: Number.NaN } }),
    ).toThrow(ArtifactWriterError);
    expect(() =>
      makeWriter(root, { limits: { maxEffectiveConfigBytes: -5 } }),
    ).toThrow(ArtifactWriterError);
    expect(() => makeWriter(root, { writeTimeoutMs: 0 })).toThrow(
      ArtifactWriterError,
    );
  });

  test("late atomic writes clean only their own generated temp after timeout", async () => {
    for (const artifact of ["result.json", "effective-config.json"]) {
      const base = createNodeArtifactFileSystem();
      const release = deferred(),
        cleaned = deferred();
      let temporary = "";
      let late = false;
      const writer = makeWriter(makeRoot(), {
        writeTimeoutMs: 25,
        fileSystem: {
          ...base,
          async writeFile(path, data, options) {
            if (path.includes(`${artifact}.tmp-`)) {
              temporary = path;
              await release.promise;
              await base.writeFile(path, data, options);
              late = true;
              return;
            }
            await base.writeFile(path, data, options);
          },
          async rm(path, options) {
            await base.rm(path, options);
            if (path === temporary && late) cleaned.resolve();
          },
        },
      });
      await writer.start();
      const unrelated = join(writer.runDir, "result.json.tmp-other-owner");
      writeFileSync(unrelated, "keep");
      const operation =
        artifact === "result.json"
          ? writer.finalize(makeOutcome(writer.runId))
          : writer.writeEffectiveConfig({
              schemaVersion: 1,
              backend: "codex",
              versions: {},
              sources: ["preinstalled"],
              capabilities: [],
            });
      await expect(withDeadline<unknown>(operation)).rejects.toBeInstanceOf(
        ArtifactWriterError,
      );
      expect(existsSync(temporary)).toBe(false);
      release.resolve();
      await withDeadline(cleaned.promise);
      expect(existsSync(temporary)).toBe(false);
      expect(readFileSync(unrelated, "utf8")).toBe("keep");
      expect(existsSync(join(writer.runDir, artifact))).toBe(false);
    }
  });

  test("filesystem read and write errors never expose their causes", async () => {
    const secret = "sk-live-FILESYSTEM-ERROR";
    const base = createNodeArtifactFileSystem();
    const writer = makeWriter(makeRoot(), {
      fileSystem: {
        ...base,
        async appendFile() {
          throw new Error(secret);
        },
        async readFile() {
          throw new Error(secret);
        },
      },
    });
    await expectSafeFailure(writer.start(), secret);
    await expectSafeFailure(writer.readEvents(), secret);
    await expectSafeFailure(writer.readResult(), secret);
    const recovering = makeWriter(makeRoot(), {
      recovery: true,
      fileSystem: {
        ...base,
        async readFile() {
          throw new Error(secret);
        },
      },
    });
    await expectSafeFailure(recovering.start(), secret);
  });

  test("a never-settling write times out instead of hanging", async () => {
    const root = makeRoot();
    const base = createNodeArtifactFileSystem();
    const neverSettle = () => new Promise<void>(() => {});
    const fs: ArtifactFileSystem = {
      mkdir: base.mkdir,
      appendFile: base.appendFile,
      rename: base.rename,
      rm: base.rm,
      readFile: base.readFile,
      writeFile: (path, data, options) =>
        path.includes("result.json.tmp")
          ? neverSettle()
          : base.writeFile(path, data, options),
    };
    const writer = makeWriter(root, {
      runId: "run-timeout",
      fileSystem: fs,
      writeTimeoutMs: 25,
    });
    await writer.start();

    await expect(
      withDeadline(writer.finalize(makeOutcome(writer.runId))),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    expect(existsSync(writer.resultFile)).toBe(false);
  });

  test("a timed-out event append is sticky", async () => {
    const root = makeRoot();
    const base = createNodeArtifactFileSystem();
    const fs: ArtifactFileSystem = {
      ...base,
      appendFile: (path, data, options) =>
        path.endsWith("events.jsonl") && data.includes("slow")
          ? new Promise<void>(() => {})
          : base.appendFile(path, data, options),
    };
    const writer = makeWriter(root, {
      runId: "run-events-timeout",
      fileSystem: fs,
      writeTimeoutMs: 25,
    });
    await writer.start();

    await expect(
      withDeadline(writer.appendBackendEvent(message("slow"))),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    // Sticky: the next append rejects without touching the stream again.
    await expect(
      withDeadline(writer.appendBackendEvent(message("after"))),
    ).rejects.toBeInstanceOf(ArtifactWriterError);

    const final = await withDeadline(
      writer.finalize(makeOutcome(writer.runId)),
    );
    expect(final.status).toBe("failure");
    expect(final.error?.code).toBe("ARTIFACT_WRITE_ERROR");
    expect(final.artifacts.eventsFile).toBeUndefined();
  });
});

/* --------------------------------------------------------------------------
 * Native capture
 * ------------------------------------------------------------------------ */

describe("native capture", () => {
  test("is off by default and disabled capture is a no-op", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-native-off" });
    await writer.start();

    expect(await writer.appendNative({ hello: "world" })).toBe(false);
    expect(existsSync(writer.nativeFile)).toBe(false);

    const final = await writer.finalize(makeOutcome(writer.runId));
    expect(final.artifacts.nativeFile).toBeUndefined();
  });

  test("filters sensitive fields, known credentials and reasoning", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, {
      runId: "run-native-on",
      captureNative: true,
      platform: "linux",
      redactor: scrub,
    });
    await writer.start();

    expect(
      await writer.appendNative({
        apiKey: "sk-live-123",
        token: "abc",
        password: "hunter2",
        reasoning: "secret thoughts",
        thinking: "more thoughts",
        note: "known-credential-value",
        nested: { clientSecret: "zzz", keep: "ok" },
        list: [{ secret: "q" }],
      }),
    ).toBe(true);

    const raw = readFileSync(writer.nativeFile, "utf8");
    expect(raw).not.toContain("sk-live-123");
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("secret thoughts");
    expect(raw).not.toContain("known-credential-value");
    expect(raw).toContain("[REDACTED]");

    const persisted = readJson(writer.nativeFile) as {
      data: Record<string, unknown>;
    };
    expect(persisted.data.apiKey).toBe("[REDACTED]");
    expect(persisted.data.reasoning).toBeUndefined();
    expect(persisted.data.thinking).toBeUndefined();
    expect(
      (persisted.data.nested as Record<string, unknown>).clientSecret,
    ).toBe("[REDACTED]");
    expect((persisted.data.nested as Record<string, unknown>).keep).toBe("ok");

    const final = await writer.finalize(makeOutcome(writer.runId));
    expect(final.artifacts.nativeFile).toBe(writer.nativeFile);
  });

  test("Windows capture needs host-verified storage, otherwise unsupported", () => {
    const root = makeRoot();
    expect(() =>
      makeWriter(root, {
        runId: "run-win-native",
        captureNative: true,
        platform: "win32",
      }),
    ).toThrow(ArtifactWriterError);

    expect(() =>
      makeWriter(root, {
        runId: "run-win-native-ok",
        captureNative: true,
        platform: "win32",
        privateStorage: "host-verified",
      }),
    ).not.toThrow();
  });
});

/* --------------------------------------------------------------------------
 * Effective config
 * ------------------------------------------------------------------------ */

describe("effective config", () => {
  const validConfig = {
    schemaVersion: 1 as const,
    backend: "codex" as const,
    versions: {
      backendVersion: "2.1.333",
      sdkPackage: "@openai/codex-sdk",
      sdkVersion: "0.3.333",
    },
    sources: ["preinstalled" as const],
    capabilities: ["tools", "structured-output"],
  };

  test("writes a safe summary atomically", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-config" });
    await writer.start();
    await writer.writeEffectiveConfig(validConfig);

    const persisted = readJson(writer.effectiveConfigFile);
    expect(persisted).toEqual(validConfig);
    const leftovers = readdirSync(writer.runDir).filter((name) =>
      name.includes(".tmp-"),
    );
    expect(leftovers).toEqual([]);
  });

  test("rejects prompt, argv and other non-summary fields", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-config-extra" });
    await writer.start();

    await expect(
      writer.writeEffectiveConfig({
        ...validConfig,
        prompt: { requestFile: "/work/request.txt" },
        argv: ["--dangerous"],
      } as unknown as typeof validConfig),
    ).rejects.toBeInstanceOf(ContractValidationError);
    expect(existsSync(writer.effectiveConfigFile)).toBe(false);
  });

  test("redacts credential-looking values instead of persisting them", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-config-secret" });
    await writer.start();

    await writer.writeEffectiveConfig({
      ...validConfig,
      versions: { backendVersion: "sk-live-123" },
    });

    const raw = readFileSync(writer.effectiveConfigFile, "utf8");
    expect(raw).not.toContain("sk-live-123");
    const persisted = readJson(writer.effectiveConfigFile) as {
      versions: { backendVersion?: string };
    };
    expect(persisted.versions.backendVersion).toBe("[REDACTED]");
  });
});

/* --------------------------------------------------------------------------
 * Recovery scoping
 * ------------------------------------------------------------------------ */

describe("recovery", () => {
  test("a committed run recovers sealed without rewriting its outcome", async () => {
    const root = makeRoot();
    const original = makeWriter(root, { runId: "run-committed" });
    await original.start();
    const committed = await original.finalize(makeOutcome(original.runId));
    const before = readFileSync(original.resultFile, "utf8");
    const eventsBefore = readFileSync(original.eventsFile, "utf8");
    const recovered = makeWriter(root, {
      runId: original.runId,
      recovery: true,
    });
    await recovered.start();
    await expect(
      recovered.appendBackendEvent(message("late")),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    await expect(recovered.appendNative({ late: true })).rejects.toBeInstanceOf(
      ArtifactWriterError,
    );
    await expect(
      recovered.writeEffectiveConfig({
        schemaVersion: 1,
        backend: "codex",
        versions: {},
        sources: ["preinstalled"],
        capabilities: [],
      }),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    expect(
      await recovered.finalize(
        makeOutcome(original.runId, {
          status: "failure",
          conclusion: "failure",
        }),
      ),
    ).toEqual(committed);
    expect(readFileSync(original.resultFile, "utf8")).toBe(before);
    expect(readFileSync(original.eventsFile, "utf8")).toBe(eventsBefore);
  });

  test("finished without a matching result fails closed", async () => {
    for (const change of ["missing", "mismatch", "corrupt"]) {
      const root = makeRoot();
      const original = makeWriter(root, { runId: `run-${change}` });
      await original.start();
      const result = await original.finalize(makeOutcome(original.runId));
      if (change === "missing") rmSync(original.resultFile);
      else
        writeFileSync(
          original.resultFile,
          change === "corrupt"
            ? "{"
            : JSON.stringify({ ...result, durationMs: 999 }),
        );
      const before = readFileSync(original.eventsFile, "utf8");
      const recovered = makeWriter(root, {
        runId: original.runId,
        recovery: true,
      });
      await expect(recovered.start()).rejects.toBeInstanceOf(Error);
      await expect(
        recovered.appendBackendEvent(message("late")),
      ).rejects.toBeInstanceOf(ArtifactWriterError);
      await expect(
        recovered.finalize(makeOutcome(original.runId)),
      ).rejects.toBeInstanceOf(ArtifactWriterError);
      expect(readFileSync(original.eventsFile, "utf8")).toBe(before);
    }
  });

  test("an actual failed result commit cannot be reopened to switch outcomes", async () => {
    const root = makeRoot();
    const base = createNodeArtifactFileSystem();
    const original = makeWriter(root, {
      runId: "run-failed-commit",
      fileSystem: {
        ...base,
        async writeFile(path, data, options) {
          if (path.includes("result.json.tmp"))
            throw new Error("injected commit failure");
          await base.writeFile(path, data, options);
        },
      },
    });
    await original.start();
    await expect(
      original.finalize(makeOutcome(original.runId)),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    const recovered = makeWriter(root, {
      runId: original.runId,
      recovery: true,
    });
    await expect(recovered.start()).rejects.toBeInstanceOf(ArtifactWriterError);
    await expect(
      recovered.finalize(
        makeOutcome(original.runId, {
          status: "failure",
          conclusion: "failure",
        }),
      ),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    expect(existsSync(original.resultFile)).toBe(false);
    expect(
      (await original.readEvents()).filter(
        (event) => event.kind === "run.finished",
      ),
    ).toHaveLength(1);
  });

  test("a committed failure without a finished event still recovers sealed", async () => {
    const root = makeRoot();
    const base = createNodeArtifactFileSystem();
    const original = makeWriter(root, {
      runId: "run-failed-stream",
      fileSystem: {
        ...base,
        async appendFile(path, data, options) {
          if (data.includes('"kind":"message"'))
            throw new Error("injected event failure");
          await base.appendFile(path, data, options);
        },
      },
    });
    await original.start();
    await expect(
      original.appendBackendEvent(message("lost")),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    const committed = await original.finalize(makeOutcome(original.runId));
    expect(committed.artifacts.eventsFile).toBeUndefined();
    const recovered = makeWriter(root, {
      runId: original.runId,
      recovery: true,
    });
    await recovered.start();
    await expect(
      recovered.appendBackendEvent(message("late")),
    ).rejects.toBeInstanceOf(ArtifactWriterError);
    expect(await recovered.finalize(makeOutcome(original.runId))).toEqual(
      committed,
    );
  });

  test("recovery rejects incomplete tails and invalid event lifecycle or sequence", async () => {
    for (const change of [
      "fragment",
      "missing-newline",
      "sequence",
      "no-start",
      "after-finished",
      "duplicate-start",
    ]) {
      const root = makeRoot();
      const original = makeWriter(root, { runId: `run-${change}` });
      await original.start();
      const event = (await original.readEvents())[0]!;
      const line = JSON.stringify(event) + "\n";
      let text = line;
      if (change === "fragment") text += '{"schemaVersion":';
      if (change === "missing-newline") text = line.trimEnd();
      if (change === "sequence")
        text = JSON.stringify({ ...event, seq: 7 }) + "\n";
      if (change === "no-start")
        text =
          JSON.stringify({
            ...event,
            kind: "message",
            data: { role: "assistant", text: "x" },
          }) + "\n";
      if (change === "duplicate-start")
        text += JSON.stringify({ ...event, seq: 2 }) + "\n";
      if (change === "after-finished") {
        await original.finalize(makeOutcome(original.runId));
        text =
          readFileSync(original.eventsFile, "utf8") +
          JSON.stringify({
            ...event,
            seq: 3,
            kind: "message",
            data: { role: "assistant", text: "late" },
          }) +
          "\n";
      }
      writeFileSync(original.eventsFile, text);
      const recovered = makeWriter(root, {
        runId: original.runId,
        recovery: true,
      });
      await expect(recovered.start()).rejects.toBeInstanceOf(Error);
      expect(readFileSync(original.eventsFile, "utf8")).toBe(text);
    }
  });

  test("all stored artifact identities are bound to the marker and writer", async () => {
    for (const artifact of [
      "marker-run",
      "events-run",
      "events-backend",
      "result-run",
      "result-backend",
      "result-path",
      "config-backend",
      "native-run",
      "native-backend",
    ]) {
      const root = makeRoot();
      const original = makeWriter(root, {
        runId: "run-identities",
        captureNative: true,
        platform: "linux",
      });
      await original.start();
      await original.appendNative({ ok: true });
      await original.writeEffectiveConfig({
        schemaVersion: 1,
        backend: "codex",
        versions: {},
        sources: ["preinstalled"],
        capabilities: [],
      });
      await original.finalize(makeOutcome(original.runId));
      const file = artifact.startsWith("marker")
        ? original.runMetaFile
        : artifact.startsWith("events")
          ? original.eventsFile
          : artifact.startsWith("result")
            ? original.resultFile
            : artifact.startsWith("config")
              ? original.effectiveConfigFile
              : original.nativeFile;
      const text = readFileSync(file, "utf8");
      if (artifact === "result-path") {
        const result = JSON.parse(text);
        result.artifacts.eventsFile = join(root, "foreign", "events.jsonl");
        writeFileSync(file, JSON.stringify(result));
      } else
        writeFileSync(
          file,
          artifact.endsWith("run")
            ? text.replaceAll(original.runId, "run-foreign")
            : text.replaceAll('"codex"', '"codebuddy"'),
        );
      // Native is checked even when capture is not requested by the new writer.
      const recovered = makeWriter(root, {
        runId: original.runId,
        recovery: true,
      });
      await expect(recovered.start()).rejects.toBeInstanceOf(Error);
      if (artifact.startsWith("result"))
        await expect(recovered.readResult()).rejects.toBeInstanceOf(
          ContractValidationError,
        );
      if (artifact.startsWith("events"))
        await expect(recovered.readEvents()).rejects.toBeInstanceOf(
          ContractValidationError,
        );
    }
  });

  test("native recovery rejects invalid structure, sequence and trailing fragments", async () => {
    for (const change of [
      "shape",
      "sequence",
      "duplicate",
      "timestamp",
      "fragment",
    ]) {
      const root = makeRoot();
      const original = makeWriter(root, {
        runId: "run-native-invalid",
        captureNative: true,
        platform: "linux",
      });
      await original.start();
      await original.appendNative({ ok: true });
      const text = readFileSync(original.nativeFile, "utf8");
      const record = JSON.parse(text);
      if (change === "shape") delete record.data;
      if (change === "sequence") record.seq = 80;
      if (change === "timestamp") record.timestamp = "invalid";
      writeFileSync(
        original.nativeFile,
        change === "fragment"
          ? text + "{"
          : change === "duplicate"
            ? text + text
            : JSON.stringify(record) + "\n",
      );
      await expect(
        makeWriter(root, { runId: original.runId, recovery: true }).start(),
      ).rejects.toBeInstanceOf(Error);
    }
  });

  test("native recovery continues validated monotonic sequences", async () => {
    const root = makeRoot();
    const options = {
      runId: "run-native-resume",
      captureNative: true,
      platform: "linux",
    };
    const original = makeWriter(root, options);
    await original.start();
    await original.appendNative({ before: true });
    const recovered = makeWriter(root, { ...options, recovery: true });
    await recovered.start();
    await recovered.appendNative({ after: true });
    const result = await recovered.finalize(makeOutcome(recovered.runId));
    expect(
      readFileSync(recovered.nativeFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).seq),
    ).toEqual([1, 2]);
    expect(result.artifacts.nativeFile).toBe(recovered.nativeFile);
  });

  test("writer rejects foreign backend config, outcome and session events before writing", async () => {
    const writer = makeWriter(makeRoot());
    await writer.start();
    await expect(
      writer.writeEffectiveConfig({
        schemaVersion: 1,
        backend: "codebuddy",
        versions: {},
        sources: ["preinstalled"],
        capabilities: [],
      }),
    ).rejects.toBeInstanceOf(ContractValidationError);
    await expect(
      writer.finalize(makeOutcome(writer.runId, { backend: "codebuddy" })),
    ).rejects.toBeInstanceOf(ContractValidationError);
    await expect(
      writer.finalize(makeOutcome("run-foreign")),
    ).rejects.toBeInstanceOf(ContractValidationError);
    await expect(
      writer.appendBackendEvent({
        kind: "session.started",
        data: { session: { backend: "codebuddy", id: "thread" } },
      }),
    ).rejects.toBeInstanceOf(ContractValidationError);
    expect(existsSync(writer.effectiveConfigFile)).toBe(false);
    expect((await writer.readEvents()).map((event) => event.kind)).toEqual([
      "run.started",
    ]);
    await writer.finalize(makeOutcome(writer.runId));
  });

  test("reads only the current run and never a legacy fixed file", async () => {
    const root = makeRoot();
    const first = makeWriter(root, { runId: "run-old" });
    await first.start();
    await first.appendBackendEvent(message("from old run"));
    await first.finalize(makeOutcome(first.runId));

    // A legacy compatibility file must not be treated as this writer's result.
    writeFileSync(
      join(root, "claude-execution-output.json"),
      JSON.stringify([{ type: "legacy" }]),
    );

    const second = makeWriter(root, { runId: "run-new" });
    await second.start();

    expect(await second.readResult()).toBeNull();
    expect((await second.readEvents()).map((event) => event.kind)).toEqual([
      "run.started",
    ]);

    // The first writer still recovers its own committed run.
    const recovered = await first.readResult();
    expect(recovered?.runId).toBe("run-old");
    expect((await first.readEvents()).map((event) => event.kind)).toEqual([
      "run.started",
      "message",
      "run.finished",
    ]);
  });

  test("readResult is null before a result is committed", async () => {
    const root = makeRoot();
    const writer = makeWriter(root, { runId: "run-no-result" });
    expect(await writer.readResult()).toBeNull();
  });

  test("recovery verifies the run marker and resumes the stream", async () => {
    const root = makeRoot();
    const original = makeWriter(root, { runId: "run-recover" });
    await original.start({ backendVersion: "2.1.333" });
    await original.appendBackendEvent(message("before crash"));

    const recovered = makeWriter(root, {
      runId: "run-recover",
      recovery: true,
    });
    await recovered.start();
    // Recovery never appends a second run.started.
    expect((await recovered.readEvents()).map((event) => event.kind)).toEqual([
      "run.started",
      "message",
    ]);

    const final = await recovered.finalize(makeOutcome(recovered.runId));
    expect(final.status).toBe("success");
    const events = await recovered.readEvents();
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events.at(-1)?.kind).toBe("run.finished");
    expect((await recovered.readResult())?.runId).toBe("run-recover");
  });

  test("recovery rejects a missing marker", async () => {
    const root = makeRoot();
    mkdirSync(join(root, "run-no-marker"));
    const writer = makeWriter(root, {
      runId: "run-no-marker",
      recovery: true,
    });
    await expect(writer.start()).rejects.toBeInstanceOf(ArtifactWriterError);
  });

  test("recovery rejects a backend identity mismatch", async () => {
    const root = makeRoot();
    const original = makeWriter(root, { runId: "run-mismatch" });
    await original.start();

    const wrong = makeWriter(root, {
      runId: "run-mismatch",
      backend: "codebuddy",
      recovery: true,
    });
    await expect(wrong.start()).rejects.toBeInstanceOf(ArtifactWriterError);
  });
});
