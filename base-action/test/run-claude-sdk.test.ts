#!/usr/bin/env bun

import * as core from "@actions/core";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { resolveSdkModule } from "../src/backends/registry";

/** User request file the runner looks for next to the prompt file. */
const USER_REQUEST_FILENAME = "claude-user-request.txt";

/** Execution file name, fixed by the action's output contract. */
const EXECUTION_FILENAME = "claude-execution-output.json";

/**
 * The distribution package root whose `node_modules` owns the pinned SDK, as
 * the engine passes it. These cases use the repository root, because that is
 * the only layout installed for the whole workspace.
 */
const TRUSTED_SDK_ROOT = resolve(import.meta.dir, "..", "..");

/**
 * The exact module the runner must import at execution time. Mocking this
 * resolved path (instead of the bare package name) proves the value import
 * happens through the trusted resolution rather than a second, separate
 * lookup.
 */
const CLAUDE_SDK_MODULE = resolveSdkModule(
  "claude",
  TRUSTED_SDK_ROOT,
).modulePath;

type MockSdkConfig = {
  stream: () => AsyncGenerator<unknown, void, undefined>;
  onPrompt?: (prompt: unknown) => void;
  onPermissionMode?: (mode: string) => Promise<void>;
};

function buildInitMessage(overrides: Record<string, unknown> = {}) {
  return {
    type: "system",
    subtype: "init",
    session_id: "session-abc",
    model: "claude-sonnet-4-6",
    ...overrides,
  };
}

function buildResultMessage(overrides: Record<string, unknown> = {}) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 12,
    num_turns: 2,
    total_cost_usd: 0,
    permission_denials: [],
    ...overrides,
  };
}

/**
 * Replaces the Agent SDK with a fake query() that streams `stream` and records
 * how it was called. Tests never reach a model.
 */
