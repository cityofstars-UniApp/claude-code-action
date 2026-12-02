import * as core from "@actions/core";
import { readFile, access } from "fs/promises";
import { dirname, join } from "path";
import type {
  query,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ParsedSdkOptions } from "./parse-sdk-options";
import { writeExecutionFile } from "./execution-file";
import { SdkResolutionError, resolveSdkModule } from "./backends/registry";
import {
  isClaudeTerminalSuccess,
  claudeResultExceedsMaxTurns,
} from "./backends/claude/terminal";

export type ClaudeRunResult = {
  executionFile?: string;
  sessionId?: string;
  conclusion: "success" | "failure";
  structuredOutput?: string;
};

/**
 * Loads the pinned Claude Agent SDK `query()` at execution time.
 *
 * The value import is deliberately not static: importing the legacy entry
 * points must not load the SDK, start a CLI or resolve a package. This function
 * resolves the fixed dependency inside `sdkRoot` (the base-action package root
 * when omitted) with the same pin, package-name, entry and path-boundary checks
 * the agent-contract adapters use, then imports that exact module path, so the
 * legacy chain and the contract chain can never load different SDK instances.
 * There is no install, PATH lookup or second-location fallback.
 *
 * Error messages are fixed text: a resolution failure is reported without
 * repeating host paths.
 */
export async function loadClaudeSdkQuery(
  sdkRoot?: string,
): Promise<typeof query> {
  let modulePath: string;
  try {
    modulePath = resolveSdkModule("claude", sdkRoot).modulePath;
  } catch (error) {
    if (error instanceof SdkResolutionError) {
      throw new Error(
        "The pinned Claude SDK is not installed at the dependency layout",
      );
    }
    throw error;
  }

  let loaded: unknown;
  try {
    loaded = await import(modulePath);
  } catch {
    throw new Error("The pinned Claude SDK module could not be loaded");
  }
  const moduleQuery =
    typeof loaded === "object" && loaded !== null
      ? (loaded as { readonly query?: unknown }).query
      : undefined;
  if (typeof moduleQuery !== "function") {
    throw new Error(
      "The pinned Claude SDK does not expose the fixed query() export",
    );
  }
  return moduleQuery as typeof query;
}

/** Filename for the user request file, written by prompt generation */
const USER_REQUEST_FILENAME = "claude-user-request.txt";

/**
 * Check if a file exists
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a prompt configuration for the SDK.
 * If a user request file exists alongside the prompt file, returns a multi-block
 * SDKUserMessage that enables slash command processing in the CLI.
 * Otherwise, returns the prompt as a simple string, or as a single-block message
 * when the session has to take control requests. Those need its input open, and
 * the SDK closes it once the prompt ends, so the prompt then waits for holdOpenUntil.
 */
async function createPromptConfig(
  promptPath: string,
  showFullOutput: boolean,
  holdOpenUntil?: Promise<void>,
): Promise<string | AsyncIterable<SDKUserMessage>> {
  const promptContent = await readFile(promptPath, "utf-8");

  // Check for user request file in the same directory
  const userRequestPath = join(dirname(promptPath), USER_REQUEST_FILENAME);
  const hasUserRequest = await fileExists(userRequestPath);

  if (!hasUserRequest) {
    // No user request file - use simple string prompt
    if (!holdOpenUntil) return promptContent;
    return (async function* (): AsyncGenerator<SDKUserMessage> {
      yield {
        type: "user",
        session_id: "",
        message: {
          role: "user",
          content: [{ type: "text", text: promptContent }],
        },
        parent_tool_use_id: null,
      };
      await holdOpenUntil;
    })();
  }

  // User request file exists - create multi-block message
  const userRequest = await readFile(userRequestPath, "utf-8");
  if (showFullOutput) {
    console.log("Using multi-block message with user request:", userRequest);
  } else {
    console.log("Using multi-block message with user request (content hidden)");
  }

  // Create an async generator that yields a single multi-block message
  // The context/instructions go first, then the user's actual request last
  // This allows the CLI to detect and process slash commands in the user request
  async function* createMultiBlockMessage(): AsyncGenerator<SDKUserMessage> {
    yield {
      type: "user",
      session_id: "",
      message: {
        role: "user",
        content: [
          { type: "text", text: promptContent }, // Instructions + GitHub context
          { type: "text", text: userRequest }, // User's request (may be a slash command)
        ],
      },
      parent_tool_use_id: null,
    };
    await holdOpenUntil;
  }

  return createMultiBlockMessage();
}

