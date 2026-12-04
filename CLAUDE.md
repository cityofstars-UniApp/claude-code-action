# Claude Code repository notes

Read [AGENTS.md](AGENTS.md) for shared instructions, [CONTRIBUTING.md](CONTRIBUTING.md) for local checks, and [the architecture overview](docs/architecture.md) before changing an execution path. For work inside the standalone package, also read [base-action/CLAUDE.md](base-action/CLAUDE.md).

## Claude-specific work

- The repository's workflow trigger is `@agent` and its normal backend default is Codex. Claude is a selectable backend and remains the direct Action compatibility default. See the [usage matrix](docs/guides/usage.md#repository-workflows) for legacy events and overrides.
- Keep direct Claude compatibility separate from managed Claude. The compatibility path uses the existing SDK, settings, and provider credentials. Managed Claude uses the loopback Messages gateway; upstream keys stay with the host. See the [Claude backend reference](docs/base-action/backend/claude.md).
- `--permission-mode auto` is a Claude CLI requirement for the bundled workflow steps, not a Codex flag and not a sandbox. Keep the existing tool restrictions and the managed path's failure on a detected mode fallback.
- The root Action uses the job's built-in GitHub token. Claude API workload identity, where used by the compatibility path, is for model access only.
