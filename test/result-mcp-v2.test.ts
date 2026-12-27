import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import {
  DEFAULT_MAX_JSONRPC_FRAME_BYTES,
  SUBMIT_RESULT_TOOL_NAME,
  UPDATE_RESULT_TOOL_NAME,
  type JsonRpcResponse,
  type ResultJsonRpcHandlerResult,
  type ResultTrustedConnectionLease,
} from "../src/mcp/result-broker";
import {
  commentReplyContract,
  parseLegacyPrReviewReport,
  type CommentReplyItem,
  type CommentReplyResult,
  type ResultContract,
  type ValidationResult,
} from "../src/mcp/result-contracts";
import {
  DEFAULT_RESULT_DRAFT_LIMITS,
  ResultDraft,
  type ResultDraftLimits,
} from "../src/mcp/result-draft";
import {
  MAX_NODE_RESULT_MCP_DIAGNOSTIC_BYTES,
  MAX_NODE_RESULT_MCP_DIAGNOSTIC_EVENTS,
  NodeResultMcpLifecycle,
  type NodeResultMcpConnectionLease,
  type NodeResultMcpTransport,
} from "../src/flows/node-result-mcp";
import {
  NodeResultStore,
  type NodeResultStoreHooks,
} from "../src/flows/node-result-store";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

class MemoryTransport implements NodeResultMcpTransport {
  started = false;
  closed = false;
  lastIdleTimeout: number | undefined;
  #epoch = 0;

  constructor(private readonly idleResult = true) {}

  async start(): Promise<void> {
    this.started = true;
  }

