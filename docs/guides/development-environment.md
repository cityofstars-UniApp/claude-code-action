# Development environment

This page is the local setup reference for contributing to this repository. It covers deterministic development and checks. Live model, GitHub-hosted, and managed-runner acceptance are separate.

## Required tools

| Tool              | Requirement        | Notes                                                                              |
| ----------------- | ------------------ | ---------------------------------------------------------------------------------- |
| Git               | Any recent version | Needed for worktrees, pin checks, and local Git-object hardening checks            |
| Bun               | `1.4.4` in CI      | Use a compatible Bun release locally; CI is authoritative                          |
| Python            | Python 3           | Runs `.github/scripts/check_workflow_hardening.py`                                 |
| GitHub CLI (`gh`) | Recent version     | Optional for local code changes; needed for Issue, PR, workflow, and remote checks |

Docker, `act`, a GitHub runner, provider API keys, and a live model account are not required for deterministic local tests.

## Branches and worktrees

- Develop on `codex`; `main` is the upstream-aligned reference.
- Use one local worktree per change.
- Create the worktree from `codex` and keep the main checkout clean.
- Any path outside the main checkout is acceptable; a sibling directory is only one example.
- Codex-managed sessions may use their own worktree root instead of placing the worktree next to the repository.
- Push the worktree branch for a PR against `codex`.

```bash
git switch codex
WORKTREE_PATH="/absolute/path/to/claude-code-action-my-change"
git worktree add -b work/my-change "$WORKTREE_PATH" codex
cd "$WORKTREE_PATH"
```

## Install dependencies

From the repository root:

```bash
bun install --frozen-lockfile
```

`base-action/` has its own package manifest and lockfile for standalone package development. Root CI installs dependencies at the repository root and runs the shared tests; follow [base-action/CONTRIBUTING.md](../../base-action/CONTRIBUTING.md) when changing that package's own distribution.

## Local checks

Run these before committing:

```bash
bun test
bun run typecheck
bun run format:check
bun run docs:check
python .github/scripts/check_workflow_hardening.py
```

For focused work, run the relevant Bun test files first, then the full suite before committing. For workflow changes, always rerun the hardening check.

## Local Fake backend E2E

The repository includes a local-only `fake` backend for exercising the production workflow compiler, runtime, Bubblewrap isolation, Result MCP, transforms, publishers, diagnostics, and cleanup without provider credentials or network calls.

See [Local Fake backend WSL E2E](local-fake-e2e-wsl.md) for the WSL filesystem setup, current scenario layout, artifacts, and troubleshooting.

On Linux or WSL with Bubblewrap:

```bash
bun install --frozen-lockfile
bun run e2e:local --flow comment --case success --keep
bun run e2e:local --flow pr-review --case one-finding --keep
bun run e2e:local --flow pr-review --case no-findings --keep
bun run e2e:local --flow pr-review --case invalid-result --keep
bun run e2e:local --flow pr-review --case resume --keep
bun run e2e:local --flow pr-review --case stale-head --keep
bun run e2e:local --flow pr-review --case one-finding --max-parallel-nodes 2 --keep
bun run e2e:local --flow pr-review --case one-finding --max-parallel-nodes 3 --keep
```

Use a Linux filesystem checkout for meaningful results; running from `/mnt/c` is not representative of the hosted runner. The Fake scenarios use real production flow YAML, prompts, snapshot mount rules, Result MCP validation, host transforms, and publishers. Only the model backend and Octokit network boundary are replaced.

Each run writes `.artifacts/local-e2e/` with `report.json`, prompt provenance, Fake GitHub calls, aggregated backend events, Result MCP control-plane records, and copied workflow diagnostics. `--keep` also retains the full isolated `RUNNER_TEMP` tree so process, mount, home, and IPC behavior can be inspected. CI runs the same scenarios in the `fake-e2e` job and uploads that directory for seven days.

Fake runs are deterministic local tests, not hosted acceptance and not evidence of real CLI installation, provider authentication, model behavior, routing, or GitHub API behavior.

## Documentation generation

Markdown pages contain generated blocks backed by checked-in YAML, Action metadata, TypeScript builders, and gateway configuration. Do not hand-edit those blocks.

```bash
bun run docs:generate
bun run docs:check
```

Review the generated diff. `docs:check` is also enforced in CI.

## Platform boundaries

- Local Windows, Linux, and macOS development can run the deterministic Bun tests.
- Linux CI is authoritative for managed process, filesystem, Bubblewrap, gateway, Fake E2E, and hosted-runner behavior.
- The managed CLI requires Linux x64 and Bubblewrap. Do not treat a Windows fixture pass as hosted managed-execution evidence.
- Agent jobs run on `ubuntu-24.04-firewall`; ordinary CI runs on GitHub-hosted Ubuntu runners.

## Credentials and live acceptance

Local deterministic checks require no model credentials. Repository Agent runs require the backend role variables and secrets in [Configuration](configuration.md#what-to-configure); those values belong in GitHub repository settings, never in the worktree.

Live provider calls, native delegation, PR publication, and GitHub-hosted checks must be reported separately. See [Verification status](../README.md#verification-status) and [AGENTS.md](../../AGENTS.md#verification).