type ModelUsageSummary = Record<
  string,
  {
    contextWindow: number;
    maxOutputTokens: number;
  }
>;

/**
 * Keep resolved model limits visible without exposing token usage or cost details.
 */
function sanitizeModelUsage(
  modelUsage: SDKResultMessage["modelUsage"] | undefined,
): ModelUsageSummary | undefined {
  if (!modelUsage) {
    return undefined;
  }

  return Object.fromEntries(
    Object.entries(modelUsage).map(([model, usage]) => [
      model,
      {
        contextWindow: usage.contextWindow,
        maxOutputTokens: usage.maxOutputTokens,
      },
    ]),
  );
}

/**
 * Sanitizes SDK output to match CLI sanitization behavior
 */
function sanitizeSdkOutput(
  message: SDKMessage,
  showFullOutput: boolean,
): string | null {
  if (showFullOutput) {
    return JSON.stringify(message, null, 2);
  }

  // System initialization - safe to show
  if (message.type === "system" && message.subtype === "init") {
    return JSON.stringify(
      {
        type: "system",
        subtype: "init",
        message: "Claude Code initialized",
        model: "model" in message ? message.model : "unknown",
      },
      null,
      2,
    );
  }

  // Result messages - show sanitized summary
  if (message.type === "result") {
    const resultMsg = message as SDKResultMessage;
    return JSON.stringify(
      {
        type: "result",
        subtype: resultMsg.subtype,
        is_error: resultMsg.is_error,
        duration_ms: resultMsg.duration_ms,
        num_turns: resultMsg.num_turns,
        total_cost_usd: resultMsg.total_cost_usd,
        permission_denials_count: resultMsg.permission_denials?.length ?? 0,
        modelUsage: sanitizeModelUsage(resultMsg.modelUsage),
      },
      null,
      2,
    );
  }

  // Suppress other message types in non-full-output mode
  return null;
}

/**
 * Run Claude using the Agent SDK
 *
 * `sdkRoot` is the internal layout anchor for the pinned SDK dependency (see
 * `loadClaudeSdkQuery()`); it is not one of the legacy options and cannot be
 * set from an Action input.
 */
