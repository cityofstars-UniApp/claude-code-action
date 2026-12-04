/** Read the job token passed by the root Action from `${{ github.token }}`. */
export function setupGitHubToken(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const token = env.DEFAULT_WORKFLOW_TOKEN?.trim();
  if (!token) {
    throw new Error("Missing GitHub Actions job token (GITHUB_TOKEN)");
  }
  return token;
}
