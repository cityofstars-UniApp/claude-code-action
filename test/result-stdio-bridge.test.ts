import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
  SUBMIT_RESULT_TOOL_NAME,
  createResultCallerAuthorizer,
} from "../src/mcp/result-broker";
import { commentReplyContract } from "../src/mcp/result-contracts";
import { ResultDraft } from "../src/mcp/result-draft";
import {
  bridgeJsonRpcStreams,
  connectResultStdioBridge,
} from "../src/mcp/result-stdio-bridge";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("stdio bridge core", () => {
  test("forwards raw stdin and socket frames without parsing them", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const socket = new PassThrough();
    const detach = bridgeJsonRpcStreams({ input, output, socket });
    let received = "";
    output.on("data", (chunk) => {
      received += chunk.toString("utf8");
    });

    input.write('{"jsonrpc":"2.0","id":1}\n');
    await Bun.sleep(0);
    expect(received).toBe('{"jsonrpc":"2.0","id":1}\n');

    detach();
    input.write("ignored\n");
    await Bun.sleep(0);
    expect(received).toBe('{"jsonrpc":"2.0","id":1}\n');
  });

  test("reports socket errors without writing to stdout", () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const socket = new PassThrough();
    const errors: Error[] = [];
    const detach = bridgeJsonRpcStreams({ input, output, socket }, (error) =>
      errors.push(error),
    );

    socket.emit("error", new Error("socket failed"));
    detach();
    expect(errors.map(({ message }) => message)).toEqual(["socket failed"]);
  });
});

test.skipIf(process.platform === "win32")(
  "stdio bridge reaches the host-owned Unix socket broker",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "result-bridge-"));
    roots.push(root);
    const socketPath = join(root, "broker.sock");
    const draft = new ResultDraft({
      contract: commentReplyContract,
      itemContext: undefined,
      resultContext: undefined,
    });
    const broker = new ResultUnixSocketBroker({
      socketPath,
      handler: new ResultJsonRpcHandler(draft),
    });
    await broker.start();
    broker.openTrustedConnectionWindow("bridge-test");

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
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      })}\n`,
    );

    for (let index = 0; index < 50 && !received.includes("\n"); index += 1) {
      await Bun.sleep(10);
    }
    expect(received).toContain('"submit_result"');
    bridge.disconnect();
    await broker.close();
  },
  10_000,
);

test.skipIf(process.platform === "win32")(
  "legacy Codex stdio bridge still requires main-thread metadata",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "result-bridge-auth-"));
    roots.push(root);
    const socketPath = join(root, "broker.sock");
    const draft = new ResultDraft({
      contract: commentReplyContract,
      itemContext: undefined,
      resultContext: undefined,
    });
    const broker = new ResultUnixSocketBroker({
      socketPath,
      handler: new ResultJsonRpcHandler(draft, {
        authorize: createResultCallerAuthorizer("codex"),
      }),
    });
    await broker.start();
    broker.openTrustedConnectionWindow("turn-1");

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
    const send = async (request: unknown) => {
      const start = received.length;
      input.write(`${JSON.stringify(request)}\n`);
      for (let index = 0; index < 100; index += 1) {
        const newline = received.indexOf("\n", start);
        if (newline >= 0) {
          return JSON.parse(received.slice(start, newline)) as {
            result: {
              isError?: boolean;
              structuredContent?: { error?: { code?: string } };
            };
          };
        }
        await Bun.sleep(10);
      }
      throw new Error("bridge response timed out");
    };

    const nestedMetadata = await send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: SUBMIT_RESULT_TOOL_NAME,
        arguments: {
          requestId: "nested-meta",
          item: { kind: "reply", body: "must not be written" },
          _meta: { thread_source: "user" },
        },
      },
    });
    expect(nestedMetadata.result.isError).toBe(true);
    expect(nestedMetadata.result.structuredContent?.error?.code).toBe(
      "forbidden",
    );
    expect(draft.entryCount).toBe(0);

    const trustedMainTurn = await send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: SUBMIT_RESULT_TOOL_NAME,
        arguments: {
          requestId: "trusted",
          item: { kind: "reply", body: "trusted" },
        },
        _meta: { "x-codex-turn-metadata": { thread_source: "user" } },
      },
    });
    expect(trustedMainTurn.result.isError).toBe(false);
    expect(draft.entryCount).toBe(1);

    bridge.disconnect();
    expect(await broker.waitForIdle()).toBe(true);
    await broker.close();
  },
  10_000,
);
test.skipIf(process.platform !== "linux")(
  "bridge construction rejects a directory instead of a socket",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "result-bridge-directory-"));
    roots.push(root);
    const input = new PassThrough();
    const output = new PassThrough();
    await expect(
      connectResultStdioBridge({ socketPath: root, input, output }),
    ).rejects.toBeInstanceOf(Error);
  },
);
