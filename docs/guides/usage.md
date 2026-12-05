# Usage

This fork runs managed Claude, Codex, and CodeBuddy on GitHub-hosted, egress-firewall runners. Start with the [configuration checklist](configuration.md#what-to-configure). Hosted acceptance for CodeBuddy/Codex Issue runs, Codex native delegation, Claude connectivity, and Codex PR diff-mode review/mention publication has passed; Codex repository-context automatic review has passed hosted cross-file and small-PR acceptance; Claude/CodeBuddy context acceptance and other remaining paths are tracked in [Verification status](../README.md#verification-status).

The repository trigger is `@agent`. `agent_backend` defaults to `codex`. The root Action, repository workflows, PR mentions, automatic reviews, and reusable tasks all use the managed runner; there is no direct-provider fallback.

## Repository workflows

| Path                      | Trigger                                                                             | Backend selection                                                                                    | Delivery                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Issue task                | A new ordinary Issue comment contains `@agent`                                      | `AGENT_BACKEND`, or `codex` when unset                                                               | A tracking comment reports progress. A successful managed run with changes publishes a task branch. |
| PR conversation or review | A new PR comment or submitted review contains `@agent`                              | `AGENT_BACKEND`, or `codex` when unset; `AGENT_PR_REVIEW_CONTEXT` selects `diff` or `repository`     | On a same-repository PR, the host posts a validated reply after read-only analysis.                 |
| Automatic PR review       | A same-repository pull request is opened                                            | `AGENT_BACKEND`, or `codex` when unset; `AGENT_PR_REVIEW_CONTEXT` selects `diff` or `repository`     | The host posts a `COMMENT` review with validated inline findings, if any.                           |
| Reusable prompt task      | A caller invokes the `workflow_call` workflow, for example from `workflow_dispatch` | Explicit `agent_backend`, then `vars.AGENT_BACKEND`, then `repository_default_backend`, then `codex` | Results appear in the step summary and workflow outputs. Managed backends use a read-only snapshot. |
| Local worktree            | A developer starts a task locally                                                   | Developer-selected                                                                                   | The developer edits, tests, commits, and pushes a branch for a PR.                                  |

The checked-in entry points are [the Issue and PR workflow](../workflows/claude.md), [automatic PR review](../workflows/claude-review.md), and [the reusable agent workflow](../workflows/agent-run.md). The copyable caller is [`examples/agent-run.yml`](../../examples/agent-run.yml). Keep each `uses:` reference pinned to a reviewed full commit when calling across repositories.

For a small, well-scoped fix, post a comment such as `@agent Fix the parser regression in #42 and run the parser tests.` Review the linked task branch and open the PR yourself after a successful managed run.

PR review and mention analysis use `diff` by default. Set `AGENT_PR_REVIEW_CONTEXT=repository` to give the model a read-only head tree at `/agent/workspace`, an auxiliary base tree at `/agent/base`, and the complete aggregate diff and per-file patches at `/agent/review`. Repository mode uses only the fixed list/search/read context tools; it does not run tests, builds, shell commands, or writes. See [Managed PR modes](../actions/root-action.md#managed-pr-modes) before enabling it.

For the variable, input, and CLI-argument mapping, see [Repository variables](configuration.md#repository-variables), [Reusable workflow inputs](../workflows/agent-run.md#workflow-call-contract), and [Managed model routing](../base-action/backend/README.md#backends). The implementation and qualification boundaries are in [Multi-backend architecture](../architecture.md).

## Local development

Use one local worktree and branch per change, then run the checks before opening a PR. Worktree location and the complete toolchain/check reference are owned by the [Development environment](development-environment.md) guide. This is local development, not a self-hosted execution path for GitHub jobs.

## Direct root Action usage

A direct root Action call is managed-only. Set `trigger_phrase` only when overriding the `@agent` default, and provide the selected backend's role models and credentials. See the [root Action reference](../actions/root-action.md) and [configuration guide](configuration.md).
