# Create Release (`release.yml`)

[Workflow YAML](../../.github/workflows/release.yml) | [CI All](ci-all.md) | [Release-note configuration](../../.github/release.yml)

## Purpose

Create a patch release and move its major-version tag after a successful version-bump CI run on `main`, or when a maintainer starts a release manually.

## Trigger and filters

- `workflow_dispatch` accepts a boolean `dry_run`, defaulting to `false`.
- `workflow_run` fires when `CI All` completes on `main`.
- The automatic path requires a successful `push` run whose head commit message starts with `chore: bump Claude Code to`.

## Runner and jobs

Both jobs use `ubuntu-latest` and the `production` environment. `create-release` calculates the next patch version from the highest `vX.Y.Z` tag, then creates the tag and release. `update-major-tag` depends on it and force-updates the corresponding major tag.

## Permissions and authentication

Each job grants `contents: write`. Checkout is SHA-pinned and receives `RELEASE_TAG_DEPLOY_KEY` as its SSH key so tag pushes can bypass the protected-tag ruleset. The GitHub release uses the workflow token as `GH_TOKEN`.

## Process and result

A dry run only prints the proposed version and commit. A real run creates an annotated version tag, generates release notes, creates the GitHub release with `--latest=false`, and then moves the major tag. The workflow succeeds only if the required jobs succeed; the inactive `release-base-action` block is not part of the result.

## Governance

- **Source of truth:** the linked YAML; this page is a short reference only.
- **Security boundary:** keep the deploy key in the restricted `production` environment and keep the checkout SHA-pinned.
- **Change review:** changes to `release.yml`, protected-tag rules, or the `CI All` name must be reviewed together.
