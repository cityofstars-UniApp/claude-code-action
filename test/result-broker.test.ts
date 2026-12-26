import { afterEach, describe, expect, test } from "bun:test";
import { createConnection, type Socket } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commentReplyContract } from "../src/mcp/result-contracts";
import {
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
  SUBMIT_RESULT_TOOL_NAME,
  UPDATE_RESULT_TOOL_NAME,
  allowTrustedMainResultCaller,
  createResultCallerAuthorizer,
  handleJsonRpcLine,
  type JsonRpcResponse,
} from "../src/mcp/result-broker";
import { ResultDraft } from "../src/mcp/result-draft";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(observe?: (source: string, data: unknown) => void) {
  const draft = new ResultDraft({
    contract: commentReplyContract,
    itemContext: undefined,
    resultContext: undefined,
  });
  return {
    draft,
    handler: new ResultJsonRpcHandler(draft, {
      observe,
      authorize: createResultCallerAuthorizer("claude"),
    }),
  };
}

function responseResult(response: JsonRpcResponse | undefined): unknown {
  if (response === undefined || "error" in response) {
    throw new Error("expected a successful JSON-RPC response");
  }
  return response.result;
}

function callResult(response: JsonRpcResponse | undefined): {
  isError: boolean;
  structuredContent: {
    ok: boolean;
    receipt?: { resultId: string };
    error?: { code: string };
  };
} {
  return responseResult(response) as ReturnType<typeof callResult>;
}

const TRUSTED_CONTEXT = {
  trustedMainConnection: true,
  turnId: "test-turn",
  epoch: 1,
} as const;

function handle(handler: ResultJsonRpcHandler, request: unknown) {
  return handler.handle(request, TRUSTED_CONTEXT);
}
test("full observer sees raw request and validation response without affecting RPC", async () => {
  const events: unknown[] = [];
  const request = {
    jsonrpc: "2.0",
    id: 42,
    method: "tools/call",
    params: {
      name: SUBMIT_RESULT_TOOL_NAME,
      arguments: { requestId: "fixture", item: { kind: "reply", body: 42 } },
    },
  };
  const { handler } = fixture((source, data) => events.push({ source, data }));
  const response = await handle(handler, request);
  expect(callResult(response).isError).toBe(true);
  expect(events).toEqual([
    { source: "mcp.request", data: request },
    { source: "mcp.response", data: response },
  ]);
  expect(JSON.stringify(response)).toContain("issues");
  expect(
    await handle(
      fixture(() => {
        throw new Error("disk full");
      }).handler,
      request,
    ),
  ).toEqual(response);
});

async function connectSocket(socketPath: string): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const onError = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("connect", () => {
      socket.off("error", onError);
      socket.on("error", () => {});
      resolve(socket);
    });
    socket.once("error", onError);
  });
}

async function waitForSocketClose(socket: Socket): Promise<void> {
  if (socket.destroyed) return;
  await new Promise<void>((resolve) => socket.once("close", resolve));
}

