# Workflows

Each page links to the checked-in YAML and describes the GitHub workflow wrapper: when it runs, which Action it calls, which permissions it grants, and what it uploads. The tables below are generated from `.github/workflows/*.yml`; the surrounding interpretation is maintained by hand. Wrapper documentation is distinct from the internal flow design in [the current flow map](../design/flows/README.md).

<!-- BEGIN GENERATED: workflow-index -->

## Agent entry points

| Workflow                                                  | YAML                                                                                                       | Events                          | Coverage                                                       |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------- |
| [claude](claude.md)                                       | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)                                       | `issue_comment`                 | `@agent` on Issues and PRs                                     |
| [issue-implement](issue-implement.md)                     | [`.github/workflows/issue-implement.yml`](../../.github/workflows/issue-implement.yml)                     | `issue_comment`                 | Owner-authorized Issue implementation and branch publication   |
| [issue-implement-pr](issue-implement-pr.md)               | [`.github/workflows/issue-implement-pr.yml`](../../.github/workflows/issue-implement-pr.yml)               | `issue_comment`                 | Owner-authorized Issue implementation and draft PR publication |
| [claude-review](claude-review.md)                         | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml)                         | `workflow_dispatch`             | Disabled legacy single-stage review workflow                   |
| [pr-review-multi](pr-review-multi.md)                     | [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)                     | `workflow_run`, `issue_comment` | Active automatic and review-pr multi-reviewer PR workflow      |
| [agent-run](agent-run.md)                                 | [`.github/workflows/agent-run.yml`](../../.github/workflows/agent-run.yml)                                 | `workflow_call`                 | Reusable event-routed v2 Agent workflow                        |
| [agent-smoke-test](agent-smoke-test.md)                   | [`.github/workflows/agent-smoke-test.yml`](../../.github/workflows/agent-smoke-test.yml)                   | `workflow_dispatch`             | Manual hosted backend connectivity smoke test                  |
| [agent-reusable-acceptance](agent-reusable-acceptance.md) | [`.github/workflows/agent-reusable-acceptance.yml`](../../.github/workflows/agent-reusable-acceptance.yml) | `pull_request`                  | Event-routed reusable PR review acceptance                     |

## CI and validation

| Workflow                                          | YAML                                                                                               | Events                                      | Coverage                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------- |
| [ci-all](ci-all.md)                               | [`.github/workflows/ci-all.yml`](../../.github/workflows/ci-all.yml)                               | `push`, `pull_request`, `workflow_dispatch` | Orchestrates the deterministic CI workflows             |
| [ci](ci.md)                                       | [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)                                       | `workflow_call`                             | Bun tests, formatting, and TypeScript                   |
| [non-write-users-check](non-write-users-check.md) | [`.github/workflows/non-write-users-check.yml`](../../.github/workflows/non-write-users-check.yml) | `workflow_call`                             | Warns on changes to `allowed_non_write_users`           |
| [managed-agent-tests](managed-agent-tests.md)     | [`.github/workflows/managed-agent-tests.yml`](../../.github/workflows/managed-agent-tests.yml)     | `workflow_call`, `workflow_dispatch`        | Deterministic managed Agent contracts and gateway tests |
| [workflow-hardening](workflow-hardening.md)       | [`.github/workflows/workflow-hardening.yml`](../../.github/workflows/workflow-hardening.yml)       | `workflow_call`, `push`                     | Runner, egress, and Action input checks                 |

<!-- END GENERATED: workflow-index -->

[Documentation index](../README.md)
