import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  NODE_META_MODE,
  NODE_TERMINAL_MODE,
  NodeResultStore,
  verifyNodeOutputs,
  type NodeResultStoreHooks,
} from "../src/flows/node-result-store";
import type { NodeErrorRecord, NodeMeta } from "../src/flows/node-meta";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function makeStore(hooks?: NodeResultStoreHooks): {
  store: NodeResultStore;
  root: string;
} {
  const root = mkdtempSync(join(tmpdir(), "node-result-store-"));
  roots.push(root);
  return {
    root,
    store: new NodeResultStore({
      runRoot: root,
      workflowRunId: "run-store-1",
      workflowId: "pr-review",
      workflowVersion: 1,
      ...(hooks === undefined ? {} : { hooks }),
    }),
  };
}

function makeActivation() {
  return {
    evaluated: true as const,
    result: true as const,
    evaluatedAt: new Date().toISOString(),
    reason: "always" as const,
    conditionDigest: null,
  };
}

const errorRecord: NodeErrorRecord = {
  code: "NODE_FAILED",
  phase: "execution",
  message: "The node failed.",
  retryable: true,
  issues: [],
};

function expectConsistentTerminalTiming(meta: NodeMeta): void {
  expect(meta.finishedAt).not.toBeNull();
  expect(meta.timing.totalMs).toBe(
    Math.max(0, Date.parse(meta.finishedAt!) - Date.parse(meta.enteredAt)),
  );
}
async function readyStore(
  store: NodeResultStore,
  nodeId = "router",
): Promise<void> {
  await store.createNode({ nodeId, nodeType: "agent" });
  await store.markReady(nodeId, makeActivation());
  await store.beginAttempt(nodeId, { kind: "initial", backend: "codex" });
}

async function succeededStore(
  store: NodeResultStore,
  nodeId = "router",
): Promise<void> {
  await readyStore(store, nodeId);
  await store.finalizeSucceeded(nodeId, {
    outputs: [
      {
        name: "selection",
        contract: "review-selection@1",
        canonical: true,
        value: { correctness: true },
      },
      {
        name: "summary",
        contract: "review-selection@1",
        canonical: false,
        derivedFrom: "selection",
        value: { status: "ok" },
      },
    ],
  });
}

