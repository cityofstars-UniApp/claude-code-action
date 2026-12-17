import { afterEach, expect, test } from "bun:test";
import { createConnection, type Socket } from "node:net";
import { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  DEFAULT_MAX_JSONRPC_FRAME_BYTES,
  SUBMIT_RESULT_TOOL_NAME,
  type JsonRpcResponse,
} from "../src/mcp/result-broker";
import {
  commentReplyContract,
  type CommentReplyItem,
  type CommentReplyResult,
} from "../src/mcp/result-contracts";
import { connectResultStdioBridge } from "../src/mcp/result-stdio-bridge";
import { NodeResultMcpLifecycle } from "../src/flows/node-result-mcp";
import { NodeResultStore } from "../src/flows/node-result-store";

const roots: string[] = [];
const sockets: Socket[] = [];

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeStore(): NodeResultStore {
  const root = mkdtempSync(join(tmpdir(), "result-ipc-v2-"));
  roots.push(root);
  return new NodeResultStore({
    runRoot: root,
    workflowRunId: "run-result-ipc-v2",
    workflowId: "pr-review",
    workflowVersion: 2,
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

async function runningAttempt(
  store: NodeResultStore,
  nodeId = "router",
): Promise<void> {
  await store.createNode({ nodeId, nodeType: "agent" });
  await store.markReady(nodeId, activation());
  await store.beginAttempt(nodeId, { kind: "initial", backend: "codex" });
}

async function makeLifecycle(
  store: NodeResultStore,
  nodeId = "router",
): Promise<
  NodeResultMcpLifecycle<
    CommentReplyItem,
    CommentReplyResult,
    string | undefined,
    undefined
  >
> {
  const meta = await store.readMeta(nodeId);
  return new NodeResultMcpLifecycle({
    store,
    nodeId,
    attemptIndex: meta.currentAttempt,
    socketPath: join(store.runRoot, `${nodeId}-${meta.currentAttempt}.sock`),
    outputName: "selection",
    contract: commentReplyContract,
    binding: {
      itemContractId: commentReplyContract.id,
      resultContext: undefined,
      resultContractId: commentReplyContract.id,
      itemContext: undefined,
    },
  });
}

interface BridgeClient {
  send(request: unknown): Promise<JsonRpcResponse>;
  disconnect(): void;
}

async function connectBridge(socketPath: string): Promise<BridgeClient> {
  const input = new PassThrough();
  const output = new PassThrough();
  let received = "";
  output.on("data", (chunk) => {
    received += chunk.toString("utf8");
  });
  const bridge = await connectResultStdioBridge({
    socketPath,
    input,
    output,
  });
  return {
    async send(request: unknown): Promise<JsonRpcResponse> {
      const start = received.length;
      input.write(`${JSON.stringify(request)}\n`);
      for (let index = 0; index < 200; index += 1) {
        const newline = received.indexOf("\n", start);
        if (newline >= 0) {
          return JSON.parse(received.slice(start, newline)) as JsonRpcResponse;
        }
        await Bun.sleep(5);
      }
      throw new Error("result IPC response timed out");
    },
    disconnect(): void {
      bridge.disconnect();
    },
  };
}

function structured(response: JsonRpcResponse): {
  isError?: boolean;
  structuredContent?: {
    ok?: boolean;
    receipt?: { resultId?: string };
    error?: { code?: string };
  };
} {
  if ("error" in response) throw new Error("unexpected JSON-RPC error");
  return response.result as ReturnType<typeof structured>;
}

async function waitForSocketClose(socket: Socket): Promise<void> {
  if (socket.destroyed) return;
  await new Promise<void>((resolve) => socket.once("close", resolve));
}

async function requestRawFrame(
  socketPath: string,
  payload: string,
): Promise<{ response: string; closed: boolean }> {
  const socket = createConnection(socketPath);
  sockets.push(socket);
  let received = "";
  socket.on("data", (chunk) => {
    received += chunk.toString("utf8");
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(payload);
  for (let index = 0; index < 200 && received === ""; index += 1) {
    await Bun.sleep(5);
  }
  const closed = await Promise.race([
    waitForSocketClose(socket).then(() => true),
    Bun.sleep(1_000).then(() => false),
  ]);
  return { response: received, closed };
}

test.skipIf(process.platform === "win32")(
  "host finalize follows successful CLI disconnect and socket is private",
  async () => {
    const store = makeStore();
    await runningAttempt(store);
    const lifecycle = await makeLifecycle(store);
    await lifecycle.start();
    const lease = await lifecycle.openTrustedTurn("initial");
    const bridge = await connectBridge(lifecycle.socketPath);
    const response = structured(
      await bridge.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: SUBMIT_RESULT_TOOL_NAME,
          arguments: {
            requestId: "submit",
            item: { kind: "reply", body: "Socket result" },
          },
        },
      }),
    );
    expect(response.isError).toBe(false);
    expect((await store.readMeta("router")).status).toBe("running");
    bridge.disconnect();
    await Bun.sleep(10);
    expect((await store.readMeta("router")).status).toBe("running");
    expect(lease.purpose).toBe("initial");

    const finalized = await lifecycle.finalize();
    expect(finalized.meta.status).toBe("succeeded");
    expect(lstatSync(lifecycle.socketPath).mode & 0o777).toBe(0o600);
    await lifecycle.close();
    expect(existsSync(lifecycle.socketPath)).toBe(false);
  },
  10_000,
);

test.skipIf(process.platform === "win32")(
  "automatic resume reuses the same Unix socket and attempt",
  async () => {
    const store = makeStore();
    await runningAttempt(store);
    const lifecycle = await makeLifecycle(store);
    const sessions: Array<string | undefined> = [];
    const epochs: number[] = [];
    const socketPaths: string[] = [];

    const result = await lifecycle.execute(
      async (resume) => {
        sessions.push(resume?.id);
        epochs.push(lifecycle.currentConnectionLease!.epoch);
        socketPaths.push(lifecycle.socketPath);
        const bridge = await connectBridge(lifecycle.socketPath);
        if (resume !== undefined) {
          const response = structured(
            await bridge.send({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: SUBMIT_RESULT_TOOL_NAME,
                arguments: {
                  requestId: "resume-submit",
                  item: { kind: "reply", body: "Recovered over socket" },
                },
              },
            }),
          );
          expect(response.isError).toBe(false);
        }
        bridge.disconnect();
        return {
          status: "success" as const,
          session: { backend: "codex" as const, id: "resume-session" },
        };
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
      expect(result.meta.currentAttempt).toBe(1);
    }
    expect(sessions).toEqual([undefined, "resume-session"]);
    expect(epochs).toHaveLength(2);
    expect(epochs[1]).toBeGreaterThan(epochs[0]!);
    expect(socketPaths).toHaveLength(2);
    expect(new Set(socketPaths).size).toBe(1);
  },
  10_000,
);

test.skipIf(process.platform === "win32")(
  "socket access cannot cross node windows",
  async () => {
    const store = makeStore();
    await runningAttempt(store, "router");
    await runningAttempt(store, "judge");
    const router = await makeLifecycle(store, "router");
    const judge = await makeLifecycle(store, "judge");
    await router.start();
    await judge.start();
    await judge.openTrustedTurn("initial");

    const wrongSocket = createConnection(router.socketPath);
    sockets.push(wrongSocket);
    await waitForSocketClose(wrongSocket);
    expect(router.draftEntryCount).toBe(0);

    const routerLease = await router.openTrustedTurn("initial");
    const bridge = await connectBridge(router.socketPath);
    const response = structured(
      await bridge.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: SUBMIT_RESULT_TOOL_NAME,
          arguments: {
            requestId: "router-only",
            item: { kind: "reply", body: "Router only" },
          },
        },
      }),
    );
    expect(response.isError).toBe(false);
    expect(routerLease.nodeId).toBe("router");
    bridge.disconnect();
    await router.close();
    await judge.close();
  },
  10_000,
);