  openTrustedConnectionWindow(turnId: string): ResultTrustedConnectionLease {
    if (!this.started || this.closed) throw new Error("transport unavailable");
    this.#epoch += 1;
    return Object.freeze({ turnId, epoch: this.#epoch });
  }

  async waitForIdle(timeoutMs?: number): Promise<boolean> {
    this.lastIdleTimeout = timeoutMs;
    return this.idleResult;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

interface BlobItem {
  readonly kind: "blob";
  readonly body: string;
}

interface BlobResult {
  readonly blobs: readonly BlobItem[];
}

const blobContract: ResultContract<BlobItem, BlobResult, undefined, undefined> =
  Object.freeze({
    id: "test-blob@1",
    descriptor: Object.freeze({
      id: "test-blob@1",
      itemKinds: Object.freeze([
        Object.freeze({ kind: "blob", fields: Object.freeze(["body"]) }),
      ]),
      wholeRule: "Accepts blob items for limit tests.",
      description: "Internal lifecycle limit fixture.",
    }),
    schema: z.object({ kind: z.literal("blob"), body: z.string() }).strict(),
    validateItem(item: unknown): ValidationResult<BlobItem> {
      const parsed = z
        .object({ kind: z.literal("blob"), body: z.string().min(1) })
        .strict()
        .safeParse(item);
      return parsed.success
        ? { ok: true, value: Object.freeze(parsed.data) }
        : {
            ok: false,
            code: "invalid-item",
            message: "The blob item is invalid.",
            issues: [{ path: "item", message: "expected a non-empty body" }],
          };
    },
    validateResult(items: readonly BlobItem[]): ValidationResult<BlobResult> {
      return items.length === 0
        ? {
            ok: false,
            code: "missing-result",
            message: "At least one blob is required.",
            issues: [{ path: "items", message: "expected at least one item" }],
          }
        : {
            ok: true,
            value: Object.freeze({ blobs: Object.freeze([...items]) }),
          };
    },
  });

function makeStore(hooks?: NodeResultStoreHooks): NodeResultStore {
  const root = mkdtempSync(join(tmpdir(), "result-mcp-v2-"));
  roots.push(root);
  return new NodeResultStore({
    runRoot: root,
    workflowRunId: "run-result-mcp-v2",
    workflowId: "pr-review",
    workflowVersion: 2,
    ...(hooks === undefined ? {} : { hooks }),
  });
}

function activation() {
  return {
    evaluated: true as const,
    result: true as const,
    evaluatedAt: new Date().toISOString(),
    reason: "always" as const,
    conditionDigest: null,
  };
}

async function runningAttempt(store: NodeResultStore, nodeId = "router") {
  await store.createNode({ nodeId, nodeType: "agent" });
  await store.markReady(nodeId, activation());
  await store.beginAttempt(nodeId, { kind: "initial", backend: "codex" });
}

async function makeLifecycle(
  store: NodeResultStore,
  nodeId = "router",
  limits?: Partial<ResultDraftLimits>,
  testOptions: { idleResult?: boolean; idleTimeoutMs?: number } = {},
) {
  const meta = await store.readMeta(nodeId);
  const transport = new MemoryTransport(testOptions.idleResult ?? true);
  const lifecycle = new NodeResultMcpLifecycle<
    CommentReplyItem,
    CommentReplyResult,
    undefined,
    undefined
  >({
    store,
    nodeId,
    attemptIndex: meta.currentAttempt,
    socketPath: join(store.runRoot, `${nodeId}-${meta.currentAttempt}.sock`),
    outputName: "selection",
    contract: commentReplyContract,
    binding: {
      itemContractId: commentReplyContract.id,
      resultContractId: commentReplyContract.id,
      itemContext: undefined,
      resultContext: undefined,
    },
    ...(limits === undefined ? {} : { limits }),
    ...(testOptions.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: testOptions.idleTimeoutMs }),
    transportFactory: () => transport,
  });
  return { lifecycle, transport };
}

async function makeBlobLifecycle(
  store: NodeResultStore,
  limits?: Partial<ResultDraftLimits>,
) {
  const meta = await store.readMeta("blob-node");
  const transport = new MemoryTransport();
  const lifecycle = new NodeResultMcpLifecycle<
    BlobItem,
    BlobResult,
    undefined,
    undefined
  >({
    store,
    nodeId: "blob-node",
    attemptIndex: meta.currentAttempt,
    socketPath: join(store.runRoot, `blob-node-${meta.currentAttempt}.sock`),
    outputName: "blobs",
    contract: blobContract,
    binding: {
      itemContractId: blobContract.id,
      resultContractId: blobContract.id,
      itemContext: undefined,
      resultContext: undefined,
    },
    ...(limits === undefined ? {} : { limits }),
    transportFactory: () => transport,
  });
  return { lifecycle, transport };
}

async function makeAbortingLifecycle(
  store: NodeResultStore,
  controller: AbortController,
  id: string,
  missingOnFirstValidation = false,
) {
  let validations = 0;
  const contract = Object.freeze({
    ...commentReplyContract,
    id,
    validateResult: async (
      items: readonly CommentReplyItem[],
    ): Promise<ValidationResult<CommentReplyResult>> => {
      validations += 1;
      if (missingOnFirstValidation && validations === 1) {
        return await commentReplyContract.validateResult([], undefined);
      }
      controller.abort();
      return await commentReplyContract.validateResult(items, undefined);
    },
  });
  const meta = await store.readMeta("router");
  const transport = new MemoryTransport();
  const lifecycle = new NodeResultMcpLifecycle<
    CommentReplyItem,
    CommentReplyResult,
    undefined,
    undefined
  >({
    store,
    nodeId: "router",
    attemptIndex: meta.currentAttempt,
    socketPath: join(store.runRoot, `router-${meta.currentAttempt}.sock`),
    outputName: "selection",
    contract,
    binding: {
      itemContractId: contract.id,
      resultContractId: contract.id,
      itemContext: undefined,
      resultContext: undefined,
    },
    transportFactory: () => transport,
  });
  return { lifecycle, transport };
}
function responseBody(response: JsonRpcResponse | undefined) {
  if (response === undefined || "error" in response) {
    throw new Error("expected a successful JSON-RPC envelope");
  }
  return response.result as {
    isError: boolean;
    structuredContent: {
      ok: boolean;
      receipt?: {
        operation: string;
        requestId: string;
        resultId: string;
        state: string;
        revision: number;
      };
      error?: { code: string; message: string; issues: readonly unknown[] };
    };
  };
}

function toolRequest(id: number, name: string, args: Record<string, unknown>) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

function submitRequest(id: number, requestId: string, body: string) {
  return toolRequest(id, SUBMIT_RESULT_TOOL_NAME, {
    requestId,
    item: { kind: "reply", body },
  });
}

async function call(
  lifecycle: NodeResultMcpLifecycle<any, any, any, any>,
  lease: NodeResultMcpConnectionLease | undefined,
  request: object,
): Promise<ReturnType<typeof responseBody>> {
  const response: ResultJsonRpcHandlerResult = await lifecycle.handleRequest(
    request as never,
    lease,
  );
  return responseBody(response);
}

function resumeSession() {
  return { backend: "codex" as const, id: "session-codex" };
}

describe("NodeResultMcpLifecycle draft and finalize", () => {
  test("validates immediately and preserves idempotent/conflicting requests", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    await lifecycle.start();
    const lease = await lifecycle.openTrustedTurn("initial");

    const first = await call(
      lifecycle,
      lease,
      submitRequest(1, "submit-1", "First reply"),
    );
    expect(first.structuredContent.receipt).toMatchObject({
      resultId: "result-1",
      state: "accepted",
      revision: 1,
    });
    const state = lifecycle.promptState();
    expect(state.active).toEqual([
      { resultId: "result-1", kind: "reply", revision: 1 },
    ]);
    expect(JSON.stringify(state)).not.toContain("First reply");
    lifecycle.recordPrompt(1, state);
    expect(lifecycle.getDiagnostics().events.at(-1)).toMatchObject({
      type: "prompt",
      contractId: commentReplyContract.id,
      promptVersion: 1,
      activeCounts: { reply: 1 },
    });
    const replay = await call(
      lifecycle,
      lease,
      submitRequest(2, "submit-1", "First reply"),
    );
    expect(replay.structuredContent.receipt).toEqual(
      first.structuredContent.receipt,
    );
    expect(
      (
        await call(
          lifecycle,
          lease,
          submitRequest(3, "submit-1", "Different reply"),
        )
      ).structuredContent.error?.code,
    ).toBe("request-conflict");
    expect(
      (await call(lifecycle, lease, submitRequest(4, "invalid", " ")))
        .structuredContent.error?.code,
    ).toBe("invalid-item");
    expect(lifecycle.draftEntryCount).toBe(1);
    expect(lifecycle.draftRequestCount).toBe(1);
  });

  test("supports full replace and withdraw with increasing revisions", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    await lifecycle.start();
    const lease = await lifecycle.openTrustedTurn("initial");
    await call(lifecycle, lease, submitRequest(1, "submit", "First"));

    expect(
      (
        await call(
          lifecycle,
          lease,
          toolRequest(2, UPDATE_RESULT_TOOL_NAME, {
            requestId: "replace",
            resultId: "result-1",
            operation: "replace",
            item: { kind: "reply", body: "Second" },
          }),
        )
      ).structuredContent.receipt,
    ).toMatchObject({ state: "replaced", revision: 2 });
    expect(
      (
        await call(
          lifecycle,
          lease,
          toolRequest(3, UPDATE_RESULT_TOOL_NAME, {
            requestId: "withdraw",
            resultId: "result-1",
            operation: "withdraw",
          }),
        )
      ).structuredContent.receipt,
    ).toMatchObject({ state: "withdrawn", revision: 3 });
    expect(lifecycle.draftEntryCount).toBe(0);
  });

  test("finalizes exactly one canonical output with attempt provenance", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    await lifecycle.start();
    const lease = await lifecycle.openTrustedTurn("initial");
    await call(lifecycle, lease, submitRequest(1, "submit", "Final reply"));

    const finalized = await lifecycle.finalize();
    expect(finalized.meta.status).toBe("succeeded");
    expect(Object.keys(finalized.meta.outputs)).toEqual(["selection"]);
    expect(finalized.meta.outputs.selection).toMatchObject({
      canonical: true,
      contract: commentReplyContract.id,
      producedByAttempt: 1,
    });
    expect(finalized.canonical).toMatchObject({
      name: "selection",
      canonical: true,
      producedByAttempt: 1,
    });
    const result = await store.readResult<CommentReplyResult>("router");
    expect(result.status).toBe("succeeded");
    if (result.status === "succeeded") {
      expect(await result.readCanonical()).toEqual({
        reply: { kind: "reply", body: "Final reply" },
      });
    }
  });
});
describe("NodeResultMcpLifecycle trust and resume", () => {
  test("denies by default, ignores request metadata and rejects stale/cross-node leases", async () => {
    const store = makeStore();
    await runningAttempt(store, "router");
    const nodeA = await makeLifecycle(store, "router");
    await nodeA.lifecycle.start();

    expect(
      (
        await call(nodeA.lifecycle, undefined, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: SUBMIT_RESULT_TOOL_NAME,
            arguments: {
              requestId: "spoofed",
              item: { kind: "reply", body: "must not be written" },
              _meta: { "x-codex-turn-metadata": { thread_source: "user" } },
            },
          },
        } as never)
      ).structuredContent.error?.code,
    ).toBe("forbidden");

    const staleLease = await nodeA.lifecycle.openTrustedTurn("initial");
    expect(
      (
        await call(nodeA.lifecycle, staleLease, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: SUBMIT_RESULT_TOOL_NAME,
            arguments: {
              requestId: "trusted",
              item: { kind: "reply", body: "trusted by connection" },
              _meta: { "x-codex-turn-metadata": { thread_source: "subagent" } },
            },
          },
        } as never)
      ).isError,
    ).toBe(false);

    const currentLease = await nodeA.lifecycle.openTrustedTurn("resume");
    expect(currentLease.epoch).toBeGreaterThan(staleLease.epoch);
    expect(
      (
        await call(
          nodeA.lifecycle,
          staleLease,
          submitRequest(3, "stale", "stale lease"),
        )
      ).structuredContent.error?.code,
    ).toBe("forbidden");

    await runningAttempt(store, "judge");
    const nodeB = await makeLifecycle(store, "judge");
    await nodeB.lifecycle.start();
    const nodeBLease = await nodeB.lifecycle.openTrustedTurn("initial");
    expect(
      (
        await call(
          nodeA.lifecycle,
          nodeBLease,
          submitRequest(4, "cross-node", "cross node"),
        )
      ).structuredContent.error?.code,
    ).toBe("forbidden");
  });

  test("resumes missing-result once on the same attempt, draft and session", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    const resumes: Array<{ backend: string; id: string } | undefined> = [];
    const leases: NodeResultMcpConnectionLease[] = [];
    const result = await lifecycle.execute(
      async (resume) => {
        resumes.push(resume === undefined ? undefined : { ...resume });
        leases.push(lifecycle.currentConnectionLease!);
        if (resume !== undefined) {
          await call(
            lifecycle,
            lifecycle.currentConnectionLease,
            submitRequest(1, "resume-submit", "Recovered reply"),
          );
        }
        return { status: "success" as const, session: resumeSession() };
      },
      new AbortController().signal,
      {
        backend: "codex",
        maxResumes: 1,
        errors: new Set(["RESULT_MISSING", "RESULT_INVALID"]),
      },
    );
    expect(result.status).toBe("succeeded");
    if (result.status === "succeeded") {
      expect(result.resumeCount).toBe(1);
      expect(result.meta.attempts[0]!.resumeCount).toBe(1);
    }
    expect(resumes).toEqual([undefined, resumeSession()]);
    expect(leases[1]!.epoch).toBeGreaterThan(leases[0]!.epoch);
  });

  test("resumes invalid-item once by updating the same draft", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    const sessions: Array<string | undefined> = [];
    const result = await lifecycle.execute(
      async (resume) => {
        sessions.push(resume?.id);
        const lease = lifecycle.currentConnectionLease;
        if (resume === undefined) {
          await call(lifecycle, lease, submitRequest(1, "summary", "First"));
          await call(lifecycle, lease, submitRequest(2, "extra", "Second"));
        } else {
          await call(
            lifecycle,
            lease,
            toolRequest(3, UPDATE_RESULT_TOOL_NAME, {
              requestId: "withdraw-extra",
              resultId: "result-2",
              operation: "withdraw",
            }),
          );
        }
        return { status: "success" as const, session: resumeSession() };
      },
      new AbortController().signal,
      {
        backend: "codex",
        maxResumes: 1,
        errors: new Set(["RESULT_MISSING", "RESULT_INVALID"]),
      },
    );
    expect(result.status).toBe("succeeded");
    if (result.status === "succeeded") expect(result.resumeCount).toBe(1);
    expect(sessions).toEqual([undefined, "session-codex"]);
  });

  test("stops after one resume when the corrected draft is still missing", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    let calls = 0;
    const result = await lifecycle.execute(
      async () => {
        calls += 1;
        return { status: "success" as const, session: resumeSession() };
      },
      new AbortController().signal,
      {
        backend: "codex",
        maxResumes: 1,
        errors: new Set(["RESULT_MISSING", "RESULT_INVALID"]),
      },
    );
    expect(calls).toBe(2);
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.resumeCount).toBe(1);
      expect(result.error.code).toBe("RESULT_MISSING");
    }
    expect((await store.readMeta("router")).attempts[0]!.resumeCount).toBe(1);
  });

  test.each([
    ["absent", undefined, "RESULT_MISSING", "session-unavailable"],
    [
      "blank",
      { backend: "codex", id: " " },
      "RESULT_MISSING",
      "session-unavailable",
    ],
    ["excluded", resumeSession(), "RESULT_INVALID", "not-configured"],
  ] as const)(
    "skips a resend with %s session or policy",
    async (_name, session, allowed, decision) => {
      const store = makeStore();
      await runningAttempt(store);
      const { lifecycle } = await makeLifecycle(store);
      let turns = 0;
      const result = await lifecycle.execute(
        async () => {
          turns++;
          return {
            status: "success",
            ...(session === undefined ? {} : { session }),
          };
        },
        new AbortController().signal,
        { backend: "codex", maxResumes: 1, errors: new Set([allowed]) },
      );
      expect(turns).toBe(1);
      expect(result).toMatchObject({ status: "failed", resumeCount: 0 });
      expect(
        lifecycle
          .getDiagnostics()
          .events.filter(({ type }) => type === "resume"),
      ).toEqual([
        expect.objectContaining({
          phase: "skipped",
          decision,
          errorCode: "RESULT_MISSING",
          originalErrorCode: "missing-result",
          resumeCount: 0,
        }),
      ]);
    },
  );

  test("does not resume for non-resumable errors", async () => {
    for (const code of ["limit-exceeded", "internal-error"] as const) {
      const store = makeStore();
      await runningAttempt(store);
      const contract = Object.freeze({
        ...commentReplyContract,
        id: `test-${code}@1`,
        validateResult: (): ValidationResult<CommentReplyResult> => ({
          ok: false,
          code,
          message: `Synthetic ${code}.`,
          issues: [{ path: "items", message: `synthetic ${code}` }],
        }),
      });
      const lifecycle = new NodeResultMcpLifecycle<
        CommentReplyItem,
        CommentReplyResult,
        undefined,
        undefined
      >({
        store,
        nodeId: "router",
        attemptIndex: 1,
        socketPath: join(store.runRoot, "router-1.sock"),
        outputName: "selection",
        contract,
        binding: {
          itemContractId: contract.id,
          resultContractId: contract.id,
          itemContext: undefined,
          resultContext: undefined,
        },
        transportFactory: () => new MemoryTransport(),
      });
      let calls = 0;
      const result = await lifecycle.execute(async () => {
        calls += 1;
        await call(
          lifecycle,
          lifecycle.currentConnectionLease,
          submitRequest(1, "submit", "Valid item"),
        );
        return { status: "success" as const, session: resumeSession() };
      }, new AbortController().signal);
      expect(calls).toBe(1);
      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.resumeCount).toBe(0);
        expect(result.error.code).toBe(
          code === "limit-exceeded"
            ? "RESULT_LIMIT_EXCEEDED"
            : "RESULT_INTERNAL",
        );
      }
    }
  });

  test("retry creates a fresh draft and socket and records the new attempt", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const first = await makeLifecycle(store);
    expect(
      (
        await first.lifecycle.execute(
          async () => ({ status: "failure" as const }),
          new AbortController().signal,
        )
      ).status,
    ).toBe("failed");
    await store.beginAttempt("router", { kind: "retry", backend: "codex" });
    const second = await makeLifecycle(store);
    expect(second.lifecycle.socketPath).not.toBe(first.lifecycle.socketPath);
    await second.lifecycle.start();
    const lease = await second.lifecycle.openTrustedTurn("initial");
    expect(
      (
        await call(
          second.lifecycle,
          lease,
          submitRequest(1, "same-request-id", "Retry reply"),
        )
      ).structuredContent.receipt,
    ).toMatchObject({ resultId: "result-1", revision: 1 });
    const finalized = await second.lifecycle.finalize();
    expect(finalized.meta.currentAttempt).toBe(2);
    expect(finalized.meta.outputs.selection?.producedByAttempt).toBe(2);
  });
});
describe("NodeResultMcpLifecycle limits and diagnostics", () => {
  test("publishes and enforces every default draft and frame limit", async () => {
    expect(DEFAULT_RESULT_DRAFT_LIMITS).toEqual({
      maxRequestIdChars: 128,
      maxResultIdChars: 64,
      maxRequests: 1_000,
      maxItemBytes: 64 * 1024,
      maxTotalBytes: 512 * 1024,
      maxItems: 256,
    });
    expect(DEFAULT_MAX_JSONRPC_FRAME_BYTES).toBe(2 * 1024 * 1024);

    const requestStore = makeStore();
    await runningAttempt(requestStore);
    const requestCase = await makeLifecycle(requestStore);
    await requestCase.lifecycle.start();
    const requestLease = await requestCase.lifecycle.openTrustedTurn("initial");
    for (let index = 1; index <= 500; index += 1) {
      const submitted = await call(
        requestCase.lifecycle,
        requestLease,
        submitRequest(index * 2 - 1, `submit-${index}`, `body-${index}`),
      );
      await call(
        requestCase.lifecycle,
        requestLease,
        toolRequest(index * 2, UPDATE_RESULT_TOOL_NAME, {
          requestId: `withdraw-${index}`,
          resultId: submitted.structuredContent.receipt!.resultId,
          operation: "withdraw",
        }),
      );
    }
    expect(requestCase.lifecycle.draftRequestCount).toBe(1_000);
    expect(
      (
        await call(
          requestCase.lifecycle,
          requestLease,
          submitRequest(1_001, "over-request-limit", "body"),
        )
      ).structuredContent.error?.code,
    ).toBe("limit-exceeded");

    const idStore = makeStore();
    await runningAttempt(idStore);
    const idCase = await makeLifecycle(idStore);
    await idCase.lifecycle.start();
    const idLease = await idCase.lifecycle.openTrustedTurn("initial");
    expect(
      (
        await call(
          idCase.lifecycle,
          idLease,
          submitRequest(1, "r".repeat(128), "body"),
        )
      ).isError,
    ).toBe(false);
    expect(
      (
        await call(
          idCase.lifecycle,
          idLease,
          toolRequest(2, UPDATE_RESULT_TOOL_NAME, {
            requestId: "r".repeat(129),
            resultId: "result-1",
            operation: "withdraw",
          }),
        )
      ).structuredContent.error?.code,
    ).toBe("invalid-request");
    expect(
      (
        await call(
          idCase.lifecycle,
          idLease,
          toolRequest(3, UPDATE_RESULT_TOOL_NAME, {
            requestId: "long-result",
            resultId: "r".repeat(65),
            operation: "withdraw",
          }),
        )
      ).structuredContent.error?.code,
    ).toBe("invalid-request");

    const itemsStore = makeStore();
    await runningAttempt(itemsStore);
    const itemsCase = await makeLifecycle(itemsStore);
    await itemsCase.lifecycle.start();
    const itemsLease = await itemsCase.lifecycle.openTrustedTurn("initial");
    for (let index = 1; index <= 256; index += 1) {
      await call(
        itemsCase.lifecycle,
        itemsLease,
        submitRequest(index, `item-${index}`, `body-${index}`),
      );
    }
    expect(
      (
        await call(
          itemsCase.lifecycle,
          itemsLease,
          submitRequest(257, "item-257", "body"),
        )
      ).structuredContent.error?.code,
    ).toBe("limit-exceeded");

    const overhead = Buffer.byteLength(
      JSON.stringify({ body: "", kind: "blob" }),
      "utf8",
    );
    const exactBody = "x".repeat(64 * 1024 - overhead);
    const itemBytesStore = makeStore();
    await runningAttempt(itemBytesStore, "blob-node");
    const itemBytes = await makeBlobLifecycle(itemBytesStore);
    await itemBytes.lifecycle.start();
    const itemLease = await itemBytes.lifecycle.openTrustedTurn("initial");
    expect(
      (
        await call(
          itemBytes.lifecycle,
          itemLease,
          toolRequest(1, SUBMIT_RESULT_TOOL_NAME, {
            requestId: "exact-item",
            item: { kind: "blob", body: exactBody },
          }),
        )
      ).isError,
    ).toBe(false);
    expect(
      (
        await call(
          itemBytes.lifecycle,
          itemLease,
          toolRequest(2, SUBMIT_RESULT_TOOL_NAME, {
            requestId: "over-item",
            item: { kind: "blob", body: `${exactBody}x` },
          }),
        )
      ).structuredContent.error?.code,
    ).toBe("limit-exceeded");

    const totalStore = makeStore();
    await runningAttempt(totalStore, "blob-node");
    const total = await makeBlobLifecycle(totalStore);
    await total.lifecycle.start();
    const totalLease = await total.lifecycle.openTrustedTurn("initial");
    for (let index = 1; index <= 8; index += 1) {
      await call(
        total.lifecycle,
        totalLease,
        toolRequest(index, SUBMIT_RESULT_TOOL_NAME, {
          requestId: `total-${index}`,
          item: { kind: "blob", body: "x".repeat(60 * 1024) },
        }),
      );
    }
    expect(
      (
        await call(
          total.lifecycle,
          totalLease,
          toolRequest(9, SUBMIT_RESULT_TOOL_NAME, {
            requestId: "total-9",
            item: { kind: "blob", body: "x".repeat(60 * 1024) },
          }),
        )
      ).structuredContent.error?.code,
    ).toBe("limit-exceeded");
  });

  test("records only redacted control-plane diagnostics", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    await lifecycle.start();
    const lease = await lifecycle.openTrustedTurn("initial");
    const secret = `ghp_${"a".repeat(36)}`;
    await call(lifecycle, lease, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: SUBMIT_RESULT_TOOL_NAME,
        arguments: {
          requestId: `request-${secret}`,
          item: {
            kind: "reply",
            body: "Authorization: Bearer super-secret-item-value",
          },
        },
        _meta: {
          prompt: "private prompt body",
          authorization: `Bearer ${secret}`,
        },
      },
    } as never);
    await lifecycle.finalize();

    const diagnostics = lifecycle.getDiagnostics();
    const serialized = JSON.stringify(diagnostics.events);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("super-secret-item-value");
    expect(serialized).not.toContain("private prompt body");
    expect(serialized).not.toContain("Authorization");
    expect(diagnostics.events.some(({ type }) => type === "tool")).toBe(true);
    expect(diagnostics.events.some(({ type }) => type === "finalize")).toBe(
      true,
    );
    const allowed = new Set([
      "type",
      "at",
      "phase",
      "turnId",
      "epoch",
      "toolName",
      "requestId",
      "resultId",
      "operation",
      "receiptState",
      "revision",
      "errorCode",
      "issueCount",
      "resumeCount",
    ]);
    for (const event of diagnostics.events) {
      for (const key of Object.keys(event)) expect(allowed.has(key)).toBe(true);
    }
  });

  test("keeps v1 ResultDraft and legacy report parsing available", async () => {
    const draft = new ResultDraft({
      contract: commentReplyContract,
      itemContext: undefined,
      resultContext: undefined,
    });
    draft.submitResult({
      requestId: "legacy-draft",
      item: { kind: "reply", body: "Legacy result" },
    });
    expect((await draft.finalize()).value.reply.body).toBe("Legacy result");
    const legacy = await parseLegacyPrReviewReport(
      JSON.stringify({ summary: "Legacy summary", findings: [] }),
    );
    expect(legacy.ok).toBe(true);
    if (legacy.ok) expect(legacy.value.summary.body).toBe("Legacy summary");
  });
});