export async function runClaudeWithSdk(
  promptPath: string,
  {
    sdkOptions,
    showFullOutput,
    hasJsonSchema,
    fallbackPermissionMode,
  }: ParsedSdkOptions,
  sdkRoot?: string,
): Promise<ClaudeRunResult> {
  // Create prompt configuration - may be a string or multi-block message
  let releasePrompt = () => {};
  const promptHeldOpen = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });
  const prompt = await createPromptConfig(
    promptPath,
    showFullOutput,
    fallbackPermissionMode ? promptHeldOpen : undefined,
  );

  if (!showFullOutput) {
    console.log(
      "Running Claude Code via SDK (full output hidden for security)...",
    );
    console.log(
      "Rerun in debug mode or enable `show_full_output: true` in your workflow file for full output.",
    );
  }

  console.log(`Running Claude with prompt from file: ${promptPath}`);
  // Log SDK options without env (which could contain sensitive data)
  const { env, extraArgs, ...optionsToLog } = sdkOptions;
  console.log("SDK options:", JSON.stringify(optionsToLog, null, 2));

  // Loaded here, not at module import: an unused or refused run must not load
  // the SDK, and a load failure must not write an empty execution file.
  const sdkQuery = await loadClaudeSdkQuery(sdkRoot);

  const messages: SDKMessage[] = [];
  let resultMessage: SDKResultMessage | undefined;

  try {
    const session = sdkQuery({ prompt, options: sdkOptions });
    for await (const message of session) {
      messages.push(message);

      if (message.type === "system" && message.subtype === "init") {
        // A session that can't use auto mode starts in Manual without an error.
        if (fallbackPermissionMode && message.permissionMode === "default") {
          core.warning(
            `Auto mode is not available for this run, for example because of its model. Using ${fallbackPermissionMode} instead.`,
          );
          try {
            await session.setPermissionMode(fallbackPermissionMode);
          } catch {
            core.warning(
              `Could not switch to ${fallbackPermissionMode}, so tool calls that need permission will be denied.`,
            );
          }
        }
        releasePrompt();
      }

      const sanitized = sanitizeSdkOutput(message, showFullOutput);
      if (sanitized) {
        console.log(sanitized);
      }

      if (message.type === "result") {
        resultMessage = message as SDKResultMessage;
        // The SDK's query() iterator should close itself after the
        // result message, but in some workflow contexts (notably
        // pull_request-triggered runs) it stays open indefinitely and
        // the for-await hangs until the workflow's timeout-minutes
        // kills the job. This causes the action to "succeed" inside
        // Claude (verdict posted, $cost recorded) but be reported as
        // cancelled with no execution-output.json written. Break
        // explicitly: by SDK contract no further messages follow a
        // result, so the break is safe.
        break;
      }
    }
  } catch (error) {
    console.error("SDK execution error:", error);
    await writeExecutionFile(messages);
    throw new Error(`SDK execution error: ${error}`);
  } finally {
    releasePrompt();
  }

  const result: ClaudeRunResult = {
    conclusion: "failure",
  };

  const executionFile = await writeExecutionFile(messages);
  if (executionFile) {
    result.executionFile = executionFile;
  }

  // Extract session_id from system.init message
  const initMessage = messages.find(
    (m) => m.type === "system" && "subtype" in m && m.subtype === "init",
  );
  if (initMessage && "session_id" in initMessage && initMessage.session_id) {
    result.sessionId = initMessage.session_id as string;
    core.info(`Set session_id: ${result.sessionId}`);
  }

  if (!resultMessage) {
    core.error("No result message received from Claude");
    throw new Error("No result message received from Claude");
  }

  if (
    isClaudeTerminalSuccess(resultMessage) &&
    claudeResultExceedsMaxTurns(resultMessage, sdkOptions.maxTurns)
  ) {
    const message = `Claude reported a successful result after ${resultMessage.num_turns} turns, exceeding the configured maximum of ${sdkOptions.maxTurns}`;
    core.error(message);
    throw new Error(message);
  }

  // subtype "success" with is_error:true means the run errored without producing
  // a real result — treat it as failure so CI does not show a misleading green check.
  const isSuccess = isClaudeTerminalSuccess(resultMessage);
  result.conclusion = isSuccess ? "success" : "failure";

  // Handle structured output
  if (hasJsonSchema) {
    if (
      isSuccess &&
      "structured_output" in resultMessage &&
      resultMessage.structured_output
    ) {
      result.structuredOutput = JSON.stringify(resultMessage.structured_output);
      core.info(
        `Set structured_output with ${Object.keys(resultMessage.structured_output as object).length} field(s)`,
      );
    } else {
      core.setFailed(
        `--json-schema was provided but Claude did not return structured_output. Result subtype: ${resultMessage.subtype}`,
      );
      result.conclusion = "failure";
      throw new Error(
        `--json-schema was provided but Claude did not return structured_output. Result subtype: ${resultMessage.subtype}`,
      );
    }
  }

  if (!isSuccess) {
    if (resultMessage.subtype === "success" && resultMessage.is_error) {
      core.error(
        "Claude result reported subtype success with is_error:true (run did not complete successfully)",
      );
    }
    if ("errors" in resultMessage && resultMessage.errors) {
      core.error(`Execution failed: ${resultMessage.errors.join(", ")}`);
    }
    throw new Error(
      `Claude execution failed: ${
        resultMessage.subtype === "success" && resultMessage.is_error
          ? "result is_error:true"
          : "errors" in resultMessage && resultMessage.errors
            ? resultMessage.errors.join(", ")
            : "unknown error"
      }`,
    );
  }

  return result;
}