describe("NodeResultStore lifecycle", () => {
  test("persists evaluated activation evidence atomically with activation failure", async () => {
    const { store } = makeStore();
    await store.createNode({ nodeId: "router", nodeType: "agent" });
    const activation = {
      evaluated: true as const,
      result: null,
      evaluatedAt: new Date().toISOString(),
      reason: "when" as const,
      conditionDigest: `sha256:${"a".repeat(64)}`,
    };
    const failed = await store.fail("router", {
      error: {
        code: "ACTIVATION_INVALID",
        phase: "activation",
        message: "The activation condition is invalid.",
        retryable: false,
        issues: [],
      },
      activation,
    });
    expect(failed.status).toBe("failed");
    expect(failed.activation).toEqual(activation);
    expect(failed.attempts).toEqual([]);
    expect((await store.readMeta("router")).activation).toEqual(activation);
  });
  test("creates pending nodes and advances revisions through ready, running and success", async () => {
    const { store } = makeStore();
    const pending = await store.createNode({
      nodeId: "router",
      nodeType: "agent",
    });
    expect(pending.status).toBe("pending");
    expect(pending.revision).toBe(1);
    expect(pending.outputs).toEqual({});
    expect(pending.currentAttempt).toBe(0);

    const ready = await store.markReady("router", makeActivation());
    expect(ready.status).toBe("ready");
    expect(ready.revision).toBe(2);

    const running = await store.beginAttempt("router", {
      kind: "initial",
      backend: "codex",
      sessionId: "session-1",
    });
    expect(running.status).toBe("running");
    expect(running.revision).toBe(3);
    expect(running.currentAttempt).toBe(1);
    expect(running.attempts[0]).toMatchObject({
      index: 1,
      kind: "initial",
      status: "running",
      resumeCount: 0,
    });

    const resumed = await store.recordResume("router");
    expect(resumed.revision).toBe(4);
    expect(resumed.attempts[0]!.resumeCount).toBe(1);
    await expect(store.recordResume("router")).rejects.toThrow("at most once");

    const succeeded = await store.finalizeSucceeded("router", {
      outputs: [
        {
          name: "selection",
          contract: "review-selection@1",
          canonical: true,
          value: { correctness: true },
        },
      ],
    });
    expect(succeeded.status).toBe("succeeded");
    expect(succeeded.revision).toBe(5);
    expect(succeeded.outputs.selection).toMatchObject({
      canonical: true,
      producedByAttempt: 1,
    });
    expect(existsSync(join(store.nodeDirectory("router"), "outputs"))).toBe(
      false,
    );
    expect(existsSync(store.outputPath("router", "selection"))).toBe(true);
    expect(
      readdirSync(store.nodeDirectory("router")).some((name) =>
        name.includes(".tmp-"),
      ),
    ).toBe(false);
    expect(
      existsSync(join(store.nodeDirectory("router"), "selection.json")),
    ).toBe(true);
  });

  test("supports skipped, failed and cancelled read models", async () => {
    const { store } = makeStore();
    await store.createNode({ nodeId: "skipped", nodeType: "agent" });
    await store.skip("skipped");
    const skipped = await store.readResult("skipped");
    expect(skipped.status).toBe("skipped");
    expect(skipped.outputs).toEqual({});
    expect(skipped.meta.error).toBeNull();

    await readyStore(store, "failed");
    await store.fail("failed", { error: errorRecord });
    const failed = await store.readResult("failed");
    expect(failed.status).toBe("failed");
    if (failed.status === "failed")
      expect(failed.error.code).toBe("NODE_FAILED");

    await readyStore(store, "cancelled");
    await store.cancel("cancelled", {
      error: { ...errorRecord, code: "NODE_CANCELLED", retryable: false },
    });
    const cancelled = await store.readResult("cancelled");
    expect(cancelled.status).toBe("cancelled");
  });

  test("derives each terminal totalMs from its persisted finishedAt", async () => {
    const { store } = makeStore();

    await store.createNode({ nodeId: "skip-timing", nodeType: "agent" });
    expectConsistentTerminalTiming(await store.skip("skip-timing"));

    await store.createNode({ nodeId: "fail-timing", nodeType: "agent" });
    await store.markReady("fail-timing", makeActivation());
    expectConsistentTerminalTiming(
      await store.fail("fail-timing", { error: errorRecord }),
    );

    await store.createNode({ nodeId: "cancel-timing", nodeType: "agent" });
    await store.markReady("cancel-timing", makeActivation());
    expectConsistentTerminalTiming(
      await store.cancel("cancel-timing", {
        error: { ...errorRecord, code: "NODE_CANCELLED", retryable: false },
      }),
    );

    await readyStore(store, "finish-timing");
    const finishedAttempt = await store.finishAttempt("finish-timing", {
      status: "failed",
    });
    expectConsistentTerminalTiming(finishedAttempt);
    expect(finishedAttempt.attempts[0]!.finishedAt).toBe(
      finishedAttempt.finishedAt,
    );

    await succeededStore(store, "success-timing");
    const succeeded = await store.readMeta("success-timing");
    expectConsistentTerminalTiming(succeeded);
    expect(succeeded.attempts[0]!.finishedAt).toBe(succeeded.finishedAt);
  });
  test("retry creates a new attempt while resume reuses the current attempt", async () => {
    const { store } = makeStore();
    await readyStore(store);
    await store.fail("router", { error: errorRecord });
    const firstFailure = await store.readMeta("router");
    expect(firstFailure.currentAttempt).toBe(1);
    expect(firstFailure.attempts).toHaveLength(1);

    const retry = await store.beginAttempt("router", {
      kind: "retry",
      backend: "codex",
    });
    expect(retry.currentAttempt).toBe(2);
    expect(retry.attempts).toHaveLength(2);
    expect(retry.attempts[0]!.status).toBe("failed");
    expect(retry.attempts[1]!.kind).toBe("retry");

    await store.recordResume("router");
    const resumed = await store.readMeta("router");
    expect(resumed.currentAttempt).toBe(2);
    expect(resumed.attempts).toHaveLength(2);
    expect(resumed.attempts[1]!.resumeCount).toBe(1);
  });

  test("recovers zero-attempt failed and cancelled nodes through prepareRetry", async () => {
    const { store } = makeStore();
    await store.createNode({ nodeId: "pending-failure", nodeType: "agent" });
    await store.fail("pending-failure", { error: errorRecord });
    expect((await store.readMeta("pending-failure")).attempts).toEqual([]);
    await expect(
      store.beginAttempt("pending-failure", {
        kind: "retry",
        backend: "codex",
      }),
    ).rejects.toThrow("prepareRetry");
    await store.prepareRetry("pending-failure", makeActivation());
    const pendingRecovered = await store.beginAttempt("pending-failure", {
      kind: "initial",
      backend: "codex",
    });
    expect(pendingRecovered.currentAttempt).toBe(1);
    expect(pendingRecovered.attempts[0]!.kind).toBe("initial");

    await store.createNode({ nodeId: "ready-failure", nodeType: "agent" });
    const readyFailureActivation = makeActivation();
    await store.markReady("ready-failure", readyFailureActivation);
    await store.fail("ready-failure", { error: errorRecord });
    await store.prepareRetry("ready-failure", makeActivation());
    const readyRecovered = await store.beginAttempt("ready-failure", {
      kind: "initial",
      backend: "codex",
    });
    expect(readyRecovered.currentAttempt).toBe(1);

    await store.createNode({ nodeId: "pending-cancel", nodeType: "agent" });
    const pendingCancelled = await store.cancel("pending-cancel", {
      error: { ...errorRecord, code: "NODE_CANCELLED", retryable: false },
    });
    expect(pendingCancelled.activation).toEqual({
      evaluated: false,
      result: null,
      evaluatedAt: null,
      reason: "cancelled-before-evaluation",
      conditionDigest: null,
    });
    await store.prepareRetry("pending-cancel", makeActivation());
    const pendingCancelRecovered = await store.beginAttempt("pending-cancel", {
      kind: "initial",
      backend: "codex",
    });
    expect(pendingCancelRecovered.currentAttempt).toBe(1);
    expect(pendingCancelRecovered.attempts[0]!.kind).toBe("initial");

    await store.createNode({ nodeId: "pre-attempt-cancel", nodeType: "agent" });
    const readyCancellationActivation = makeActivation();
    await store.markReady("pre-attempt-cancel", readyCancellationActivation);
    const readyCancelled = await store.cancel("pre-attempt-cancel", {
      error: { ...errorRecord, code: "NODE_CANCELLED", retryable: false },
    });
    expect(readyCancelled.activation).toEqual(readyCancellationActivation);
    await store.prepareRetry("pre-attempt-cancel", makeActivation());
    const cancelRecovered = await store.beginAttempt("pre-attempt-cancel", {
      kind: "initial",
      backend: "codex",
    });
    expect(cancelRecovered.currentAttempt).toBe(1);
    expect(cancelRecovered.attempts[0]!.kind).toBe("initial");
  });

  test("preserves a succeeded attempt when Host finalization fails", async () => {
    const { store } = makeStore();
    await readyStore(store);
    const finished = await store.finishAttempt("router", {
      status: "succeeded",
      durationMs: 5,
    });
    expect(finished.attempts[0]!.status).toBe("succeeded");
    const failed = await store.fail("router", { error: errorRecord });
    expect(failed.status).toBe("failed");
    expect(failed.attempts[0]!.status).toBe("succeeded");
    await expect(store.fail("router", { error: errorRecord })).rejects.toThrow(
      "Only pending, ready or running",
    );
    await expect(
      store.cancel("router", { error: errorRecord }),
    ).rejects.toThrow("Only pending, ready or running");
  });

  test("rejects ready-to-skipped transitions", async () => {
    const { store } = makeStore();
    await store.createNode({ nodeId: "ready-skip", nodeType: "agent" });
    await store.markReady("ready-skip", makeActivation());
    await expect(store.skip("ready-skip")).rejects.toThrow(
      "Only pending nodes",
    );
    await store.createNode({ nodeId: "pending-skip", nodeType: "agent" });
    expect((await store.skip("pending-skip")).status).toBe("skipped");
  });

  test("cleans up an exclusively created node directory when initial meta write fails", async () => {
    let failWrite = true;
    const { store } = makeStore({
      beforeWrite(path) {
        if (failWrite && path.includes("meta.json.tmp-")) {
          failWrite = false;
          throw new Error("injected initial write failure");
        }
      },
    });
    await expect(
      store.createNode({ nodeId: "retry-create", nodeType: "agent" }),
    ).rejects.toMatchObject({ code: "STORE_IO" });
    expect(existsSync(store.nodeDirectory("retry-create"))).toBe(false);
    await expect(
      store.createNode({ nodeId: "retry-create", nodeType: "agent" }),
    ).resolves.toMatchObject({ status: "pending" });
  });
  test("does not reopen succeeded nodes or overwrite terminal outputs", async () => {
    const { store } = makeStore();
    await succeededStore(store);
    const output = store.outputPath("router", "selection");
    const before = readFileSync(output, "utf8");
    await expect(
      store.beginAttempt("router", { kind: "retry", backend: "codex" }),
    ).rejects.toThrow("retryable failed/cancelled");
    await expect(
      store.finalizeSucceeded("router", {
        outputs: [
          {
            name: "selection",
            contract: "review-selection@1",
            canonical: true,
            value: { correctness: false },
          },
        ],
      }),
    ).rejects.toThrow("Only running nodes");
    expect(readFileSync(output, "utf8")).toBe(before);
  });
});