describe("NodeResultMcpLifecycle review regressions", () => {
  test("stale attempt cannot finalize after a retry becomes current", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const oldAttempt = await makeLifecycle(store);
    await oldAttempt.lifecycle.start();
    const lease = await oldAttempt.lifecycle.openTrustedTurn("initial");
    await call(
      oldAttempt.lifecycle,
      lease,
      submitRequest(1, "old-submit", "Old attempt result"),
    );
    await store.fail("router", {
      error: {
        code: "RESULT_EXECUTION_FAILED",
        phase: "execution",
        message: "Force retry.",
        retryable: true,
        issues: [],
      },
    });
    await store.beginAttempt("router", { kind: "retry", backend: "codex" });

    await expect(oldAttempt.lifecycle.finalize()).rejects.toMatchObject({
      code: "STORE_ATTEMPT_INVALID",
    });
    const meta = await store.readMeta("router");
    expect(meta.status).toBe("running");
    expect(meta.currentAttempt).toBe(2);
    expect(meta.outputs).toEqual({});
    expect(
      await Bun.file(store.outputPath("router", "selection")).exists(),
    ).toBe(false);
    const entries = await Array.fromAsync(
      new Bun.Glob("*").scan(store.nodeDirectory("router")),
    );
    expect(entries.sort()).toEqual(["meta.json"]);
  });

  test("initial-turn abort before meta commit cancels without output", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const controller = new AbortController();
    const { lifecycle } = await makeAbortingLifecycle(
      store,
      controller,
      "abort-initial@1",
    );
    const result = await lifecycle.execute(async () => {
      await call(
        lifecycle,
        lifecycle.currentConnectionLease,
        submitRequest(1, "abort-initial", "Valid but aborted"),
      );
      return { status: "success" as const, session: resumeSession() };
    }, controller.signal);
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.code).toBe("NODE_CANCELLED");
    }
    const meta = await store.readMeta("router");
    expect(meta.status).toBe("cancelled");
    expect(meta.outputs).toEqual({});
    expect(
      await Bun.file(store.outputPath("router", "selection")).exists(),
    ).toBe(false);
  });

  test("resume-turn abort before meta commit cancels without output", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const controller = new AbortController();
    const { lifecycle } = await makeAbortingLifecycle(
      store,
      controller,
      "abort-resume@1",
      true,
    );
    const result = await lifecycle.execute(
      async (resume) => {
        if (resume !== undefined) {
          await call(
            lifecycle,
            lifecycle.currentConnectionLease,
            submitRequest(1, "abort-resume", "Valid but aborted"),
          );
        }
        return { status: "success" as const, session: resumeSession() };
      },
      controller.signal,
      {
        backend: "codex",
        maxResumes: 1,
        errors: new Set(["RESULT_MISSING", "RESULT_INVALID"]),
      },
    );
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.code).toBe("NODE_CANCELLED");
      expect(result.resumeCount).toBe(1);
    }
    const meta = await store.readMeta("router");
    expect(meta.status).toBe("cancelled");
    expect(meta.attempts[0]!.resumeCount).toBe(1);
    expect(meta.outputs).toEqual({});
    expect(
      await Bun.file(store.outputPath("router", "selection")).exists(),
    ).toBe(false);
  });

  test("unsafe diagnostic IDs use a placeholder without partial credentials", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    await lifecycle.start();
    const credential = `ghp_${"a".repeat(36)}`;
    const splitCandidate = `${"a".repeat(120)}${credential}`;
    const ids = [
      "safe-request-1",
      "prompt body should not be recorded",
      credential,
      splitCandidate,
    ];
    for (const [index, requestId] of ids.entries()) {
      await call(
        lifecycle,
        undefined,
        toolRequest(index + 1, SUBMIT_RESULT_TOOL_NAME, {
          requestId,
          item: { kind: "reply", body: "not recorded" },
        }),
      );
    }
    const snapshot = lifecycle.getDiagnostics();
    const requestIds = snapshot.events
      .filter(({ type }) => type === "tool")
      .map(({ requestId }) => requestId);
    expect(requestIds[0]).toBe("safe-request-1");
    expect(requestIds.slice(1)).toEqual([
      "[invalid-control-plane-id]",
      "[invalid-control-plane-id]",
      "[invalid-control-plane-id]",
    ]);
    const serialized = JSON.stringify(snapshot.events);
    expect(serialized).not.toContain(credential);
    expect(serialized).not.toContain("prompt body");
  });

  test("bounds unauthorized diagnostics by event count without changing success", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    await lifecycle.start();
    const lease = await lifecycle.openTrustedTurn("initial");
    for (
      let index = 0;
      index <= MAX_NODE_RESULT_MCP_DIAGNOSTIC_EVENTS;
      index += 1
    ) {
      await call(
        lifecycle,
        lease,
        toolRequest(index + 1, SUBMIT_RESULT_TOOL_NAME, {}),
      );
    }
    const flooded = lifecycle.getDiagnostics();
    expect(flooded.events).toHaveLength(MAX_NODE_RESULT_MCP_DIAGNOSTIC_EVENTS);
    expect(flooded.droppedEvents).toBe(2);
    expect(flooded.serializedBytes).toBeLessThanOrEqual(
      MAX_NODE_RESULT_MCP_DIAGNOSTIC_BYTES,
    );

    await call(lifecycle, lease, submitRequest(2_000, "business", "business"));
    expect((await lifecycle.finalize()).meta.status).toBe("succeeded");
  });

  test("bounds unauthorized diagnostics by serialized bytes", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    await lifecycle.start();
    for (
      let index = 0;
      index < MAX_NODE_RESULT_MCP_DIAGNOSTIC_EVENTS;
      index += 1
    ) {
      await lifecycle.handleRequest(
        {
          jsonrpc: "2.0",
          id: index + 1,
          method: "tools/call",
          params: {
            name: `unknown-${"t".repeat(56)}`,
            arguments: {
              requestId: `r${"r".repeat(127)}`,
              resultId: `q${"q".repeat(63)}`,
              operation: `o${"o".repeat(31)}`,
            },
          },
        } as never,
        undefined,
      );
    }
    const flooded = lifecycle.getDiagnostics();
    expect(flooded.events.length).toBeLessThan(
      MAX_NODE_RESULT_MCP_DIAGNOSTIC_EVENTS,
    );
    expect(flooded.droppedEvents).toBeGreaterThan(0);
    expect(flooded.serializedBytes).toBeLessThanOrEqual(
      MAX_NODE_RESULT_MCP_DIAGNOSTIC_BYTES,
    );
    expect(Buffer.byteLength(JSON.stringify(flooded.events), "utf8")).toBe(
      flooded.serializedBytes,
    );

    const lease = await lifecycle.openTrustedTurn("initial");
    await call(lifecycle, lease, submitRequest(2_000, "business", "business"));
    expect((await lifecycle.finalize()).meta.status).toBe("succeeded");
  });
});
describe("NodeResultMcpLifecycle post-commit cancellation", () => {
  test("success wins once terminal meta has been renamed", async () => {
    const controller = new AbortController();
    const store = makeStore({
      afterMetaRename() {
        controller.abort();
      },
    });
    await runningAttempt(store);
    const { lifecycle } = await makeLifecycle(store);
    const result = await lifecycle.execute(async () => {
      await call(
        lifecycle,
        lifecycle.currentConnectionLease,
        submitRequest(1, "post-commit", "Committed result"),
      );
      return { status: "success" as const, session: resumeSession() };
    }, controller.signal);

    expect(controller.signal.aborted).toBe(true);
    expect(result.status).toBe("succeeded");
    expect((await store.readMeta("router")).status).toBe("succeeded");
    expect(
      await Bun.file(store.outputPath("router", "selection")).exists(),
    ).toBe(true);
  });
});

