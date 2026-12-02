#!/usr/bin/env bun

import * as core from "@actions/core";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { resolveSdkModule } from "../src/backends/registry";
import type { ClaudeOptions } from "../src/run-claude";
import type { ClaudeRunResult } from "../src/run-claude-sdk";

/** Execution file name, fixed by the action's output contract. */
const EXECUTION_FILENAME = "claude-execution-output.json";

/**
 * The distribution package root whose `node_modules` owns the pinned SDK, as
 * the engine passes it to this facade. The repository root is the layout
 * installed for the whole workspace.
 */
const TRUSTED_SDK_ROOT = resolve(import.meta.dir, "..", "..");

/** The exact module the facade imports once the run starts. */
const CLAUDE_SDK_MODULE = resolveSdkModule(
  "claude",
  TRUSTED_SDK_ROOT,
).modulePath;

/** Options the SDK runner hands to query(), limited to what these tests read. */
type CapturedOptions = {
  extraArgs?: Record<string, string | null>;
  model?: string;
  maxTurns?: number;
  allowedTools?: string[];
  pathToClaudeCodeExecutable?: string;
  systemPrompt?: { type?: string; preset?: string; append?: string };
  fallbackModel?: string;
};

type CapturedQuery = { prompt?: unknown; options?: CapturedOptions };

/** What the fake SDK session streams: messages, then an optional error. */
type FakeSession = { messages: unknown[]; error?: Error };

let fakeSession: FakeSession = { messages: [] };
let captured: CapturedQuery = {};

/**
 * Replaces only the Agent SDK with a fake query(), so the real
 * runClaudeWithSdk still runs behind runClaude. Mocking the facade's own module
 * would leak into every later test file that imports run-claude-sdk. The target
 * is the resolved module path, because the runner loads the pinned SDK by the
 * path the trusted resolution returned rather than by package name.
 */
function mockAgentSdk() {
  mock.module(CLAUDE_SDK_MODULE, () => ({
    query: (params: { prompt: unknown; options?: CapturedOptions }) => {
      captured = { prompt: params.prompt, options: params.options };
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const message of fakeSession.messages) {
            yield message;
          }
          if (fakeSession.error) {
            throw fakeSession.error;
          }
        },
        async setPermissionMode() {},
      };
    },
  }));
}

function initMessage(sessionId = "session-abc") {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "claude-sonnet-4-6",
  };
}

function successResult(overrides: Record<string, unknown> = {}) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 12,
    num_turns: 1,
    total_cost_usd: 0,
    permission_denials: [],
    ...overrides,
  };
}

