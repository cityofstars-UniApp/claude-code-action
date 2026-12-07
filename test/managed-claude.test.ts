import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  agentCliArguments,
  executeAgentCli,
} from "../base-action/src/backends/cli-stream";
import {
  claudeGatewayEnvironment,
  runManagedAgent,
} from "../src/managed-agent";

const model = "claude-opus-5";
const subagentModel = "deepseek-v4.1-flash";
const local = "http://127.0.0.1:12345";

test("Claude keeps trusted project memory enabled while using the local gateway credential", () => {
  const environment = claudeGatewayEnvironment(
    local,
    "local-token",
    subagentModel,
  );
  expect(environment).not.toHaveProperty("CLAUDE_CODE_DISABLE_CLAUDE_MDS");
  expect(environment).toEqual({
    ANTHROPIC_BASE_URL: local,
    ANTHROPIC_AUTH_TOKEN: "local-token",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_SUBAGENT_MODEL: subagentModel,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
  });
  const args = agentCliArguments("claude", { model, readOnly: true });
  expect(args.slice(-2)).toEqual(["--model", model]);
  expect(args[args.indexOf("--permission-mode") + 1]).toBe("auto");
  expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Agent");
  expect(args[args.indexOf("--mcp-config") + 1]).toBe('{"mcpServers":{}}');
  expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
});

test("managed Claude rejects missing, malformed, and catalog-unknown models", async () => {
  for (const inputs of [
    {},
    { INPUT_CLAUDE_MAIN_MODEL: "missing-provider/model" },
    { INPUT_CLAUDE_MAIN_MODEL: "allin-ai/not-in-catalog" },
  ]) {
    await expect(
      runManagedAgent({
        backend: "claude",
        profile: "read-only",
        prompt: "Test",
        cwd: process.cwd(),
        tempRoot: process.cwd(),
        signal: new AbortController().signal,
        inputs,
      }),
    ).rejects.toThrow(
      /provider\/model|required|Unknown model provider|Unknown model/,
    );
  }
});
test.each([
  [model, "auto", "success"],
  [model, "default", "failure"],
  ["other", "auto", "failure"],
  [model, undefined, "failure"],
] as const)(
  "checks Claude init model=%s, permissionMode=%s",
  async (actualModel, mode, status) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const records = [
      {
        type: "system",
        subtype: "init",
        model: actualModel,
        permissionMode: mode,
        session_id: "session",
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "session",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
        total_cost_usd: 0,
      },
    ];
    stdin.on("finish", () =>
      stdout.end(records.map((record) => JSON.stringify(record)).join("\n")),
    );
    const result = await executeAgentCli(
      "claude",
      {
        process: {
          stdin,
          stdout,
          stderr,
        } as unknown as ChildProcessWithoutNullStreams,
        exited: Promise.resolve({ code: 0, signal: null }),
        terminate: async () => {},
      },
      "test prompt",
      async () => {},
      new AbortController().signal,
      "local-token",
      model,
    );
    expect(result.status).toBe(status);
    if (result.status === "success") expect(result.finalText).toBe("done");
  },
);
