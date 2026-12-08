# Capabilities and Limitations

What an agent can do depends on the managed execution profile, not just the model provider. See [Usage](usage.md#repository-workflows) for triggers and [Configuration](configuration.md#what-to-configure) for settings. GitHub-hosted verification is tracked in the [documentation index](../README.md#verification-status).

| Path                  | Can do                                                                                                       | Limits and delivery                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Issue comment         | Read Issue context and a read-only repository snapshot.                                                      | The host posts one validated reply. The CLI cannot edit files, push, or open a PR.                              |
| PR comment            | Answer from a read-only PR head snapshot using native list/read/search tools.                                | The host replies to the original PR conversation or inline thread after freshness validation.                   |
| Automatic PR review   | Review read-only head and diff scopes and optionally delegate test coverage to a registered native subagent. | The host posts a `COMMENT` review with validated inline locations, if any. It does not approve or block the PR. |
| Reusable managed task | Read a read-only snapshot and report a result.                                                               | Check the step summary and workflow outputs. No tracking comment or branch is published.                        |
| Local worktree        | Edit, test, commit, and push with the developer's credentials.                                               | This is local development, not a GitHub Actions runner.                                                         |

The declarative flows use native file tools under Bubblewrap mounts. Only configured scopes are visible, and target repository agent and MCP configuration is removed before host-owned resources are installed. The result MCP exposes only `submit_result` and `update_result`. Freshness, validation, cancellation, and the shared deadline fail closed.
Failed, cancelled, invalid, or stale results are not published as reviews or replies. User-configurable MCP configuration, custom settings, output schemas, and arbitrary CLI arguments remain outside the managed interface. The host owns separate internal workspace and result MCP services. Neither is a public MCP surface. See [Security](../security.md#managed-only-boundary) for the trust boundaries.

The current v1 entry points have no writable Issue flow. Legacy task-branch publication remains internal compatibility code and is not selected by a current `flow_id` run. A writable Issue path must be designed separately and must not be restored by widening the read-only `comment` flow.