async function requestOverSocket(
  socket: Socket,
  request: unknown,
): Promise<JsonRpcResponse> {
  return await new Promise<JsonRpcResponse>((resolve, reject) => {
    let data = "";
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      data += chunk.toString("utf8");
      if (!data.includes("\n")) return;
      cleanup();
      resolve(JSON.parse(data.trim()) as JsonRpcResponse);
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.write(`${JSON.stringify(request)}\n`);
  });
}
test("result JSON-RPC handler denies mutations without an authorizer", async () => {
  const draft = new ResultDraft({
    contract: commentReplyContract,
    itemContext: undefined,
    resultContext: undefined,
  });
  const handler = new ResultJsonRpcHandler(draft);
  const denied = callResult(
    await handle(handler, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: SUBMIT_RESULT_TOOL_NAME,
        arguments: {
          requestId: "untrusted",
          item: { kind: "reply", body: "must not be written" },
        },
        _meta: {
          "x-codex-turn-metadata": { thread_source: "user" },
        },
      },
    }),
  );

  expect(denied.isError).toBe(true);
  expect(denied.structuredContent.error?.code).toBe("forbidden");
  expect(draft.entryCount).toBe(0);
});
test("result mutations require the broker trust context even with an authorizer", async () => {
  const { draft, handler } = fixture();
  const denied = callResult(
    await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: SUBMIT_RESULT_TOOL_NAME,
        arguments: {
          requestId: "no-context",
          item: { kind: "reply", body: "must not be written" },
        },
      },
    }),
  );

  expect(denied.isError).toBe(true);
  expect(denied.structuredContent.error?.code).toBe("forbidden");
  expect(draft.entryCount).toBe(0);
});
describe("result JSON-RPC handler", () => {
  test("advertises only submit_result and update_result", async () => {
    const { handler } = fixture();
    const initialize = await handle(handler, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    const listed = await handle(handler, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });

    expect(responseResult(initialize)).toMatchObject({
      serverInfo: { name: "result-broker" },
    });
    const tools = (
      responseResult(listed) as {
        tools: readonly { name: string }[];
      }
    ).tools;
    expect(tools.map(({ name }) => name)).toEqual([
      SUBMIT_RESULT_TOOL_NAME,
      UPDATE_RESULT_TOOL_NAME,
    ]);
  });

  test("submits, replays, and updates by resultId", async () => {
    const { handler } = fixture();
    const submit = await handle(handler, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: SUBMIT_RESULT_TOOL_NAME,
        arguments: {
          requestId: "submit",
          item: { kind: "reply", body: "First" },
        },
      },
    });
    const first = callResult(submit);
    const resultId = first.structuredContent.receipt?.resultId;
    expect(first.isError).toBe(false);
    expect(resultId).toBe("result-1");

    const update = await handle(handler, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: UPDATE_RESULT_TOOL_NAME,
        arguments: {
          requestId: "replace",
          resultId,
          operation: "replace",
          item: { kind: "reply", body: "Second" },
        },
      },
    });
    expect(callResult(update).structuredContent).toMatchObject({
      ok: true,
      receipt: { operation: "update", state: "replaced", resultId },
    });
  });

  test("returns stable tool error codes without JSON-RPC crashes", async () => {
    const { handler } = fixture();
    const invalidItem = callResult(
      await handle(handler, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: SUBMIT_RESULT_TOOL_NAME,
          arguments: { requestId: "bad", item: { kind: "reply", body: "" } },
        },
      }),
    );
    const forbidden = callResult(
      await handle(handler, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "shell", arguments: {} },
      }),
    );

    expect(invalidItem.isError).toBe(true);
    expect(invalidItem.structuredContent.error?.code).toBe("invalid-item");
    expect(forbidden.structuredContent.error?.code).toBe("forbidden");
  });

  test("handles malformed, unknown, and notification messages", async () => {
    const { handler } = fixture();
    const malformed = JSON.parse(
      (await handleJsonRpcLine(handler, "{bad"))!,
    ) as JsonRpcResponse;
    const unknown = await handle(handler, {
      jsonrpc: "2.0",
      id: 3,
      method: "unknown",
    });
    const notification = await handleJsonRpcLine(
      handler,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    );

    expect("error" in malformed && malformed.error.code).toBe(-32700);
    expect(unknown && "error" in unknown && unknown.error.code).toBe(-32601);
    expect(notification).toBeUndefined();
  });
});

