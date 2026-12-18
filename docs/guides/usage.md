# Usage

This fork runs managed Claude, Codex, and CodeBuddy on GitHub-hosted, egress-firewall runners. Start with the [configuration checklist](configuration.md#what-to-configure). Deterministic local and Linux checks cover the v2 declarative flows, scope and mount handling, Result MCP behavior, publication reconciliation, diagnostics, and generated documentation. See the [historical Issue #101 acceptance record](hosted-acceptance-issue-101.md) for earlier hosted and WSL evidence.

The repository trigger is `@agent`. `agent_backend` defaults to `codex`. The root Action, repository workflows, PR mentions, automatic reviews, and reusable tasks all use the managed runner; there is no direct-provider fallback.

## Repository workflows

| Path                       | Trigger                                                                                                     | Backend selection                                                                                    | Delivery                                                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Issue comment              | A new ordinary Issue comment contains `@agent`                                                              | `AGENT_BACKEND`, or `codex` when unset                                                               | The host posts one validated reply after read-only repository inspection.                          |
| PR conversation comment    | A new PR conversation comment starts with `@agent`                                                          | `AGENT_BACKEND`, or `codex` when unset                                                               | The host posts a validated reply after read-only analysis of the PR head snapshot.                 |
| Automatic PR review        | `CI All` succeeds for the initial head of a same-repository PR and the resolver verifies the opening marker | `AGENT_BACKEND`, or `codex` when unset                                                               | The host posts a validated `COMMENT` review with inline findings, if any.                          |
| Reusable event-routed task | `pull_request.opened` or a leading `@agent` Issue/PR conversation comment                                   | Explicit `agent_backend`, then `vars.AGENT_BACKEND`, then `repository_default_backend`, then `codex` | The selected `comment` or `pr-review` flow publishes through the caller-granted write permissions. |
| Local worktree             | A developer starts a task locally                                                                           | Developer-selected                                                                                   | The developer edits, tests, commits, and pushes a branch for a PR.                                 |

The checked-in entry points are [the Issue and PR workflow](../workflows/claude.md), [multi-reviewer PR workflow](../workflows/pr-review-multi.md), and [the reusable agent workflow](../workflows/agent-run.md). The copyable caller is [`examples/agent-run.yml`](../../examples/agent-run.yml). Both it and the event-routed acceptance caller pin the final reusable workflow object while retaining the reviewed internal Action runtime pin. Keep each `uses:` reference pinned to a reviewed full commit when calling across repositories.

For a focused Issue or PR question, post a comment such as `@agent Explain why the parser regression in #42 happens and suggest the smallest fix`. The comment flow reads a head snapshot and publishes a Host-validated reply.

To request changes, first ask for an implementation plan in an ordinary Issue comment. After reviewing the reply, the owner can post `@agent implement plan=<comment_id> [<request>]` for a branch or `@agent implement-pr plan=<comment_id> [<request>]` for a draft PR. Use the ID of the Host's reply. Configure the write policy before triggering either flow. See the [branch workflow](../workflows/issue-implement.md) and [draft PR workflow](../workflows/issue-implement-pr.md).

Ordinary PR comments use `flow_id: comment`. Automatic review runs once when `CI All` succeeds for the PR's opening head. An explicit `@agent review-pr` command reviews the current head immediately. Both use `flow_id: pr-review` with read-only head and diff scopes. Both run the v2 declarative workflow runtime, submit structured items through Result MCP, and cannot access a GitHub credential, arbitrary workflow YAML, or an arbitrary MCP server.

## Local development

Use one local worktree and branch per change, then run the checks before opening a PR. Worktree location and the complete toolchain/check reference are owned by the [Development environment](development-environment.md) guide. This is local development, not a self-hosted execution path for GitHub jobs.

## Direct root Action usage

A direct root Action call is managed-only. Current event-routed flows require the fixed leading `@agent` trigger; provide the selected backend's role models and credentials. See the [root Action reference](../actions/root-action.md) and [configuration guide](configuration.md).
