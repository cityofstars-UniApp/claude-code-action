# Workflows

Each page links to the checked-in YAML and describes when it runs, what it calls, and what it reports. The tables below are generated from `.github/workflows/*.yml`; the surrounding interpretation is maintained by hand.

<!-- BEGIN GENERATED: workflow-index -->

## Agent entry points

| Workflow                                | YAML                                                                                     | Events                                                                          | Coverage                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------- |
| [claude](claude.md)                     | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)                     | `issue_comment`, `pull_request_review_comment`, `issues`, `pull_request_review` | `@agent` on Issues and PRs                            |
| [claude-review](claude-review.md)       | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml)       | `pull_request`                                                                  | Automatic review of a newly opened same-repository PR |
| [agent-run](agent-run.md)               | [`.github/workflows/agent-run.yml`](../../.github/workflows/agent-run.yml)               | `workflow_call`                                                                 | Reusable prompt task for a calling repository         |
| [agent-smoke-test](agent-smoke-test.md) | [`.github/workflows/agent-smoke-test.yml`](../../.github/workflows/agent-smoke-test.yml) | `workflow_dispatch`                                                             | Manual hosted backend connectivity smoke test         |

## CI and validation

| Workflow                                            | YAML                                                                                                 | Events                                               | Coverage                                           |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------- |
| [ci-all](ci-all.md)                                 | [`.github/workflows/ci-all.yml`](../../.github/workflows/ci-all.yml)                                 | `push`, `pull_request`, `workflow_dispatch`          | Orchestrates CI and the four integration workflows |
| [ci](ci.md)                                         | [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)                                         | `pull_request`, `workflow_call`                      | Bun tests, formatting, and TypeScript              |
| [non-write-users-check](non-write-users-check.md)   | [`.github/workflows/non-write-users-check.yml`](../../.github/workflows/non-write-users-check.yml)   | `pull_request`                                       | Warns on changes to `allowed_non_write_users`      |
| [test-base-action](test-base-action.md)             | [`.github/workflows/test-base-action.yml`](../../.github/workflows/test-base-action.yml)             | `pull_request`, `workflow_dispatch`, `workflow_call` | Standalone Action prompt modes                     |
| [test-mcp-servers](test-mcp-servers.md)             | [`.github/workflows/test-mcp-servers.yml`](../../.github/workflows/test-mcp-servers.yml)             | `pull_request`, `workflow_dispatch`, `workflow_call` | MCP configuration and tool calls                   |
| [test-settings](test-settings.md)                   | [`.github/workflows/test-settings.yml`](../../.github/workflows/test-settings.yml)                   | `pull_request`, `workflow_dispatch`, `workflow_call` | Inline and file-backed Claude settings             |
| [test-structured-output](test-structured-output.md) | [`.github/workflows/test-structured-output.yml`](../../.github/workflows/test-structured-output.yml) | `pull_request`, `workflow_dispatch`, `workflow_call` | Structured outputs and execution files             |
| [workflow-hardening](workflow-hardening.md)         | [`.github/workflows/workflow-hardening.yml`](../../.github/workflows/workflow-hardening.yml)         | `pull_request`, `push`                               | Runner, egress, and Action input checks            |

<!-- END GENERATED: workflow-index -->

[Documentation index](../README.md)
