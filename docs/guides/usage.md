# Usage

This fork runs managed Claude, Codex, and CodeBuddy on GitHub-hosted, egress-firewall runners. Start with the [configuration checklist](configuration.md#what-to-configure). Deterministic local and Linux checks cover the current declarative flows, scope and mount handling, Result MCP behavior, and generated documentation. Hosted acceptance for the current `comment` and `pr-review-multi` flows remains pending in Issue #6; older delegation, gateway, diff, and repository-context runs are component evidence only. See [Verification status](../README.md#verification-status).

The repository trigger is `@agent`. `agent_backend` defaults to `codex`. The root Action, repository workflows, PR mentions, automatic reviews, and reusable tasks all use the managed runner; there is no direct-provider fallback.

## Repository workflows

| Path                      | Trigger                                                                             | Backend selection                                                                                    | Delivery                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Issue comment             | A new ordinary Issue comment contains `@agent`                                      | `AGENT_BACKEND`, or `codex` when unset                                                               | The host posts one validated reply after read-only repository inspection.                           |
| PR conversation or review | A new PR comment or submitted review contains `@agent`                              | `AGENT_BACKEND`, or `codex` when unset                                                               | The host posts a validated reply after read-only analysis of the PR head snapshot.                  |
| Automatic PR review       | A same-repository pull request is opened                                            | `AGENT_BACKEND`, or `codex` when unset                                                               | The host posts a validated `COMMENT` review with inline findings, if any.                           |
| Reusable prompt task      | A caller invokes the `workflow_call` workflow, for example from `workflow_dispatch` | Explicit `agent_backend`, then `vars.AGENT_BACKEND`, then `repository_default_backend`, then `codex` | Results appear in the step summary and workflow outputs. Managed backends use a read-only snapshot. |
| Local worktree            | A developer starts a task locally                                                   | Developer-selected                                                                                   | The developer edits, tests, commits, and pushes a branch for a PR.                                  |

The checked-in entry points are [the Issue and PR workflow](../workflows/claude.md), [multi-reviewer PR workflow](../workflows/pr-review-multi.md), and [the reusable agent workflow](../workflows/agent-run.md). The copyable caller is [`examples/agent-run.yml`](../../examples/agent-run.yml). Keep each `uses:` reference pinned to a reviewed full commit when calling across repositories.

For a focused Issue or PR question, post a comment such as @agent Explain why the parser regression in #42 happens and suggest the smallest fix. The comment flow reads a head snapshot and responds with a host-validated reply. It does not create or push a task branch. Code-changing flows are not enabled in v1; a writable Issue path requires a separately designed write flow.

Ordinary PR comments use `flow_id: comment`. Automatic review and explicit `@agent review-pr` use `flow_id: pr-review-multi` with read-only head and diff scopes. Both submit structured items through the result MCP and cannot access a GitHub credential or an arbitrary MCP server.

## Local development

Use one local worktree and branch per change, then run the checks before opening a PR. Worktree location and the complete toolchain/check reference are owned by the [Development environment](development-environment.md) guide. This is local development, not a self-hosted execution path for GitHub jobs.

## Direct root Action usage

A direct root Action call is managed-only. Set `trigger_phrase` only when overriding the `@agent` default, and provide the selected backend's role models and credentials. See the [root Action reference](../actions/root-action.md) and [configuration guide](configuration.md).
