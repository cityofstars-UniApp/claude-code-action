import { runClaudeWithSdk } from "./run-claude-sdk";
import type { ClaudeRunResult } from "./run-claude-sdk";
import { parseSdkOptions } from "./parse-sdk-options";

import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";

export type ClaudeOptions = {
  claudeArgs?: string;
  model?: string;
  pathToClaudeCodeExecutable?: string;
  allowedTools?: string;
  disallowedTools?: string;
  maxTurns?: string;
  mcpConfig?: string;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  fallbackModel?: string;
  showFullOutput?: string;
  /** Mode to switch to when auto mode was asked for but isn't available. */
  fallbackPermissionMode?: PermissionMode;
};

/**
 * Legacy Claude entry point. Its API is unchanged.
 *
 * `sdkRoot` is the only addition, and it is an internal layout anchor: the
 * engine that owns this entry point names the distribution package root whose
 * `node_modules` holds the pinned Claude Agent SDK. Omitted, the directly used
 * base-action package root applies. It is never an Action input, an option
 * value, the working directory or an environment value, and it never selects a
 * different SDK version or a fallback location.
 */
export async function runClaude(
  promptPath: string,
  options: ClaudeOptions,
  sdkRoot?: string,
): Promise<ClaudeRunResult> {
  const parsedOptions = parseSdkOptions(options);
  return runClaudeWithSdk(promptPath, parsedOptions, sdkRoot);
}
