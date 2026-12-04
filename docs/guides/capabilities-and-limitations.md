# Capabilities and Limitations

What an agent can do depends on the execution path, not just the backend. See [Usage](usage.md#repository-workflows) for triggers and [Configuration](configuration.md#what-to-configure) for settings. GitHub-hosted verification is tracked in the [documentation index](../README.md#verification-status).

| Path                  | Can do                                                                   | Limits and delivery                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed Issue task    | Read Issue context, edit an isolated workspace, and run tests.           | The host reports progress and pushes changed files to a task branch. It does not open or merge a PR.                                                                    |
| Managed PR mention    | Analyze the same-repository PR's diff and answer a maintainer's request. | The host posts a validated reply. The CLI has no GitHub credentials or PR checkout, and cannot push changes.                                                            |
| Automatic PR review   | Analyze the same-repository PR's diff and return findings.               | The host posts a `COMMENT` review with validated inline locations, if any. It does not approve or block the PR.                                                         |
| Reusable managed task | Read a read-only snapshot and report a result.                           | Check the step summary and workflow outputs. No tracking comment or branch is published.                                                                                |
| Claude compatibility  | Use the Claude SDK path for direct Action calls and legacy Issue events. | Tools, credentials, and writes depend on the caller's settings and job permissions. See the [Claude compatibility reference](README.md#claude-compatibility-reference). |
| Local worktree        | Edit, test, commit, and push with the developer's credentials.           | This is local development, not a GitHub Actions runner.                                                                                                                 |

Managed PR analysis does not execute PR scripts. Failed, cancelled, invalid, or stale results are not published as reviews or replies. See [Security](../security.md#backend-paths-and-trust-boundaries) for the trust boundaries.