function mockAgentSdk({ stream, onPrompt, onPermissionMode }: MockSdkConfig) {
  const captured: { prompt?: unknown; options?: Record<string, unknown> } = {};
  const permissionModeCalls: string[] = [];

  mock.module(CLAUDE_SDK_MODULE, () => ({
    query: (params: { prompt: unknown; options?: Record<string, unknown> }) => {
      captured.prompt = params.prompt;
      captured.options = params.options;
      onPrompt?.(params.prompt);
      return {
        [Symbol.asyncIterator]: () => stream(),
        async setPermissionMode(mode: string) {
          permissionModeCalls.push(mode);
          await onPermissionMode?.(mode);
        },
      };
    },
  }));

  return { captured, permissionModeCalls };
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" && value !== null && Symbol.asyncIterator in value
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function silenceConsole() {
  spyOn(console, "log").mockImplementation(() => {});
  spyOn(console, "error").mockImplementation(() => {});
}

describe("runClaudeWithSdk", () => {
  const originalRunnerTemp = process.env.RUNNER_TEMP;
  const originalExitCode = process.exitCode;
  let tempDir: string | undefined;
  const createdDirs: string[] = [];

  /** Creates a run temp dir with a prompt file, as prompt generation does. */
  async function createRunnerTemp(contents = "test prompt") {
    const dir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    createdDirs.push(dir);
    process.env.RUNNER_TEMP = dir;
    const promptPath = join(dir, "prompt.txt");
    await writeFile(promptPath, contents);
    return { dir, promptPath };
  }

  async function writeUserRequest(promptPath: string, contents: string) {
    await writeFile(join(dirname(promptPath), USER_REQUEST_FILENAME), contents);
  }

  async function readExecutionFile(dir: string) {
    return JSON.parse(
      await readFile(join(dir, EXECUTION_FILENAME), "utf-8"),
    ) as unknown;
  }

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    for (const dir of createdDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
    if (originalRunnerTemp === undefined) {
      delete process.env.RUNNER_TEMP;
    } else {
      process.env.RUNNER_TEMP = originalRunnerTemp;
    }
    // core.setFailed() sets the process exit code; restore it so a failing
    // assertion path cannot leak into other test files.
    process.exitCode = originalExitCode;
    mock.restore();
  });

  test("writes the execution file when the SDK throws after yielding messages", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-sonnet-4-6",
    };

    mock.module(CLAUDE_SDK_MODULE, () => ({
      query: async function* () {
        yield initMessage;
        throw new Error("Claude Code returned error_max_turns");
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(
          promptPath,
          {
            sdkOptions: {},
            showFullOutput: false,
            hasJsonSchema: false,
          },
          TRUSTED_SDK_ROOT,
        ),
      ).rejects.toThrow("SDK execution error");

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage], null, 2),
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  test("logs resolved model limits without exposing token usage", async () => {
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-opus-5",
    };

    const resultMessage = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 434,
      num_turns: 1,
      total_cost_usd: 1.23,
      permission_denials: [],
      modelUsage: {
        "claude-opus-5": {
          inputTokens: 96209,
          outputTokens: 55324,
          cacheReadInputTokens: 1135701,
          cacheCreationInputTokens: 149043,
          webSearchRequests: 0,
          costUSD: 1.23,
          contextWindow: 200000,
          maxOutputTokens: 64000,
        },
      },
    };

    mock.module(CLAUDE_SDK_MODULE, () => ({
      query: async function* () {
        yield initMessage;
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(
          promptPath,
          {
            sdkOptions: {},
            showFullOutput: false,
            hasJsonSchema: false,
          },
          TRUSTED_SDK_ROOT,
        ),
      ).resolves.toMatchObject({ conclusion: "success" });

      const sanitizedResult = consoleLogSpy.mock.calls
        .map(([message]) => message)
        .find(
          (message) =>
            typeof message === "string" && message.includes('"type": "result"'),
        );

      expect(sanitizedResult).toBeDefined();
      if (typeof sanitizedResult !== "string") {
        throw new Error("Sanitized result output was not logged");
      }
      expect(JSON.parse(sanitizedResult)).toEqual({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 434,
        num_turns: 1,
        total_cost_usd: 1.23,
        permission_denials_count: 0,
        modelUsage: {
          "claude-opus-5": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      });
      expect(sanitizedResult).not.toContain("inputTokens");
      expect(sanitizedResult).not.toContain("costUSD");
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  test("fails when result subtype is success but is_error is true", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const coreErrorSpy = spyOn(
      await import("@actions/core"),
      "error",
    ).mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-sonnet-5",
    };

    const errorResultMessage = {
      type: "result",
      subtype: "success",
      is_error: true,
      duration_ms: 434,
      num_turns: 1,
      total_cost_usd: 0,
      permission_denials: [],
    };

    mock.module(CLAUDE_SDK_MODULE, () => ({
      query: async function* () {
        yield initMessage;
        yield errorResultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(
          promptPath,
          {
            sdkOptions: {},
            showFullOutput: false,
            hasJsonSchema: false,
          },
          TRUSTED_SDK_ROOT,
        ),
      ).rejects.toThrow("result is_error:true");

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage, errorResultMessage], null, 2),
      );
      expect(coreErrorSpy).toHaveBeenCalledWith(
        "Claude result reported subtype success with is_error:true (run did not complete successfully)",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });

  test("fails closed when a successful result exceeds maxTurns", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const coreErrorSpy = spyOn(
      await import("@actions/core"),
      "error",
    ).mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-opus-4-7",
    };

    const successResultMessage = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 960000,
      num_turns: 73,
      total_cost_usd: 0,
      permission_denials: [],
    };

    mock.module(CLAUDE_SDK_MODULE, () => ({
      query: async function* () {
        yield initMessage;
        yield successResultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(
          promptPath,
          {
            sdkOptions: { maxTurns: 60 },
            showFullOutput: false,
            hasJsonSchema: false,
          },
          TRUSTED_SDK_ROOT,
        ),
      ).rejects.toThrow(
        "Claude reported a successful result after 73 turns, exceeding the configured maximum of 60",
      );

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage, successResultMessage], null, 2),
      );
      expect(coreErrorSpy).toHaveBeenCalledWith(
        "Claude reported a successful result after 73 turns, exceeding the configured maximum of 60",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });

  test("keeps text, tool_use and tool_result messages ordered and stops at the result", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const { dir, promptPath } = await createRunnerTemp();

    const init = buildInitMessage();
    const assistantText = {
      type: "assistant",
      session_id: "session-abc",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Reading the file" }],
      },
    };
    const assistantToolUse = {
      type: "assistant",
      session_id: "session-abc",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Read",
            input: { file_path: "README.md" },
          },
        ],
      },
    };
    const toolResult = {
      type: "user",
      session_id: "session-abc",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "readme" },
        ],
      },
    };
    const result = buildResultMessage();
    const messageAfterResult = {
      type: "assistant",
      session_id: "session-abc",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "must not be recorded" }],
      },
    };

    let resumedAfterResult = false;
    mockAgentSdk({
      stream: async function* () {
        yield init;
        yield assistantText;
        yield assistantToolUse;
        yield toolResult;
        yield result;
        resumedAfterResult = true;
        yield messageAfterResult;
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    const runResult = await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: false,
      },
      TRUSTED_SDK_ROOT,
    );

    expect(runResult).toEqual({
      conclusion: "success",
      sessionId: "session-abc",
      executionFile: join(dir, EXECUTION_FILENAME),
    });
    expect(resumedAfterResult).toBe(false);
    await expect(readExecutionFile(dir)).resolves.toEqual([
      init,
      assistantText,
      assistantToolUse,
      toolResult,
      result,
    ]);
  });

  test("hides message bodies in the logs by default", async () => {
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "error").mockImplementation(() => {});
    spyOn(core, "info").mockImplementation(() => {});
    spyOn(core, "warning").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp("context body");
    await writeUserRequest(promptPath, "SECRET-REQUEST");

    const init = buildInitMessage();
    const assistant = {
      type: "assistant",
      session_id: "session-abc",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "SECRET-ASSISTANT-BODY" },
          {
            type: "tool_use",
            id: "toolu_secret",
            name: "Bash",
            input: { command: "SECRET-COMMAND" },
          },
        ],
      },
    };
    mockAgentSdk({
      stream: async function* () {
        yield init;
        yield assistant;
        yield buildResultMessage();
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: false,
      },
      TRUSTED_SDK_ROOT,
    );

    const logged = consoleLogSpy.mock.calls
      .map((args) => args.map(String).join(" "))
      .join("\n");
    expect(logged).toContain("full output hidden for security");
    expect(logged).toContain('"message": "Claude Code initialized"');
    expect(logged).toContain(
      "Using multi-block message with user request (content hidden)",
    );
    expect(logged).not.toContain("SECRET-ASSISTANT-BODY");
    expect(logged).not.toContain("SECRET-COMMAND");
    expect(logged).not.toContain("toolu_secret");
    expect(logged).not.toContain("SECRET-REQUEST");
    expect(logged).not.toContain("session-abc");
  });

  test("logs full message bodies when showFullOutput is set", async () => {
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "error").mockImplementation(() => {});
    spyOn(core, "info").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp("context body");
    await writeUserRequest(promptPath, "VISIBLE-REQUEST");

    const init = buildInitMessage();
    const assistant = {
      type: "assistant",
      session_id: "session-abc",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "VISIBLE-ASSISTANT-BODY" }],
      },
    };
    mockAgentSdk({
      stream: async function* () {
        yield init;
        yield assistant;
        yield buildResultMessage();
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: true,
        hasJsonSchema: false,
      },
      TRUSTED_SDK_ROOT,
    );

    const logged = consoleLogSpy.mock.calls
      .map((args) => args.map(String).join(" "))
      .join("\n");
    expect(logged).not.toContain("full output hidden for security");
    expect(logged).toContain("VISIBLE-ASSISTANT-BODY");
    expect(logged).toContain("VISIBLE-REQUEST");
    expect(logged).toContain('"session_id": "session-abc"');
  });

  test("returns an object structured_output when a JSON schema was provided", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp();
    const structuredOutput = { verdict: "pass", findings: ["a"] };

    mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage();
        yield buildResultMessage({ structured_output: structuredOutput });
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    const runResult = await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: true,
      },
      TRUSTED_SDK_ROOT,
    );

    expect(runResult.conclusion).toBe("success");
    expect(runResult.structuredOutput).toBe(JSON.stringify(structuredOutput));
  });

  test("keeps the legacy scalar structured_output behaviour", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp();

    mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage();
        yield buildResultMessage({ structured_output: "plain-text" });
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    const runResult = await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: true,
      },
      TRUSTED_SDK_ROOT,
    );

    expect(runResult.conclusion).toBe("success");
    expect(runResult.structuredOutput).toBe(JSON.stringify("plain-text"));
  });

  test("fails when a requested JSON schema produced no structured_output", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const exitCodeBefore = process.exitCode;
    const setFailedSpy = spyOn(core, "setFailed").mockImplementation(() => {});
    const missingMessage =
      "--json-schema was provided but Claude did not return structured_output. Result subtype: success";

    const { promptPath: promptWithoutOutput } = await createRunnerTemp();
    mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage();
        yield buildResultMessage();
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    await expect(
      runClaudeWithSdk(
        promptWithoutOutput,
        {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: true,
        },
        TRUSTED_SDK_ROOT,
      ),
    ).rejects.toThrow(missingMessage);
    expect(setFailedSpy).toHaveBeenNthCalledWith(1, missingMessage);
    expect(process.exitCode).toBe(exitCodeBefore);

    // A falsy scalar keeps the old truthiness behaviour: it counts as missing.
    const { promptPath: promptWithZeroOutput } = await createRunnerTemp();
    mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage();
        yield buildResultMessage({ structured_output: 0 });
      },
    });

    await expect(
      runClaudeWithSdk(
        promptWithZeroOutput,
        {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: true,
        },
        TRUSTED_SDK_ROOT,
      ),
    ).rejects.toThrow(missingMessage);
    expect(setFailedSpy).toHaveBeenNthCalledWith(2, missingMessage);
    expect(setFailedSpy).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBe(exitCodeBefore);
  });

  test("accepts a successful result whose turn count equals maxTurns", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp();

    const { captured } = mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage();
        yield buildResultMessage({ num_turns: 60 });
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    const runResult = await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: { maxTurns: 60 },
        showFullOutput: false,
        hasJsonSchema: false,
      },
      TRUSTED_SDK_ROOT,
    );

    expect(runResult.conclusion).toBe("success");
    expect(captured.options?.maxTurns).toBe(60);
    expect(coreErrorSpy).not.toHaveBeenCalled();
  });

  test("fails with the native max turns result and keeps the partial messages", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});
    const { dir, promptPath } = await createRunnerTemp();

    const init = buildInitMessage();
    const maxTurnsResult = buildResultMessage({
      subtype: "error_max_turns",
      is_error: true,
      num_turns: 61,
      errors: ["Reached maximum number of turns (60)"],
    });
    mockAgentSdk({
      stream: async function* () {
        yield init;
        yield maxTurnsResult;
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    await expect(
      runClaudeWithSdk(
        promptPath,
        {
          sdkOptions: { maxTurns: 60 },
          showFullOutput: false,
          hasJsonSchema: false,
        },
        TRUSTED_SDK_ROOT,
      ),
    ).rejects.toThrow(
      "Claude execution failed: Reached maximum number of turns (60)",
    );

    expect(coreErrorSpy).toHaveBeenCalledWith(
      "Execution failed: Reached maximum number of turns (60)",
    );
    await expect(readExecutionFile(dir)).resolves.toEqual([
      init,
      maxTurnsResult,
    ]);
  });

  test("fails when the stream ends without a result message", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});
    const { dir, promptPath } = await createRunnerTemp();

    const init = buildInitMessage();
    mockAgentSdk({
      stream: async function* () {
        yield init;
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    await expect(
      runClaudeWithSdk(
        promptPath,
        {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        },
        TRUSTED_SDK_ROOT,
      ),
    ).rejects.toThrow("No result message received from Claude");

    expect(coreErrorSpy).toHaveBeenCalledWith(
      "No result message received from Claude",
    );
    await expect(readExecutionFile(dir)).resolves.toEqual([init]);
  });

  test("sends the context before the user request and a plain string without one", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp("CONTEXT-INSTRUCTIONS");
    await writeUserRequest(promptPath, "/fix-the-bug");

    const { captured } = mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage();
        yield buildResultMessage();
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: false,
      },
      TRUSTED_SDK_ROOT,
    );

    const prompt = captured.prompt;
    if (!isAsyncIterable(prompt)) {
      throw new Error("Expected a multi-block prompt for a user request run");
    }
    const blocks: unknown[] = [];
    for await (const block of prompt) {
      blocks.push(block);
    }
    expect(blocks).toEqual([
      {
        type: "user",
        session_id: "",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            { type: "text", text: "CONTEXT-INSTRUCTIONS" },
            { type: "text", text: "/fix-the-bug" },
          ],
        },
      },
    ]);

    const { promptPath: promptWithoutRequest } =
      await createRunnerTemp("plain prompt body");
    const second = mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage();
        yield buildResultMessage();
      },
    });

    await runClaudeWithSdk(
      promptWithoutRequest,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: false,
      },
      TRUSTED_SDK_ROOT,
    );

    expect(second.captured.prompt).toBe("plain prompt body");
  });

  test("switches to the fallback permission mode and releases the prompt input", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const warningSpy = spyOn(core, "warning").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp("held prompt");

    const promptCaptured = deferred<unknown>();
    let releaseStream = () => {};
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const { permissionModeCalls } = mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage({ permissionMode: "default" });
        await streamGate;
        yield buildResultMessage();
      },
      onPrompt: (prompt) => promptCaptured.resolve(prompt),
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    const runPromise = runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: false,
        fallbackPermissionMode: "acceptEdits",
      },
      TRUSTED_SDK_ROOT,
    );

    const prompt = await promptCaptured.promise;
    if (!isAsyncIterable(prompt)) {
      throw new Error(
        "Expected a held-open prompt when a fallback permission mode is set",
      );
    }
    const promptMessages = (async () => {
      const messages: unknown[] = [];
      for await (const message of prompt) {
        messages.push(message);
      }
      return messages;
    })();

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timeoutId = setTimeout(() => resolve(false), 2000);
    });
    // The prompt input must be released when init arrives, not only when the
    // stream ends: the result message is still gated at this point.
    const releasedBeforeResult = await Promise.race([
      promptMessages.then(() => true),
      timedOut,
    ]);
    if (timeoutId) clearTimeout(timeoutId);

    releaseStream();
    const runResult = await runPromise;

    expect(runResult.conclusion).toBe("success");
    expect(releasedBeforeResult).toBe(true);
    expect(permissionModeCalls).toEqual(["acceptEdits"]);
    expect(warningSpy).toHaveBeenCalledWith(
      "Auto mode is not available for this run, for example because of its model. Using acceptEdits instead.",
    );
    expect(await promptMessages).toEqual([
      {
        type: "user",
        session_id: "",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "text", text: "held prompt" }],
        },
      },
    ]);
  });

  test("keeps running when the fallback permission mode cannot be set", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const warningSpy = spyOn(core, "warning").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp();

    const { permissionModeCalls } = mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage({ permissionMode: "default" });
        yield buildResultMessage();
      },
      onPermissionMode: async () => {
        throw new Error("mode unavailable");
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    const runResult = await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: false,
        fallbackPermissionMode: "acceptEdits",
      },
      TRUSTED_SDK_ROOT,
    );

    expect(runResult.conclusion).toBe("success");
    expect(permissionModeCalls).toEqual(["acceptEdits"]);
    expect(warningSpy).toHaveBeenCalledWith(
      "Could not switch to acceptEdits, so tool calls that need permission will be denied.",
    );
  });

  test("does not change the permission mode when the session picked its own", async () => {
    silenceConsole();
    spyOn(core, "info").mockImplementation(() => {});
    const warningSpy = spyOn(core, "warning").mockImplementation(() => {});
    const { promptPath } = await createRunnerTemp();

    const { permissionModeCalls } = mockAgentSdk({
      stream: async function* () {
        yield buildInitMessage({ permissionMode: "acceptEdits" });
        yield buildResultMessage();
      },
    });

    const { runClaudeWithSdk } = await import("../src/run-claude-sdk");
    const runResult = await runClaudeWithSdk(
      promptPath,
      {
        sdkOptions: {},
        showFullOutput: false,
        hasJsonSchema: false,
        fallbackPermissionMode: "plan",
      },
      TRUSTED_SDK_ROOT,
    );

    expect(runResult.conclusion).toBe("success");
    expect(permissionModeCalls).toEqual([]);
    const autoModeWarnings = warningSpy.mock.calls
      .map((args) => args.map(String).join(" "))
      .filter((message) => message.includes("Auto mode is not available"));
    expect(autoModeWarnings).toEqual([]);
  });
});
