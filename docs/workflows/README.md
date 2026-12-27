# Workflows

Each page links to the checked-in YAML and describes the GitHub workflow wrapper: when it runs, which Action it calls, which permissions it grants, and what it uploads. The tables below are generated from `.github/workflows/*.yml`; the surrounding interpretation is maintained by hand. Wrapper documentation is distinct from the internal flow design in [the current flow map](../design/flows/README.md).

See [Agent prompt assembly](prompt-assembly/README.md) for per-node instructions, context boundaries, Result MCP item shapes and recovery resources.

See the [shared workflow contract](shared-agent-flows.md) for inputs, credentials, and caller permissions.

<!-- BEGIN GENERATED: workflow-index -->

## Agent entry points

| Workflow                                                  | YAML                                                                                                       | Events                                           | Coverage                                                       |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------- |
| [comment](comment.md)                                     | [`.github/workflows/comment.yml`](../../.github/workflows/comment.yml)                                     | `workflow_call`, `issue_comment`                 | `@agent` on Issues and PRs                                     |
| [implement](implement.md)                                 | [`.github/workflows/implement.yml`](../../.github/workflows/implement.yml)                                 | `workflow_call`, `issue_comment`                 | Owner-authorized Issue implementation and branch publication   |
| [implement-pr](implement-pr.md)                           | [`.github/workflows/implement-pr.yml`](../../.github/workflows/implement-pr.yml)                           | `workflow_call`, `issue_comment`                 | Owner-authorized Issue implementation and draft PR publication |
| [pr-review](pr-review.md)                                 | [`.github/workflows/pr-review.yml`](../../.github/workflows/pr-review.yml)                                 | `workflow_call`, `workflow_run`, `issue_comment` | One automatic review on opening plus explicit review commands  |
| [agent-smoke-test](agent-smoke-test.md)                   | [`.github/workflows/agent-smoke-test.yml`](../../.github/workflows/agent-smoke-test.yml)                   | `workflow_dispatch`                              | Manual hosted backend connectivity smoke test                  |
| [agent-reusable-acceptance](agent-reusable-acceptance.md) | [`.github/workflows/agent-reusable-acceptance.yml`](../../.github/workflows/agent-reusable-acceptance.yml) | `workflow_call`                                  | Event-routed reusable PR review acceptance                     |

## CI and validation

| Workflow                                          | YAML                                                                                               | Events                               | Coverage                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------- |
| [ci-all](ci-all.md)                               | [`.github/workflows/ci-all.yml`](../../.github/workflows/ci-all.yml)                               | `pull_request`, `workflow_dispatch`  | Orchestrates the deterministic CI workflows             |
| [ci](ci.md)                                       | [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)                                       | `workflow_call`                      | Bun tests, formatting, and TypeScript                   |
| [non-write-users-check](non-write-users-check.md) | [`.github/workflows/non-write-users-check.yml`](../../.github/workflows/non-write-users-check.yml) | `workflow_call`                      | Warns on changes to `allowed_non_write_users`           |
| [managed-agent-tests](managed-agent-tests.md)     | [`.github/workflows/managed-agent-tests.yml`](../../.github/workflows/managed-agent-tests.yml)     | `workflow_call`, `workflow_dispatch` | Deterministic managed Agent contracts and gateway tests |
| [workflow-hardening](workflow-hardening.md)       | [`.github/workflows/workflow-hardening.yml`](../../.github/workflows/workflow-hardening.yml)       | `workflow_call`, `push`              | Runner, egress, and Action input checks                 |

<!-- END GENERATED: workflow-index -->

[Documentation index](../README.md)
