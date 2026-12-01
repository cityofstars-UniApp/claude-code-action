import type { Options, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

/** Preserve legacy's !is_error truthiness semantics, including missing flags. */
export function isClaudeTerminalSuccess(result: SDKResultMessage): boolean {
  return result.subtype === "success" && !result.is_error;
}

/** Pure legacy comparison; runtime transport validation belongs to execution. */
export function claudeResultExceedsMaxTurns(
  result: SDKResultMessage,
  maxTurns: Options["maxTurns"],
): boolean {
  return maxTurns !== undefined && result.num_turns > maxTurns;
}