describe("runClaude", () => {
  const originalRunnerTemp = process.env.RUNNER_TEMP;
  let tempDir: string | undefined;
  let setOutputSpy: { mockRestore(): void };
  let setFailedSpy: { mockRestore(): void };
  let processExitSpy: { mockRestore(): void };

  /** Creates a run temp dir with a prompt file, as prompt generation does. */
  async function createRunnerTemp(contents = "test prompt") {
    tempDir = await mkdtemp(join(tmpdir(), "claude-facade-"));
    process.env.RUNNER_TEMP = tempDir;
    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, contents);
    return { dir: tempDir, promptPath };
  }

  beforeEach(() => {
    fakeSession = { messages: [] };
    captured = {};
    mockAgentSdk();
    spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "error").mockImplementation(() => {});
    spyOn(core, "info").mockImplementation(() => {});
    setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    setFailedSpy = spyOn(core, "setFailed").mockImplementation(() => {});
    processExitSpy = spyOn(process, "exit").mockImplementation(() => {
      throw new Error("Process exit");
    });
  });

  afterEach(async () => {
    setOutputSpy.mockRestore();
    setFailedSpy.mockRestore();
    processExitSpy.mockRestore();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    if (originalRunnerTemp === undefined) {
      delete process.env.RUNNER_TEMP;
    } else {
      process.env.RUNNER_TEMP = originalRunnerTemp;
    }
    mock.restore();
  });

  test("should keep the runClaude, ClaudeOptions and ClaudeRunResult exports", async () => {
    const { runClaude } = await import("../src/run-claude");
    const options: ClaudeOptions = {};
    const { dir, promptPath } = await createRunnerTemp("facade prompt body");
    fakeSession = {
      messages: [initMessage("session-123"), successResult()],
    };

    expect(typeof runClaude).toBe("function");
    // The real runner builds the result object, so only its shape is part of
    // the facade's contract.
    const result: ClaudeRunResult = await runClaude(
      promptPath,
      options,
      TRUSTED_SDK_ROOT,
    );

    expect(result).toEqual({
      conclusion: "success",
      sessionId: "session-123",
      executionFile: join(dir, EXECUTION_FILENAME),
    });
    expect(captured.prompt).toBe("facade prompt body");
  });

  test("should parse legacy options and pass resume through to the SDK", async () => {
    const { runClaude } = await import("../src/run-claude");
    const options: ClaudeOptions = {
      claudeArgs:
        '--resume session-123 --json-schema \'{"type":"object"}\' --allowed-tools "Read,Edit"',
      model: "claude-sonnet-4-6",
      maxTurns: "7",
      showFullOutput: "false",
      pathToClaudeCodeExecutable: "/usr/local/bin/claude",
      appendSystemPrompt: "append",
      fallbackModel: "claude-haiku-4-5",
      fallbackPermissionMode: "acceptEdits",
    };
    const { dir, promptPath } = await createRunnerTemp();
    fakeSession = {
      messages: [
        initMessage("session-resumed"),
        successResult({ structured_output: { verdict: "pass" } }),
      ],
    };

    const result = await runClaude(promptPath, options, TRUSTED_SDK_ROOT);

    // --resume reaches the SDK as an extra arg; parseSdkOptions keeps it there.
    expect(captured.options?.extraArgs?.["resume"]).toBe("session-123");
    expect(captured.options?.maxTurns).toBe(7);
    expect(captured.options?.model).toBe("claude-sonnet-4-6");
    expect(captured.options?.allowedTools).toEqual(["Read", "Edit"]);
    expect(captured.options?.pathToClaudeCodeExecutable).toBe(
      "/usr/local/bin/claude",
    );
    expect(captured.options?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: "append",
    });
    expect(captured.options?.fallbackModel).toBe("claude-haiku-4-5");

    // The session id and the execution file come back from the real runner.
    expect(result).toEqual({
      conclusion: "success",
      sessionId: "session-resumed",
      executionFile: join(dir, EXECUTION_FILENAME),
      structuredOutput: JSON.stringify({ verdict: "pass" }),
    });
    expect(setFailedSpy).not.toHaveBeenCalled();
  });

  test("should leave outputs and the exit status to the caller", async () => {
    const { runClaude } = await import("../src/run-claude");
    const { promptPath } = await createRunnerTemp();
    fakeSession = { messages: [initMessage(), successResult()] };

    await runClaude(promptPath, {}, TRUSTED_SDK_ROOT);

    expect(captured.prompt).toBe("test prompt");
    expect(setOutputSpy).not.toHaveBeenCalled();
    expect(setFailedSpy).not.toHaveBeenCalled();
    expect(processExitSpy).not.toHaveBeenCalled();
  });

  test("should throw execution errors to the caller unchanged", async () => {
    const { runClaude } = await import("../src/run-claude");
    const { dir, promptPath } = await createRunnerTemp();
    fakeSession = {
      messages: [initMessage("session-partial")],
      error: new Error("Claude Code returned error_max_turns"),
    };

    await expect(runClaude(promptPath, {}, TRUSTED_SDK_ROOT)).rejects.toThrow(
      "SDK execution error: Error: Claude Code returned error_max_turns",
    );
    // The runner keeps the messages it did receive before failing.
    await expect(
      readFile(join(dir, EXECUTION_FILENAME), "utf-8"),
    ).resolves.toBe(JSON.stringify([initMessage("session-partial")], null, 2));
    expect(setOutputSpy).not.toHaveBeenCalled();
    expect(setFailedSpy).not.toHaveBeenCalled();
    expect(processExitSpy).not.toHaveBeenCalled();
  });
});
