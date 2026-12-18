# Claude Code repository notes

Read [AGENTS.md](AGENTS.md) for shared instructions, [CONTRIBUTING.md](CONTRIBUTING.md) for local checks, and [the architecture overview](docs/architecture.md) before changing an execution path. For work inside the shared runtime, also read [base-action/CLAUDE.md](base-action/CLAUDE.md).

## Execution

Use the managed runner for repository Agent entry points. Codex is the default backend and CodeBuddy is also selectable. Follow the [security boundaries](docs/security.md) when changing model credentials or workflows.
