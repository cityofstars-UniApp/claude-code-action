# Workflows

Each page links to the checked-in YAML and describes when it runs, what it calls, and what it reports. The tables below are generated from `.github/workflows/*.yml`; the surrounding interpretation is maintained by hand.

<!-- BEGIN GENERATED: workflow-index -->

## Agent entry points

| Workflow                                                  | YAML                                                                                                       | Events                                                                                | Coverage                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| [claude](claude.md)                                       | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)                                       | `issue_comment`, `pull_request_review_comment`, `pull_request_review`                 | `@agent` on Issues and PRs                                |
| [claude-review](claude-review.md)                         | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml)                         | `workflow_dispatch`                                                                   | Disabled legacy single-stage review workflow              |
| [pr-review-multi](pr-review-multi.md)                     | [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)                     | `pull_request`, `issue_comment`, `pull_request_review_comment`, `pull_request_review` | Active automatic and review-pr multi-reviewer PR workflow |
| [agent-run](agent-run.md)                                 | [`.github/workflows/agent-run.yml`](../../.github/workflows/agent-run.yml)                                 | `workflow_call`                                                                       | Reusable prompt task for a calling repository             |
| [agent-smoke-test](agent-smoke-test.md)                   | [`.github/workflows/agent-smoke-test.yml`](../../.github/workflows/agent-smoke-test.yml)                   | `workflow_dispatch`                                                                   | Manual hosted backend connectivity smoke test             |
| [agent-reusable-acceptance](agent-reusable-acceptance.md) | [`.github/workflows/agent-reusable-acceptance.yml`](../../.github/workflows/agent-reusable-acceptance.yml) | `workflow_dispatch`                                                                   | Manual read-only reusable Agent acceptance                |

## CI and validation

| Workflow                                          | YAML                                                                                               | Events                                               | Coverage                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------- |
| [ci-all](ci-all.md)                               | [`.github/workflows/ci-all.yml`](../../.github/workflows/ci-all.yml)                               | `push`, `pull_request`, `workflow_dispatch`          | Orchestrates the deterministic CI workflows             |
| [ci](ci.md)                                       | [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)                                       | `pull_request`, `workflow_call`                      | Bun tests, formatting, and TypeScript                   |
| [non-write-users-check](non-write-users-check.md) | [`.github/workflows/non-write-users-check.yml`](../../.github/workflows/non-write-users-check.yml) | `pull_request`                                       | Warns on changes to `allowed_non_write_users`           |
| [managed-agent-tests](managed-agent-tests.md)     | [`.github/workflows/managed-agent-tests.yml`](../../.github/workflows/managed-agent-tests.yml)     | `pull_request`, `workflow_call`, `workflow_dispatch` | Deterministic managed Agent contracts and gateway tests |
| [workflow-hardening](workflow-hardening.md)       | [`.github/workflows/workflow-hardening.yml`](../../.github/workflows/workflow-hardening.yml)       | `pull_request`, `push`                               | Runner, egress, and Action input checks                 |

<!-- END GENERATED: workflow-index -->

[Documentation index](../README.md)
