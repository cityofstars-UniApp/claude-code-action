# Claude Code repository notes

Read [AGENTS.md](AGENTS.md) for shared instructions, [CONTRIBUTING.md](CONTRIBUTING.md) for local checks, and [the architecture overview](docs/architecture.md) before changing an execution path. For work inside the shared runtime, also read [base-action/CLAUDE.md](base-action/CLAUDE.md).

## Claude-specific work

- The repository trigger is `@agent`, the default backend is Codex, and every Agent entry point uses the managed runner. The root Action is managed-only; there is no direct-provider Claude compatibility path.
- Managed Claude uses strict role model references and the loopback Messages gateway. Upstream role keys stay in the host; the CLI receives only the selected direct token or a per-run gateway token.
- `--permission-mode auto` is enforced by the managed Claude CLI invocation. Do not restore `claude_args`, custom settings, or MCP configuration to the public Action contract without an approved design.
- Report exactly what ran. Local fixtures and skipped jobs are not hosted acceptance. See [AGENTS.md](AGENTS.md#verification).
