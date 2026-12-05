/**
 * Validates the managed Claude role credential used by the internal SDK
 * adapter. Production managed runs use the role keys and loopback gateway.
 */
export function validateEnvironmentVariables(
  env: NodeJS.ProcessEnv = process.env,
) {
  const credential = env.CLAUDE_MAIN_API_KEY || env.CLAUDE_SUBAGENT_API_KEY;
  if (!credential) {
    throw new Error(
      "Environment variable validation failed:\n  - CLAUDE_MAIN_API_KEY or CLAUDE_SUBAGENT_API_KEY is required for the Claude role adapter.",
    );
  }
}
