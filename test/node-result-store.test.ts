import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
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
} from "../src/flows/node-result-store";
import type { NodeErrorRecord } from "../src/flows/node-meta";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function makeStore(): { store: NodeResultStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "node-result-store-"));
  roots.push(root);
  return {
    root,
    store: new NodeResultStore({
      runRoot: root,
      workflowRunId: "run-store-1",
      workflowId: "pr-review",
      workflowVersion: 1,
    }),
  };
}

const activation = {
  evaluated: true as const,
  result: true as const,
  evaluatedAt: "2026-12-11T02:00:00.000Z",
  reason: "always" as const,
  conditionDigest: null,
};

const errorRecord: NodeErrorRecord = {
  code: "NODE_FAILED",
  phase: "execution",
  message: "The node failed.",
  retryable: true,
  issues: [],
};

async function readyStore(
  store: NodeResultStore,
  nodeId = "router",
): Promise<void> {
  await store.createNode({ nodeId, nodeType: "agent" });
  await store.markReady(nodeId, activation);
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

    const ready = await store.markReady("router", activation);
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
