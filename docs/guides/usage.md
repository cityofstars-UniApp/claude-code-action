# Usage

This fork runs managed Claude, Codex, and CodeBuddy on GitHub-hosted, egress-firewall runners. Start with the [configuration checklist](configuration.md#what-to-configure). Hosted acceptance for CodeBuddy/Codex Issue runs, Codex native delegation, Claude connectivity, and Codex PR review/mention publication has passed; see [Verification status](../README.md#verification-status) for remaining paths.

The repository trigger is `@agent`. `agent_backend` defaults to `codex`. The root Action, repository workflows, PR mentions, automatic reviews, and reusable tasks all use the managed runner; there is no direct-provider fallback.

## Repository workflows

| Path                      | Trigger                                                                             | Backend selection                                                                                    | Delivery                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Issue task                | A new ordinary Issue comment contains `@agent`                                      | `AGENT_BACKEND`, or `codex` when unset                                                               | A tracking comment reports progress. A successful managed run with changes publishes a task branch. |
| PR conversation or review | A new PR comment or submitted review contains `@agent`                              | `AGENT_BACKEND`, or `codex` when unset                                                               | On a same-repository PR, the host posts a validated reply after read-only analysis.                 |
| Automatic PR review       | A same-repository pull request is opened                                            | `AGENT_BACKEND`, or `codex` when unset                                                               | The host posts a `COMMENT` review with validated inline findings, if any.                           |
| Reusable prompt task      | A caller invokes the `workflow_call` workflow, for example from `workflow_dispatch` | Explicit `agent_backend`, then `vars.AGENT_BACKEND`, then `repository_default_backend`, then `codex` | Results appear in the step summary and workflow outputs. Managed backends use a read-only snapshot. |
| Local worktree            | A developer starts a task locally                                                   | Developer-selected                                                                                   | The developer edits, tests, commits, and pushes a branch for a PR.                                  |

The checked-in entry points are [the Issue and PR workflow](../workflows/claude.md), [automatic PR review](../workflows/claude-review.md), and [the reusable agent workflow](../workflows/agent-run.md). The copyable caller is [`examples/agent-run.yml`](../../examples/agent-run.yml). Keep each `uses:` reference pinned to a reviewed full commit when calling across repositories.

For a small, well-scoped fix, post a comment such as `@agent Fix the parser regression in #42 and run the parser tests.` Review the linked task branch and open the PR yourself after a successful managed run.

For the variable, input, and CLI-argument mapping, see [Repository variables](configuration.md#repository-variables), [Reusable workflow inputs](../workflows/agent-run.md#workflow-call-contract), and [Managed model routing](../base-action/backend/README.md#backends). The implementation and qualification boundaries are in [Multi-backend architecture](../architecture.md).

## Local development

Use one Git worktree and branch per change. See the [development environment](development-environment.md) for required tools and platform boundaries. Work in the worktree on your machine, run the repository checks, and push the branch only when it is ready for a pull request. This is local development, not a self-hosted execution path for GitHub jobs.

```bash
git worktree add ../claude-code-action-my-change -b work/my-change
cd ../claude-code-action-my-change
bun test
bun run typecheck
bun run format:check
bun run docs:check
python .github/scripts/check_workflow_hardening.py
# After committing the change:
git push -u origin work/my-change
```

## Direct root Action usage

A direct root Action call is managed-only. Set `trigger_phrase` only when overriding the `@agent` default, and provide the selected backend's role models and credentials. See the [root Action reference](../actions/root-action.md) and [configuration guide](configuration.md).