describe("NodeResultMcpLifecycle negative paths", () => {
  test("pre-aborted and cancelled-turn outcomes produce non-retryable cancellation", async () => {
    for (const scenario of ["pre-aborted", "cancelled-turn"] as const) {
      const store = makeStore();
      await runningAttempt(store);
      const { lifecycle } = await makeLifecycle(store);
      const controller = new AbortController();
      if (scenario === "pre-aborted") controller.abort();
      let calls = 0;
      const result = await lifecycle.execute(async () => {
        calls += 1;
        return { status: "cancelled" as const };
      }, controller.signal);

      expect(calls).toBe(scenario === "pre-aborted" ? 0 : 1);
      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.error).toMatchObject({
          code: "NODE_CANCELLED",
          retryable: false,
        });
      }
      const meta = await store.readMeta("router");
      expect(meta.status).toBe("cancelled");
      expect(meta.outputs).toEqual({});
      expect(
        await Bun.file(store.outputPath("router", "selection")).exists(),
      ).toBe(false);
    }
  });

  test("a busy transport blocks the resume window before a new lease or prompt", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle, transport } = await makeLifecycle(
      store,
      "router",
      undefined,
      { idleResult: false, idleTimeoutMs: 1234 },
    );
    const initial = await lifecycle.openTrustedTurn("initial");
    expect(transport.lastIdleTimeout).toBeUndefined();
    await expect(lifecycle.openTrustedTurn("resume")).rejects.toMatchObject({
      code: "request-conflict",
    });
    expect(transport.lastIdleTimeout).toBe(1234);
    expect(lifecycle.currentConnectionLease).toBe(initial);
    expect(
      lifecycle
        .getDiagnostics()
        .events.filter((event) => event.type === "connection"),
    ).toHaveLength(1);
    expect(await store.readMeta("router")).toMatchObject({
      status: "running",
      outputs: {},
    });
    await lifecycle.close();
  });

  test("finalize rejects a busy transport without committing terminal state", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const { lifecycle, transport } = await makeLifecycle(
      store,
      "router",
      undefined,
      { idleResult: false, idleTimeoutMs: 1_234 },
    );
    await lifecycle.start();

    await expect(lifecycle.finalize()).rejects.toMatchObject({
      code: "request-conflict",
    });
    expect(transport.lastIdleTimeout).toBe(1_234);
    const meta = await store.readMeta("router");
    expect(meta.status).toBe("running");
    expect(meta.outputs).toEqual({});
    expect(
      await Bun.file(store.outputPath("router", "selection")).exists(),
    ).toBe(false);
  });

  test("stale-attempt lifecycle fails start and execute without mutation", async () => {
    const store = makeStore();
    await runningAttempt(store);
    const stale = await makeLifecycle(store);
    await store.fail("router", {
      error: {
        code: "RESULT_EXECUTION_FAILED",
        phase: "execution",
        message: "Force retry.",
        retryable: true,
        issues: [],
      },
    });
    await store.beginAttempt("router", { kind: "retry", backend: "codex" });
    const before = await store.readMeta("router");

    await expect(stale.lifecycle.start()).rejects.toMatchObject({
      code: "request-conflict",
    });
    await expect(
      stale.lifecycle.execute(
        async () => ({ status: "success" as const }),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "request-conflict" });

    const after = await store.readMeta("router");
    expect(after.revision).toBe(before.revision);
    expect(after.status).toBe("running");
    expect(after.currentAttempt).toBe(2);
    expect(after.outputs).toEqual({});
    expect(
      await Bun.file(store.outputPath("router", "selection")).exists(),
    ).toBe(false);
  });
});
