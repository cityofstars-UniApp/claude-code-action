# Non-write Users Check (`non-write-users-check.yml`)

[Workflow YAML](../../.github/workflows/non-write-users-check.yml)

## Purpose

Warn maintainers when a pull request adds `allowed_non_write_users` to `.github` YAML, because that setting can let users without write access trigger an agent workflow.

## Trigger and filters

Runs on pull requests that change at least one path under `.github/`.

## Runner and jobs

One `ubuntu-latest` job, `allowed-non-write-check`, uses `gh` directly. It has no checkout step.

## Permissions and authentication

The job can read repository contents and write pull-request comments. It exposes the default token as `GH_TOKEN`; no additional secret is used.

## Process and result

The job inspects the PR diff. It exits successfully unless an added `.github` YAML line contains `allowed_non_write_users`. It then posts at most one security-warning comment, identified by a hidden marker. An existing marker suppresses duplicates.

This is advisory: the job does not fail or block the pull request, and it does not assess whether the existing use is safe.

## Governance

- **Source of truth:** the linked YAML.
- **Boundary:** keep `pull-requests: write` limited to publishing the warning.
- **Change review:** do not represent this job as a merge gate or as a substitute for reviewing the workflow's tools, permissions, and token boundaries.
