# Usage

This fork runs repository workflows on GitHub-hosted, egress-firewall runners and can route a task to Claude, Codex, or CodeBuddy. Start with the [configuration checklist](configuration.md#what-to-configure). CodeBuddy/Codex Issue runs, Codex native delegation, Claude connectivity, and Codex PR review/mention publication have passed hosted acceptance; see [Verification status](../README.md#verification-status) for remaining paths.

The checked-in repository workflows use `@agent`. A direct Action call keeps the Claude-compatible default trigger, `@claude`, unless `trigger_phrase` changes it.

## Repository workflows

| Path                      | Trigger                                                                             | Backend selection                                                                                    | Delivery                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Issue task                | A new ordinary Issue comment contains `@agent`                                      | `AGENT_BACKEND`, or `codex` when unset                                                               | A tracking comment reports progress. A successful managed run with changes publishes a task branch. |
| Issue creation            | A new Issue contains `@agent` in its title or body                                  | Claude compatibility path                                                                            | Claude reports progress in a tracking comment.                                                      |
| PR conversation or review | A new PR comment or submitted review contains `@agent`                              | `AGENT_BACKEND`, or `codex` when unset                                                               | On a same-repository PR, the host posts a validated reply after read-only analysis.                 |
| Automatic PR review       | A same-repository pull request is opened                                            | `AGENT_BACKEND`, or `codex` when unset                                                               | The host posts a `COMMENT` review with validated inline findings, if any.                           |
| Reusable prompt task      | A caller invokes the `workflow_call` workflow, for example from `workflow_dispatch` | Explicit `agent_backend`, then `vars.AGENT_BACKEND`, then `repository_default_backend`, then `codex` | Results appear in the step summary and workflow outputs. Managed backends use a read-only snapshot. |
| Local worktree            | A developer starts a task locally                                                   | Developer-selected                                                                                   | The developer edits, tests, commits, and pushes a branch for a PR.                                  |

The checked-in entry points are [the Issue and PR workflow](../workflows/claude.md), [automatic PR review](../workflows/claude-review.md), and [the reusable agent workflow](../workflows/agent-run.md). The copyable caller is [`examples/agent-run.yml`](../../examples/agent-run.yml). Keep each `uses:` reference pinned to a reviewed full commit when calling across repositories.

Issue assignments also reach the Claude precheck when the title or body contains `@agent`. The Action checks `assignee_trigger` on assignment events, and this workflow leaves that input unset.

For a small, well-scoped fix, post a comment such as `@agent Fix the parser regression in #42 and run the parser tests.` Review the linked task branch and open the PR yourself after a successful managed run.

For the variable, input, and CLI-argument mapping, see [Repository variables](configuration.md#repository-variables), [Reusable workflow inputs](../workflows/agent-run.md#workflow-call-contract), and [Managed model routing](../base-action/backend/README.md#backends). The implementation and qualification boundaries are in [Multi-backend architecture](../architecture.md).

## Local development

Use one Git worktree and branch per change. Work in the worktree on your machine, run the repository checks, and push the branch only when it is ready for a pull request. This is the local development workflow for the Action; it is not a self-hosted execution path for GitHub jobs.

```bash
git worktree add ../claude-code-action-my-change -b work/my-change
cd ../claude-code-action-my-change
bun test
bun run typecheck
bun run format:check
# After committing the change:
git push -u origin work/my-change
```

## Direct Action usage

See the [Claude compatibility reference](README.md#claude-compatibility-reference) for direct Action settings, permission mode, and links to examples on `main`.
