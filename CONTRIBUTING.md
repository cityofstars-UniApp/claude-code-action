# Contributing to this fork

Use `codex` as the development base. The `main` branch is kept as an upstream-aligned reference, not as the base for fork-specific work.

## Work locally

Use `codex` as the base and create one local worktree per change. The path can be anywhere outside the main checkout, including a Codex-managed worktree root. Follow the [Development environment](docs/guides/development-environment.md) for tool versions, dependency installation, local checks, documentation generation, and platform boundaries.

Review the diff, commit only intended files, and push the worktree branch when it is ready for a PR against `codex`. Do not include local discussion drafts, credentials, or temporary test output.

## Verification scope

Local tests use fixtures for GitHub, gateways, and model processes. Reserve live authentication, model delegation, and GitHub-hosted runs for separately arranged acceptance. Report what actually ran; a skipped job or passing fixture is not hosted acceptance. See the [current verification status](docs/README.md#verification-status).

Follow the [repository security boundaries](docs/security.md) when changing a workflow or Action. Use the [security policy](SECURITY.md) for potential vulnerabilities.
