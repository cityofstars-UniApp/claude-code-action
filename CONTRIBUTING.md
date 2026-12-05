# Contributing to this fork

Use `codex` as the development base. The `main` branch is kept as an upstream-aligned reference, not as the base for fork-specific work.

## Work locally

Create a separate worktree for each change. See [Development environment](docs/guides/development-environment.md) for tool versions and platform boundaries. Install the root dependencies with Bun before running the checks; the checks themselves do not require Docker, `act`, a model key, or a GitHub runner.

```bash
git worktree add -b work/my-change ../claude-code-action-my-change codex
cd ../claude-code-action-my-change
bun install --frozen-lockfile
bun test
bun run typecheck
bun run format:check
bun run docs:check
python .github/scripts/check_workflow_hardening.py
```

If a documentation source changes, run `bun run docs:generate` and review the generated diff. For workflow changes, also run the [workflow hardening check](docs/workflows/workflow-hardening.md). If a change touches the shared runtime, follow the [shared library checks](base-action/CONTRIBUTING.md#local-checks) as well.

Review the diff, commit the intended files, and push the worktree branch when it is ready for a PR against `codex`. Do not include local discussion drafts, credentials, or temporary test output.

## Verification scope

Local tests use fixtures for GitHub, gateways, and model processes. Reserve live authentication, model delegation, and GitHub-hosted runs for separately arranged acceptance. Report what actually ran; a skipped job or passing fixture is not hosted acceptance. See the [current verification status](docs/README.md#verification-status).

Follow the [repository security boundaries](docs/security.md) when changing a workflow or Action. Use the [security policy](SECURITY.md) for potential vulnerabilities.
