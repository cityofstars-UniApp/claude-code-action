# Repository instructions

This fork runs managed Claude, Codex, and CodeBuddy on GitHub-hosted runners. Develop on `codex`; `main` is the upstream-aligned reference. For repository work, use one local worktree per change. Repository workflows use `@agent`.

## Start here

- [Contribution and verification commands](CONTRIBUTING.md), [development environment](docs/guides/development-environment.md), and [local Fake backend E2E](docs/guides/local-fake-e2e-wsl.md)
- [Documentation index](docs/README.md), [architecture](docs/architecture.md), [current workflow design](docs/design/README.md), [workflow reference](docs/workflows/README.md), and [Action interfaces](docs/actions/README.md)
- [Backend index](docs/base-action/backend/README.md), [configuration checklist](docs/guides/configuration.md#what-to-configure), [security boundaries](docs/security.md), and [hosted acceptance status](docs/README.md#verification-status)
- [Shared execution library notes](base-action/CLAUDE.md)

## Current production path

`GitHub workflow -> root Action -> managed runner -> role-model routing/gateway -> normalized result -> host publication`

All Agent entry points use the managed runner. `agent_backend` defaults to `codex`, and the trigger is `@agent`. There is no direct-provider Action fallback. `base-action/` is an internal shared TypeScript library, not a standalone GitHub Action. CodeBuddy is native and single-model; Claude and Codex use strict provider/model role pairs and loopback gateways when routing requires one.

## Project map

| Area                                                   | First files to read                                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Issue, PR, review, and reusable entry points           | `.github/workflows/claude.yml`, `ci-all.yml`, `pr-review-multi.yml`, `agent-run.yml`                                     |
| Flow configuration and Agent resources                 | `config/README.md`, `config/flows/`, `config/prompts/`, `config/skills/`                                                 |
| Current workflow design and contracts                  | `docs/design/README.md`, `docs/design/overview.md`, `docs/design/schemas/node-meta.schema.json`                          |
| Root Action contract and lifecycle                     | `action.yml`, `src/entrypoints/run.ts`                                                                                   |
| Managed installation, isolation, timeout, cancellation | `src/managed-agent.ts`, `base-action/src/run-agent.ts`, `base-action/src/runtime/`                                       |
| Model catalog, role routing, gateways                  | `src/providers/model-routing.ts`, `src/providers/model-catalog.json`, `src/codex/`, `src/claude/`                        |
| Diagnostics                                            | `src/diagnostics/`, [diagnostics reference](docs/base-action/diagnostics.md)                                             |
| PR review, comments, tracking, legacy task changes     | `src/github/pr-agent-review.ts`, `src/entrypoints/update-comment-link.ts`, `src/github/operations/agent-task-changes.ts` |
| Deterministic tests and CI                             | `test/`, `base-action/test/`, `.github/workflows/managed-agent-tests.yml`, `.github/workflows/ci.yml`                    |
| Operator configuration                                 | `docs/guides/configuration.md`, `docs/setup.md`, `docs/security.md`                                                      |
| Documentation generation                               | `scripts/generate-docs.ts`, `docs/workflows/`, `docs/guides/configuration.md#github-variables`                           |
| Historical design only                                 | `docs/history/`                                                                                                          |

`docs/history/` records earlier designs and is not a description of current behavior.

## Implementation boundaries

- Root GitHub access uses the current job's built-in token. Model credentials are separate; never send the GitHub token, another backend's keys, or gateway upstream keys to the managed CLI.
- Ordinary Issue comments and PR mentions run the read-only `comment` flow: head-only list/read/search, one validated Result MCP reply, and host publication. They do not create, commit, or push a task branch. Automatic PR review is gated by successful same-head `CI All` through `workflow_run` and uses the read-only `pr-review` flow; explicit `@agent review-pr` remains an immediate manual path. Reusable managed tasks use a read-only snapshot. The source for legacy task-change publication remains internal compatibility code and is not selected by a current `flow_id` run.
- Managed input and publication contracts are owned by `action.yml` and `src/entrypoints/run.ts`; keep outputs aligned with composite step IDs. The shared runner owns backend initialization, artifacts, cancellation, timeout, and cleanup.
- Use Bun, keep TypeScript strict, narrow GitHub context with `isEntityContext()` before accessing entity-specific fields, and use the repository retry helper where appropriate for GitHub API calls.
- Do not add direct-provider compatibility inputs, custom managed MCP/settings/schema surfaces, or standalone Base Action metadata without an approved design. Future managed structured output, settings, and MCP support is tracked separately in Issue #10.

## Workflow guardrails

- Keep agent jobs on `ubuntu-24.04-firewall` and `.github/egress-firewall.yaml` in `mode: enforce` with exact hosts only. Grant minimal job permissions and never log secrets.
- Managed steps use literal backend selections. Do not pass another backend's models or credentials to a step. Claude auto permission mode is enforced inside the managed runner, not through `claude_args`.
- Pin external calls to reviewed commits. The hardening check reads pinned reusable workflows from local Git objects and follows local composite Actions at the referenced revision. Do not weaken the check, fetch missing objects during it, or bypass it with a wrapper. Check changes that the script cannot see by hand.
- CI All is the only direct pull-request CI orchestrator; child CI workflows use `workflow_call`. `.github/workflows/agent-run.yml` and `examples/agent-run.yml` own their pins. Read the actual YAML rather than copying SHAs into instructions, and do not claim hosted acceptance based on local fixtures.

## Verification

- Use the [development environment](docs/guides/development-environment.md#local-checks) as the single source for tool versions and local check commands.
- Run the relevant focused tests first, then the complete repository checks before committing.
- Report exactly what ran. Local fixtures and skipped jobs are not hosted acceptance. Existing hosted records predate the v2 cutover; the final acceptance slice must record new `comment` and `pr-review` run URLs, publication receipts, diagnostics evidence, and backend coverage. Future managed structured output, settings, and MCP support remains tracked separately in Issue #10.
