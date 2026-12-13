import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import type { FakeMcpServer, FakeWorkspaceTool, FakeResultTool } from "./types";

export interface FakeToolCallResult {
  readonly isError: boolean;
  readonly content: unknown;
}

export interface FakeToolClients {
  callWorkspace(
    tool: FakeWorkspaceTool,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<FakeToolCallResult>;
  callResult(
    tool: FakeResultTool,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<FakeToolCallResult>;
  close(): Promise<void>;
}

export async function connectFakeMcpClients(input: {
  readonly workspace: FakeMcpServer;
  readonly result: FakeMcpServer;
}): Promise<FakeToolClients> {
  const workspace = await connectClient(
    "local-fake-workspace",
    input.workspace,
  );
  let result: Client | undefined;
  try {
    result = await connectClient("local-fake-result", input.result);
  } catch (error) {
    await workspace.close().catch(() => {});
    throw error;
  }
  const resultClient = result;
  let closed = false;
  return Object.freeze({
    async callWorkspace(
      tool: FakeWorkspaceTool,
      args: Readonly<Record<string, unknown>>,
      signal: AbortSignal,
    ) {
      return await callTool(workspace, tool, args, signal);
    },
    async callResult(
      tool: FakeResultTool,
      args: Readonly<Record<string, unknown>>,
      signal: AbortSignal,
    ) {
      return await callTool(resultClient, tool, args, signal);
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([workspace.close(), resultClient.close()]);
    },
  });
}

async function connectClient(
  name: string,
  server: FakeMcpServer,
): Promise<Client> {
  const client = new Client({ name, version: "1.0.0" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: server.command,
    args: [...server.args],
    ...(server.env === undefined ? {} : { env: { ...server.env } }),
    ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
    stderr: "pipe",
  });
  await client.connect(transport);
  return client;
}

async function callTool(
  client: Client,
  name: string,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<FakeToolCallResult> {
  const result = await client.callTool(
    { name, arguments: { ...args } },
    undefined,
    { signal },
  );
  return Object.freeze({
    isError: result.isError === true,
    content: result.content,
  });
}
