# Capabilities and Limitations

What an agent can do depends on the managed execution profile, not just the model provider. See [Usage](usage.md#repository-workflows) for triggers and [Configuration](configuration.md#what-to-configure) for settings. GitHub-hosted verification is tracked in the [documentation index](../README.md#verification-status).

| Path                 | Can do                                                                                           | Limits and delivery                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Issue comment        | Read Issue context and a read-only repository snapshot.                                          | The host posts one validated reply. The CLI cannot edit files, push, or open a PR.                              |
| PR comment           | Answer from a read-only PR head snapshot: Codex uses workspace MCP; CodeBuddy uses native tools. | The host replies to the PR conversation after freshness validation.                                             |
| Automatic PR review  | Run the Router, selected Specialists and Judge with read-only evidence.                          | The host posts a `COMMENT` review with validated inline locations, if any. It does not approve or block the PR. |
| Issue implementation | Commit locally in an authorized worktree.                                                        | The Host verifies the branch and, for `implement-pr`, handles draft PR publication.                             |
| Reusable flows       | Run one of the [four registered flows](../workflows/prompt-assembly/README.md).                  | The selected flow retains its authorization, scope and publication rules.                                       |
| Local worktree       | Edit, test, commit, and push with the developer's credentials.                                   | This is local development, not a GitHub Actions runner.                                                         |

The declarative flows expose only configured scopes under Bubblewrap mounts. Codex list/read/search use the host-owned workspace MCP; CodeBuddy uses native `Glob`/`Read`/`Grep`. Every current flow uses the host-owned result MCP, which exposes only `submit_result` and `update_result`. Target repository agent and MCP configuration is removed before host-owned resources are installed. Freshness, validation, cancellation, and the shared deadline fail closed.
Failed, cancelled, invalid, or stale results are not published as reviews or replies. User-configurable MCP configuration, custom settings, output schemas, and arbitrary CLI arguments remain outside the managed interface. The host owns the result MCP for every current flow and the workspace MCP for Codex current flows or legacy repository mode. Neither is a public MCP surface. See [Security](../security.md#managed-only-boundary) for the trust boundaries.

Issue implementation is disabled by default. See [configuration](configuration.md) for the required policy and [usage](usage.md#repository-workflows) for plan selection.
