import { parse as parseShellArgs } from "shell-quote";
import {
  ACCUMULATE_DELIMITER,
  escapeShellMeta,
  parseClaudeArgsToExtraArgs,
  unescapeShellMeta,
} from "./legacy-args";

// Flags whose values make up the allowed-tools list.
// Include both camelCase and hyphenated variants for CLI compatibility.
const ALLOWED_TOOLS_FLAGS = new Set(["allowedTools", "allowed-tools"]);

/**
 * Strip comment lines from a shell argument string.
 * Lines whose first non-whitespace character is `#` are removed entirely.
 * Mirrors stripShellComments in src/modes/agent/legacy-args.ts.
 */
export function stripShellComments(input: string): string {
  return input
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

/**
 * Tokenize a claude_args string the same way src/modes/agent/legacy-args.ts
 * does: strip full comment lines, escape shell metacharacters so that an unquoted
 * `Bash(gh:*)` stays one token, then run shell-quote. shell-quote returns unquoted
 * glob patterns (e.g. `mcp__github__*`) as `{ op: "glob", pattern }` objects rather
 * than strings, so recover their literal text.
 */
function tokenize(claudeArgs: string): string[] {
  return parseShellArgs(escapeShellMeta(stripShellComments(claudeArgs)))
    .map((token) => {
      if (typeof token === "string") return unescapeShellMeta(token);
      if (token && typeof token === "object" && "pattern" in token) {
        return unescapeShellMeta((token as { pattern: string }).pattern);
      }
      return null;
    })
    .filter((token): token is string => token !== null);
}

/**
 * Parse the list of allowed tool names from a user-provided claude_args string.
 *
 * This is used to decide which GitHub MCP servers to install. It MUST stay in
 * agreement with how the actual tool list is built for the SDK in
 * src/modes/agent/legacy-args.ts (parseClaudeArgsToExtraArgs): otherwise a
 * tool can be granted to Claude without its MCP server being installed, or a
 * server can be installed for a tool that was never granted (#1357).
 *
 * To stay in agreement it uses the same shell-quote tokenizer and the same
 * "an accumulating flag consumes all consecutive non-flag values" semantics,
 * so `--allowedTools "Read" "Grep" "mcp__github__get_commit"` captures all
 * three values, and commented-out lines are ignored.
 */
export function parseAllowedTools(claudeArgs: string): string[] {
  if (!claudeArgs?.trim()) return [];

  const args = tokenize(claudeArgs);
  const tools: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg?.startsWith("--")) continue;

    const flag = arg.slice(2);
    if (!ALLOWED_TOOLS_FLAGS.has(flag)) continue;

    // Consume all consecutive non-flag values, e.g.
    //   --allowedTools "Read" "Grep" "mcp__github__get_commit"
    while (i + 1 < args.length && !args[i + 1]!.startsWith("--")) {
      i++;
      for (const tool of args[i]!.split(",")) {
        const trimmed = tool.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          tools.push(trimmed);
        }
      }
    }
  }

  return tools;
}

/**
 * The patterns of the `Bash(...)` deny rules in a claude_args string. It reads the
 * arguments the same way as the code that passes them to the CLI, including the
 * `--disallowedTools=...` form, so it sees every rule the CLI receives.
 */
export function parseDeniedBashPatterns(claudeArgs: string): string[] {
  const values = Object.entries(parseClaudeArgsToExtraArgs(claudeArgs)).flatMap(
    ([key, value]) => {
      const [flag, inlineValue] = key.split(/=(.*)/s);
      return flag === "disallowedTools" || flag === "disallowed-tools"
        ? [inlineValue ?? "", value ?? ""]
        : [];
    },
  );
  const patterns = values.flatMap((value) => [
    // Whole rules, whose own text can hold parentheses: Bash(git add "app/(auth)/*").
    ...value
      .split(ACCUMULATE_DELIMITER)
      .flatMap((part) => part.match(RULE) ?? [])
      .flatMap((rule) => rule.trim().match(/^Bash\((.*)\)$/)?.[1] ?? []),
    // Also whatever looks like a rule, so that one the CLI can't read still denies.
    ...[...value.matchAll(/Bash\(([^)]*)\)/g)].map((match) => match[1]!),
  ]);
  return [...new Set(patterns)];
}
const RULE = /(?:\([^)]*\)?|[^ ,(])+/g;