test.skipIf(process.platform === "win32")(
  "processes individually bounded JSON-RPC lines with an aggregate above 2 MiB",
  async () => {
    const store = makeStore();
    await runningAttempt(store);
    const lifecycle = await makeLifecycle(store);
    await lifecycle.start();
    await lifecycle.openTrustedTurn("initial");

    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const targetFrameBytes = 1_200_000;
    const line = `${request}${" ".repeat(
      targetFrameBytes - Buffer.byteLength(request, "utf8"),
    )}\n`;
    const payload = Buffer.from(`${line}${line}`, "utf8");
    expect(payload.byteLength).toBeGreaterThan(DEFAULT_MAX_JSONRPC_FRAME_BYTES);
    const socket = createConnection(lifecycle.socketPath);
    sockets.push(socket);
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(payload);
    for (let index = 0; index < 400; index += 1) {
      if ((received.match(/\n/g) ?? []).length >= 2) break;
      await Bun.sleep(5);
    }
    const lines = received.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    for (const responseLine of lines) {
      const response = JSON.parse(responseLine) as JsonRpcResponse;
      expect("error" in response).toBe(false);
      if (!("error" in response)) {
        expect(
          (response.result as { tools: readonly unknown[] }).tools,
        ).toHaveLength(2);
      }
    }
    socket.destroy();
    await lifecycle.close();
  },
  10_000,
);
test.skipIf(process.platform === "win32")(
  "rejects JSON-RPC frames above the 2 MiB limit",
  async () => {
    const store = makeStore();
    await runningAttempt(store);
    const lifecycle = await makeLifecycle(store);
    await lifecycle.start();
    await lifecycle.openTrustedTurn("initial");

    const frame = await requestRawFrame(
      lifecycle.socketPath,
      `${"x".repeat(DEFAULT_MAX_JSONRPC_FRAME_BYTES + 1)}\n`,
    );
    expect(frame.response).toContain("-32600");
    expect(frame.response).toContain("frame exceeds");
    expect(frame.closed).toBe(true);
    await lifecycle.close();
  },
  10_000,
);