describe("NodeResultStore outputs and integrity", () => {
  test("atomically rolls back before meta commit and preserves the committed result after it", async () => {
    for (const label of ["write", "chmod", "rename"] as const) {
      let armed = false;
      const hooks: NodeResultStoreHooks = {
        beforeWrite(path) {
          if (armed && label === "write" && path.includes("meta.json.tmp-"))
            throw new Error("injected write failure");
        },
        beforeChmod(path) {
          if (armed && label === "chmod" && path.includes("meta.json.tmp-"))
            throw new Error("injected chmod failure");
        },
        beforeRename(_temporary, destination) {
          if (armed && label === "rename" && destination.endsWith("meta.json"))
            throw new Error("injected rename failure");
        },
      };
      const { store } = makeStore(hooks);
      await readyStore(store);
      armed = true;
      await expect(
        store.finalizeSucceeded("router", {
          outputs: [
            {
              name: "selection",
              contract: "review-selection@1",
              canonical: true,
              value: { correctness: true },
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "STORE_IO" });
      expect(existsSync(store.outputPath("router", "selection"))).toBe(false);
      expect((await store.readMeta("router")).status).toBe("running");
    }
    const warnings: string[] = [];
    const { store: committedStore } = makeStore({
      afterMetaRename() {
        throw new Error("injected post-commit audit failure");
      },
      onWarning(message) {
        warnings.push(message);
      },
    });
    await readyStore(committedStore);
    await expect(
      committedStore.finalizeSucceeded("router", {
        outputs: [
          {
            name: "selection",
            contract: "review-selection@1",
            canonical: true,
            value: { correctness: true },
          },
        ],
      }),
    ).resolves.toMatchObject({ status: "succeeded" });
    expect(existsSync(committedStore.outputPath("router", "selection"))).toBe(
      true,
    );
    expect(warnings).toHaveLength(1);
  });

  test("rejects stale expected attempts before writing final output", async () => {
    const { store } = makeStore();
    await readyStore(store);
    await store.fail("router", { error: errorRecord });
    await store.beginAttempt("router", { kind: "retry", backend: "codex" });

    await expect(
      store.finalizeSucceeded("router", {
        attemptIndex: 1,
        outputs: [
          {
            name: "selection",
            contract: "review-selection@1",
            canonical: true,
            value: { stale: true },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "STORE_ATTEMPT_INVALID" });
    const meta = await store.readMeta("router");
    expect(meta.status).toBe("running");
    expect(meta.currentAttempt).toBe(2);
    expect(meta.outputs).toEqual({});
    expect(existsSync(store.outputPath("router", "selection"))).toBe(false);
  });

  test("aborts after staging and before commit without changing running state", async () => {
    const controller = new AbortController();
    const { store } = makeStore({
      beforeChmod(path) {
        if (path.includes("meta.json.tmp-")) controller.abort();
      },
    });
    await readyStore(store);

    await expect(
      store.finalizeSucceeded("router", {
        attemptIndex: 1,
        signal: controller.signal,
        outputs: [
          {
            name: "selection",
            contract: "review-selection@1",
            canonical: true,
            value: { aborted: true },
          },
        ],
      }),
    ).rejects.toBeDefined();
    const meta = await store.readMeta("router");
    expect(meta.status).toBe("running");
    expect(meta.outputs).toEqual({});
    expect(existsSync(store.outputPath("router", "selection"))).toBe(false);
    expect(
      readdirSync(store.nodeDirectory("router")).filter((name) =>
        name.includes(".tmp-"),
      ),
    ).toEqual([]);
  });
  test("maps undefined, function and symbol output roots to STORE_OUTPUT_INVALID", async () => {
    for (const value of [undefined, () => 1, Symbol("bad")]) {
      const { store } = makeStore();
      await readyStore(store);
      await expect(
        store.finalizeSucceeded("router", {
          outputs: [
            {
              name: "selection",
              contract: "review-selection@1",
              canonical: true,
              value,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "STORE_OUTPUT_INVALID" });
    }
  });

  test("rejects supplied metadata that differs from the on-disk meta", async () => {
    const { store } = makeStore();
    await succeededStore(store);
    const meta = await store.readMeta("router");
    const directory = store.nodeDirectory("router");

    const alteredRevision = structuredClone(meta) as any;
    alteredRevision.revision += 1;
    await expect(
      verifyNodeOutputs(alteredRevision, directory),
    ).rejects.toMatchObject({
      code: "META_REVISION_INVALID",
    });

    const alteredBytes = structuredClone(meta) as any;
    alteredBytes.outputs.selection.bytes += 1;
    await expect(
      verifyNodeOutputs(alteredBytes, directory),
    ).rejects.toMatchObject({
      code: "META_OUTPUT_BYTES_MISMATCH",
    });

    const alteredDigest = structuredClone(meta) as any;
    alteredDigest.outputs.selection.digest = `sha256:${"b".repeat(64)}`;
    await expect(
      verifyNodeOutputs(alteredDigest, directory),
    ).rejects.toMatchObject({
      code: "META_OUTPUT_DIGEST_MISMATCH",
    });
  });

  test("rejects symlinked directory traversal before creating a node", async () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "node-result-store-symlink-"));
    roots.push(root);
    const outside = join(root, "outside");
    const runRoot = join(root, "run");
    mkdirSync(outside);
    symlinkSync(outside, runRoot, "dir");
    const store = new NodeResultStore({
      runRoot,
      workflowRunId: "run-symlink",
      workflowId: "pr-review",
      workflowVersion: 1,
    });
    await expect(
      store.createNode({ nodeId: "router", nodeType: "agent" }),
    ).rejects.toMatchObject({ code: "STORE_PATH_INVALID" });
  });
  test.skipIf(process.platform === "win32")(
    "rechecks replaced node directories before reads and retry cleanup",
    async () => {
      const { root, store } = makeStore();
      await readyStore(store);
      await store.fail("router", { error: errorRecord });
      const directory = store.nodeDirectory("router");
      const outside = join(root, "outside-node");
      mkdirSync(outside);
      writeFileSync(
        join(outside, "meta.json"),
        readFileSync(store.metaPath("router")),
      );
      writeFileSync(join(outside, "sentinel.json"), "{}", "utf8");

      chmodSync(store.metaPath("router"), NODE_META_MODE);
      rmSync(directory, { recursive: true, force: true });
      symlinkSync(outside, directory, "dir");

      await expect(store.readResult("router")).rejects.toMatchObject({
        code: "STORE_PATH_INVALID",
      });
      await expect(
        store.beginAttempt("router", { kind: "retry", backend: "codex" }),
      ).rejects.toMatchObject({
        code: "STORE_PATH_INVALID",
      });
      expect(existsSync(join(outside, "meta.json"))).toBe(true);
      expect(existsSync(join(outside, "sentinel.json"))).toBe(true);
    },
  );
  test("writes canonical and derived sibling JSON files with verified digests", async () => {
    const { store } = makeStore();
    await succeededStore(store);
    const verified = await store.verifyNodeOutputs("router");
    expect(Object.keys(verified)).toEqual(["selection", "summary"]);
    expect(verified.selection!.canonical).toBe(true);
    expect(verified.summary!.derivedFrom).toBe("selection");
    expect(lstatSync(store.outputPath("router", "selection")).isFile()).toBe(
      true,
    );
    expect(existsSync(join(store.nodeDirectory("router"), "outputs"))).toBe(
      false,
    );
  });

  test("does not resolve unregistered output names through Object.prototype", async () => {
    const { store } = makeStore();
    await succeededStore(store);
    writeFileSync(
      join(store.nodeDirectory("router"), "constructor.json"),
      JSON.stringify({ inherited: true }),
      "utf8",
    );

    const result = await store.readResult("router");
    expect(result.status).toBe("succeeded");
    if (result.status === "succeeded") {
      await expect(result.readOutput("constructor")).rejects.toMatchObject({
        code: "META_OUTPUT_MISSING",
      });
    }
  });

  test("rejects extra unregistered JSON outputs for succeeded nodes", async () => {
    const { store } = makeStore();
    await succeededStore(store);
    writeFileSync(
      join(store.nodeDirectory("router"), "stray.json"),
      JSON.stringify({ stray: true }),
      "utf8",
    );

    await expect(store.verifyNodeOutputs("router")).rejects.toMatchObject({
      code: "META_NONTERMINAL_RESIDUAL",
    });
  });

  test("binds output verification to the supplied meta node identity", async () => {
    const { store } = makeStore();
    await succeededStore(store);
    const meta = await store.readMeta("router");
    const otherDirectory = store.nodeDirectory("other");
    mkdirSync(otherDirectory);
    writeFileSync(
      join(otherDirectory, "meta.json"),
      readFileSync(store.metaPath("router")),
    );
    for (const name of ["selection", "summary"]) {
      writeFileSync(
        join(otherDirectory, `${name}.json`),
        readFileSync(store.outputPath("router", name)),
      );
      chmodSync(join(otherDirectory, `${name}.json`), NODE_TERMINAL_MODE);
    }
    chmodSync(join(otherDirectory, "meta.json"), NODE_TERMINAL_MODE);

    await expect(verifyNodeOutputs(meta, otherDirectory)).rejects.toMatchObject(
      {
        code: "STORE_PATH_INVALID",
      },
    );
  });
  test("ordinary ResultStore reads do not recompute output digests", async () => {
    const { store } = makeStore();
    await succeededStore(store);
    const output = store.outputPath("router", "selection");
    chmodSync(output, NODE_META_MODE);
    writeFileSync(output, JSON.stringify({ correctness: null }), "utf8");
    const result = await store.readResult("router");
    expect(result.status).toBe("succeeded");
    if (result.status === "succeeded")
      expect(await result.readCanonical()).toEqual({ correctness: null });
    await expect(store.verifyNodeOutputs("router")).rejects.toMatchObject({
      code: "META_OUTPUT_DIGEST_MISMATCH",
    });
  });

  test("enforces output size, total node size and meta size limits", async () => {
    const { store } = makeStore();
    await readyStore(store);
    await expect(
      store.finalizeSucceeded("router", {
        outputs: [
          {
            name: "selection",
            contract: "review-selection@1",
            canonical: true,
            value: "x".repeat(5 * 1024 * 1024),
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "META_OUTPUT_TOO_LARGE" });

    const totalStore = makeStore();
    await readyStore(totalStore.store);
    const large = "x".repeat(4 * 1024 * 1024);
    await expect(
      totalStore.store.finalizeSucceeded("router", {
        outputs: [
          {
            name: "selection",
            contract: "review-selection@1",
            canonical: true,
            value: large,
          },
          {
            name: "one",
            contract: "review-selection@1",
            canonical: false,
            derivedFrom: "selection",
            value: large,
          },
          {
            name: "two",
            contract: "review-selection@1",
            canonical: false,
            derivedFrom: "selection",
            value: large,
          },
          {
            name: "three",
            contract: "review-selection@1",
            canonical: false,
            derivedFrom: "selection",
            value: large,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "META_OUTPUT_TOTAL_TOO_LARGE" });

    const largeMetaStore = makeStore();
    await expect(
      largeMetaStore.store.createNode({
        nodeId: "large-meta",
        nodeType: "agent",
        dependencies: Array.from(
          { length: 30_000 },
          (_, index) => `dependency-${index}`,
        ),
      }),
    ).rejects.toMatchObject({ code: "META_TOO_LARGE" });
    expect(existsSync(largeMetaStore.store.nodeDirectory("large-meta"))).toBe(
      false,
    );
    await expect(
      largeMetaStore.store.createNode({
        nodeId: "large-meta",
        nodeType: "agent",
      }),
    ).resolves.toMatchObject({ status: "pending" });
  });

  test.skipIf(process.platform === "win32")(
    "rejects symlinked business outputs during integrity verification",
    async () => {
      const { root, store } = makeStore();
      await succeededStore(store);
      const output = store.outputPath("router", "selection");
      const target = join(root, "outside.json");
      writeFileSync(target, JSON.stringify({ correctness: true }), "utf8");
      chmodSync(output, NODE_META_MODE);
      unlinkSync(output);
      symlinkSync(target, output);
      await expect(store.verifyNodeOutputs("router")).rejects.toMatchObject({
        code: "META_OUTPUT_SYMLINK_REJECTED",
      });
    },
  );
  test("rejects output paths that are not terminal read-only on POSIX", async () => {
    const { store } = makeStore();
    await succeededStore(store);
    if (process.platform !== "win32") {
      expect(lstatSync(store.metaPath("router")).mode & 0o777).toBe(
        NODE_TERMINAL_MODE,
      );
      expect(
        lstatSync(store.outputPath("router", "selection")).mode & 0o777,
      ).toBe(NODE_TERMINAL_MODE);
    }
    const output = store.outputPath("router", "selection");
    chmodSync(output, NODE_META_MODE);
    if (process.platform !== "win32")
      await expect(store.verifyNodeOutputs("router")).rejects.toMatchObject({
        code: "META_OUTPUT_NOT_READ_ONLY",
      });
  });
});
