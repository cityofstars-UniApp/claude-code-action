# Sync Base Action (`sync-base-action.yml`)

[Workflow YAML](../../.github/workflows/sync-base-action.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Mirror the local `base-action/` directory to the standalone `anthropics/claude-code-base-action` repository.

## Trigger and filters

- Runs on a push to `main` that changes `base-action/**`.
- Also supports manual `workflow_dispatch`.

## Runner and jobs

One `ubuntu-latest` job, `sync-base-action`, runs in the `production` environment with a 10-minute timeout. It performs a shallow, SHA-pinned checkout of the source repository.

## Permissions and authentication

The workflow grants `contents: write`. The source checkout uses the default token; the target repository is cloned with `CLAUDE_CODE_BASE_ACTION_REPO_DEPLOY_KEY` through a dedicated SSH alias.

## Process and result

The job clones the target, removes its existing contents except `.git`, copies `base-action/`, and prepends the mirror disclaimer to the target README. With no diff it exits successfully without a push. Otherwise it commits with the source SHA and message, pushes `main`, and writes a sync summary. Clone, copy, or push failures fail the job.

## Governance

- **Source of truth:** the local `base-action/` directory, not this page.
- **Security boundary:** keep the cross-repository deploy key environment-scoped and the source checkout SHA-pinned.
- **Change review:** the sync intentionally replaces target contents, so review destructive changes to `base-action/` before merging them to `main`.
