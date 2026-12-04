# Repository instructions

This fork runs Claude, Codex, and CodeBuddy on GitHub-hosted runners. Develop on `codex`; `main` is the upstream-aligned reference. For repository work, use one local worktree per change. The repository workflows use `@agent`.

## Start here

- [Contribution and verification commands](CONTRIBUTING.md)
- [Architecture](docs/architecture.md), [workflow reference](docs/workflows/README.md), and [Action interfaces](docs/actions/README.md)
- [Configuration checklist](docs/guides/configuration.md#what-to-configure), [security boundaries](docs/security.md), and [hosted acceptance status](docs/README.md#verification-status)
- [Base Action development](base-action/CONTRIBUTING.md) and [package notes](base-action/CLAUDE.md)

## Implementation boundaries

- Repository workflows select Codex by default for ordinary Issue comments, PR mentions, automatic PR reviews, and reusable tasks. Legacy Issue events and default direct Action calls retain Claude compatibility. The direct Action's default trigger is `@claude`, not the repository workflow trigger.
- `src/entrypoints/run.ts` owns the root Action lifecycle. It imports the shared `base-action/` TypeScript directly. The standalone Base Action has a separate YAML entry point, dependency install, and public input/output contract.
- Root GitHub access uses the current job's built-in token. Model credentials and Claude API federation are separate. Do not send the GitHub token, other backends' keys, or the gateway upstream keys to a managed CLI.
- Managed Issue tasks can publish a branch after a successful run with changes. Managed PR mentions and automatic reviews analyze the captured diff in an isolated read-only environment; only the host validates and publishes the response. Reusable managed prompt tasks use a read-only snapshot. The standalone backend-neutral SDK path remains a closed candidate.
- Use Bun, keep TypeScript strict, narrow GitHub context with `isEntityContext()` before accessing entity-specific fields, and use the repository retry helper where appropriate for GitHub API calls. Keep Action outputs aligned with the composite step IDs that publish them.

## Workflow guardrails

- Keep agent jobs on `ubuntu-24.04-firewall` and `.github/egress-firewall.yaml` in `mode: enforce` with exact hosts only. Grant minimal job permissions and never log secrets.
- Keep Claude workflow steps in `--permission-mode auto` with their tool restrictions. Codex and CodeBuddy use their own managed sandbox profiles and must not receive Claude-only inputs or `ANTHROPIC_*`/`CLAUDE_*` environment variables. Keep separately auditable steps with literal backend selections.
- Pin external calls to reviewed commits. The hardening check reads pinned reusable workflows from local Git objects and follows local composite Actions at the referenced revision. Do not weaken the check, fetch missing objects during it, or bypass it with a wrapper. Check changes that the script cannot see by hand.
- `.github/workflows/agent-run.yml` and `examples/agent-run.yml` own their pins. Read the actual YAML rather than copying SHAs into instructions, and do not claim hosted acceptance based on local fixtures.
