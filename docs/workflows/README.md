# Workflows

Each page links to the checked-in YAML and describes when it runs, what it calls, and what it reports.

## Agent entry points

| Workflow                          | Entry point                                           |
| --------------------------------- | ----------------------------------------------------- |
| [claude](claude.md)               | `@agent` on Issues and PRs                            |
| [claude-review](claude-review.md) | Automatic review of a newly opened same-repository PR |
| [agent-run](agent-run.md)         | Reusable prompt task for a calling repository         |

## CI and validation

| Workflow                                              | Coverage                                           |
| ----------------------------------------------------- | -------------------------------------------------- |
| [ci-all](ci-all.md)                                   | Orchestrates CI and the five integration workflows |
| [ci](ci.md)                                           | Bun tests, formatting, and TypeScript              |
| [non-write-users-check](non-write-users-check.md)     | Warns on changes to `allowed_non_write_users`      |
| [test-base-action](test-base-action.md)               | Standalone Action prompt modes                     |
| [test-custom-executables](test-custom-executables.md) | Custom Bun and Claude executables                  |
| [test-mcp-servers](test-mcp-servers.md)               | MCP configuration and tool calls                   |
| [test-settings](test-settings.md)                     | Inline and file-backed Claude settings             |
| [test-structured-output](test-structured-output.md)   | Structured outputs and execution files             |
| [workflow-hardening](workflow-hardening.md)           | Runner, egress, and Action input checks            |

## Release and sync

| Workflow                                | Purpose                                     |
| --------------------------------------- | ------------------------------------------- |
| [release](release.md)                   | Creates a release and updates the major tag |
| [sync-base-action](sync-base-action.md) | Syncs the standalone Action to its mirror   |

[Documentation index](../README.md)
