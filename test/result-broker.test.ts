import { afterEach, describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commentReplyContract } from "../src/mcp/result-contracts";
import {
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
  SUBMIT_RESULT_TOOL_NAME,
  UPDATE_RESULT_TOOL_NAME,
  allowCodexMainResultCaller,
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

function fixture() {
  const draft = new ResultDraft({
    contract: commentReplyContract,
    itemContext: undefined,
    resultContext: undefined,
  });
  return {
    draft,
    handler: new ResultJsonRpcHandler(draft, {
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

test("result JSON-RPC handler denies mutations without an authorizer", async () => {
  const draft = new ResultDraft({
    contract: commentReplyContract,
    itemContext: undefined,
    resultContext: undefined,
  });
  const handler = new ResultJsonRpcHandler(draft);
  const denied = callResult(
    await handler.handle({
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
describe("result JSON-RPC handler", () => {
  test("advertises only submit_result and update_result", async () => {
    const { handler } = fixture();
    const initialize = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    const listed = await handler.handle({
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
    const submit = await handler.handle({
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

    const update = await handler.handle({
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
      await handler.handle({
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
      await handler.handle({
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
    const unknown = await handler.handle({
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
  "Unix socket broker serves newline-delimited JSON-RPC and cleans up",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "result-broker-"));
    roots.push(root);
    const socketPath = join(root, "result.sock");
    const { handler } = fixture();
    const broker = new ResultUnixSocketBroker({ socketPath, handler });
    await broker.start();

    const response = await new Promise<JsonRpcResponse>((resolve, reject) => {
      const socket = createConnection(socketPath);
      let data = "";
      socket.once("error", reject);
      socket.on("data", (chunk) => {
        data += chunk.toString("utf8");
        if (!data.includes("\n")) return;
        socket.destroy();
        resolve(JSON.parse(data.trim()) as JsonRpcResponse);
      });
      socket.once("connect", () => {
        socket.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/list",
          })}\n`,
        );
      });
    });

    expect(
      (responseResult(response) as { tools: unknown[] }).tools,
    ).toHaveLength(2);
    await broker.close();
    expect(existsSync(socketPath)).toBe(false);
  },
  10_000,
);
test("Codex result authorization requires trusted outer user metadata", async () => {
  const draft = new ResultDraft({
    contract: commentReplyContract,
    itemContext: undefined,
    resultContext: undefined,
  });
  const handler = new ResultJsonRpcHandler(draft, {
    authorize: createResultCallerAuthorizer("codex"),
  });
  const request = (id: number, metadata: Record<string, unknown> = {}) => ({
    jsonrpc: "2.0" as const,
    id,
    method: "tools/call",
    params: {
      name: SUBMIT_RESULT_TOOL_NAME,
      arguments: {
        requestId: `request-${id}`,
        item: { kind: "reply", body: `result-${id}` },
      },
      ...metadata,
    },
  });

  const allowed = callResult(
    await handler.handle(
      request(1, {
        _meta: {
          "x-codex-turn-metadata": { thread_source: "user" },
        },
      }),
    ),
  );
  const deniedRequests = [
    request(2),
    request(3, {
      _meta: {
        "x-codex-turn-metadata": { thread_source: "subagent" },
      },
    }),
    request(4, {
      _meta: {
        "x-codex-turn-metadata": { thread_source: "guardian_review" },
      },
    }),
    request(5, {
      _meta: {
        "x-codex-turn-metadata": { thread_source: "unknown" },
      },
    }),
    request(6, {
      arguments: {
        requestId: "arguments-meta",
        item: { kind: "reply", body: "spoofed arguments metadata" },
        _meta: { thread_source: "user" },
      },
    }),
    request(7, {
      metadata: { thread_source: "user" },
    }),
    request(8, {
      _meta: { thread_source: "user" },
    }),
  ];

  for (const deniedRequest of deniedRequests) {
    const denied = callResult(await handler.handle(deniedRequest));
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent.error?.code).toBe("forbidden");
  }

  expect(allowed.isError).toBe(false);
  expect(draft.entryCount).toBe(1);
});

test("Codex result authorization accepts only the user thread source", () => {
  const request = (metadata: unknown) => ({
    jsonrpc: "2.0" as const,
    id: 1,
    method: "tools/call",
    params: { _meta: metadata },
  });

  expect(
    allowCodexMainResultCaller(
      request({ "x-codex-turn-metadata": { thread_source: "user" } }),
    ),
  ).toBe(true);
  for (const metadata of [
    undefined,
    {},
    { "x-codex-turn-metadata": {} },
    { "x-codex-turn-metadata": { thread_source: "subagent" } },
    { "x-codex-turn-metadata": { thread_source: "guardian_review" } },
    { "x-codex-turn-metadata": { thread_source: "other" } },
    { "x-codex-turn-metadata": { thread_source: 1 } },
    { thread_source: "user" },
  ]) {
    expect(allowCodexMainResultCaller(request(metadata))).toBe(false);
  }
});

test("Claude and CodeBuddy do not inspect model-supplied thread metadata", () => {
  const request = {
    jsonrpc: "2.0" as const,
    id: 1,
    method: "tools/call",
    params: {
      arguments: {
        _meta: { thread_source: "subagent" },
      },
      metadata: { thread_source: "subagent" },
    },
  };

  expect(createResultCallerAuthorizer("claude")(request)).toBe(true);
  expect(createResultCallerAuthorizer("codebuddy")(request)).toBe(true);
});
