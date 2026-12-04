# CI (`ci.yml`)

[Workflow YAML](../../.github/workflows/ci.yml) | [Aggregate workflow](ci-all.md)

## Purpose

Run the repository's fast, model-free checks for tests, formatting, and TypeScript types.

## Trigger and filters

- Runs directly on pull requests.
- Runs when called by another workflow through `workflow_call`.
- The main-branch path comes through [CI All](ci-all.md), not a direct `push` trigger.

## Runner and jobs

Three parallel jobs use `ubuntu-latest`: `test` runs `bun test`, `prettier` runs `bun run format:check`, and `typecheck` runs `bun run typecheck`. Each job checks out the repository, installs Bun `1.4.4` with `oven-sh/setup-bun`, and runs `bun install`.

## Permissions and authentication

The workflow grants only `contents: read`. It uses the default GitHub token for checkout and declares no secrets or OIDC access.

## Process and result

Each job installs dependencies independently and runs its check. The workflow succeeds only if all three jobs pass; a failed command fails its job and therefore the workflow. There is no summary or artifact.

## Governance

- **Source of truth:** the linked YAML.
- **Boundary:** these jobs do not invoke an agent, so they stay on `ubuntu-latest`.
- **Change review:** a future agent invocation must add the egress-firewall runner, allow list coverage, auto permission mode, and hardening-check coverage rather than reusing this runner unchanged.