test.skipIf(process.platform === "win32")(
  "Unix socket broker requires and consumes one trusted connection window",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "result-broker-"));
    roots.push(root);
    const socketPath = join(root, "result.sock");
    const { draft, handler } = fixture();
    const broker = new ResultUnixSocketBroker({ socketPath, handler });
    await broker.start();

    const rejectedBeforeWindow = await connectSocket(socketPath);
    rejectedBeforeWindow.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "tools/call",
        params: {
          name: SUBMIT_RESULT_TOOL_NAME,
          arguments: {
            requestId: "forged-direct",
            item: { kind: "reply", body: "must not be written" },
          },
          _meta: { "x-codex-turn-metadata": { thread_source: "user" } },
        },
      })}\n`,
    );
    await waitForSocketClose(rejectedBeforeWindow);
    expect(draft.entryCount).toBe(0);

    const firstLease = broker.openTrustedConnectionWindow("turn-1");
    const first = await connectSocket(socketPath);
    const firstResponse = await requestOverSocket(first, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: SUBMIT_RESULT_TOOL_NAME,
        arguments: {
          requestId: "trusted",
          item: { kind: "reply", body: "trusted result" },
        },
        _meta: { "x-codex-turn-metadata": { thread_source: "user" } },
      },
    });
    expect(callResult(firstResponse).isError).toBe(false);
    expect(draft.entryCount).toBe(1);

    const second = await connectSocket(socketPath);
    await waitForSocketClose(second);
    expect(draft.entryCount).toBe(1);
    expect(() => broker.openTrustedConnectionWindow("turn-2")).toThrow(
      "still active",
    );

    first.destroy();
    expect(await broker.waitForIdle()).toBe(true);

    const rejectedAfterDisconnect = await connectSocket(socketPath);
    await waitForSocketClose(rejectedAfterDisconnect);
    expect(draft.entryCount).toBe(1);

    const secondLease = broker.openTrustedConnectionWindow("turn-2");
    expect(secondLease.epoch).toBeGreaterThan(firstLease.epoch);
    const resumed = await connectSocket(socketPath);
    const resumedResponse = await requestOverSocket(resumed, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(
      (responseResult(resumedResponse) as { tools: unknown[] }).tools,
    ).toHaveLength(2);

    resumed.destroy();
    expect(await broker.waitForIdle()).toBe(true);
    await broker.close();
    expect(existsSync(socketPath)).toBe(false);
  },
  10_000,
);
test.skipIf(process.platform === "win32")(
  "broker shutdown resolves a pending idle wait",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "result-broker-close-"));
    roots.push(root);
    const socketPath = join(root, "result.sock");
    const { handler } = fixture();
    const broker = new ResultUnixSocketBroker({ socketPath, handler });
    await broker.start();
    broker.openTrustedConnectionWindow("turn-1");
    const connection = await connectSocket(socketPath);
    const idle = broker.waitForIdle(1_000);

    await broker.close();

    expect(await idle).toBe(true);
    await waitForSocketClose(connection);
  },
  10_000,
);
test("legacy Codex authorization keeps the main-thread metadata compatibility filter", async () => {
  const draft = new ResultDraft({
    contract: commentReplyContract,
    itemContext: undefined,
    resultContext: undefined,
  });
  const handler = new ResultJsonRpcHandler(draft, {
    authorize: createResultCallerAuthorizer("codex"),
  });
  const request = (id: number, threadSource?: string) => ({
    jsonrpc: "2.0" as const,
    id,
    method: "tools/call",
    params: {
      name: SUBMIT_RESULT_TOOL_NAME,
      arguments: {
        requestId: `request-${id}`,
        item: { kind: "reply", body: `result-${id}` },
      },
      ...(threadSource === undefined
        ? {}
        : {
            _meta: {
              "x-codex-turn-metadata": { thread_source: threadSource },
            },
          }),
    },
  });

  expect(
    callResult(await handle(handler, request(1, "subagent"))).isError,
  ).toBe(true);
  expect(callResult(await handle(handler, request(2))).isError).toBe(true);
  expect(callResult(await handle(handler, request(3, "user"))).isError).toBe(
    false,
  );
  expect(
    callResult(
      await handler.handle(request(4, "user"), {
        trustedMainConnection: false,
        turnId: "forged",
        epoch: 99,
      }),
    ).isError,
  ).toBe(true);
  expect(draft.entryCount).toBe(1);
});

test("v2 trusted authorization uses only the Host-issued lease", () => {
  const request = (metadata: unknown) => ({
    jsonrpc: "2.0" as const,
    id: 1,
    method: "tools/call",
    params: { _meta: metadata },
  });
  const authorize = (
    metadata: unknown,
    context: typeof TRUSTED_CONTEXT | { trustedMainConnection: false },
  ) => allowTrustedMainResultCaller(request(metadata), context);

  expect(authorize(undefined, TRUSTED_CONTEXT)).toBe(true);
  expect(
    authorize(
      { "x-codex-turn-metadata": { thread_source: "subagent" } },
      TRUSTED_CONTEXT,
    ),
  ).toBe(true);
  expect(
    authorize(
      { "x-codex-turn-metadata": { thread_source: "user" } },
      { trustedMainConnection: false },
    ),
  ).toBe(false);
});

test("legacy backend authorizers preserve v1 Codex and native behavior", () => {
  const request = (metadata?: Record<string, unknown>) => ({
    jsonrpc: "2.0" as const,
    id: 1,
    method: "tools/call",
    params: {
      ...(metadata === undefined ? {} : { _meta: metadata }),
    },
  });

  expect(
    createResultCallerAuthorizer("codex")(
      request({ "x-codex-turn-metadata": { thread_source: "user" } }),
      TRUSTED_CONTEXT,
    ),
  ).toBe(true);
  expect(
    createResultCallerAuthorizer("codex")(
      request({ "x-codex-turn-metadata": { thread_source: "subagent" } }),
      TRUSTED_CONTEXT,
    ),
  ).toBe(false);
  expect(
    createResultCallerAuthorizer("codex")(request(), TRUSTED_CONTEXT),
  ).toBe(false);
  for (const backend of ["claude", "codebuddy"] as const) {
    expect(
      createResultCallerAuthorizer(backend)(request(), TRUSTED_CONTEXT),
    ).toBe(true);
  }
  for (const backend of ["codex", "claude", "codebuddy"] as const) {
    expect(
      createResultCallerAuthorizer(backend)(request(), {
        trustedMainConnection: false,
        turnId: "forged",
        epoch: 99,
      }),
    ).toBe(false);
  }
});
