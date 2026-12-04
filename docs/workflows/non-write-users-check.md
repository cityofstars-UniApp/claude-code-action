# Non-write Users Check (`non-write-users-check.yml`)

[Workflow YAML](../../.github/workflows/non-write-users-check.yml)

## Purpose

Warn maintainers when a pull request adds `allowed_non_write_users` to `.github` YAML. This fork rejects the setting at runtime.

## Trigger and filters

Runs on pull requests that change at least one path under `.github/`.

## Runner and jobs

One `ubuntu-latest` job, `allowed-non-write-check`, uses `gh` directly. It has no checkout step.

## Permissions and authentication

The job can read repository contents and write pull-request comments. It exposes the default token as `GH_TOKEN`; no additional secret is used.

## Process and result

The job inspects the PR diff. It exits successfully unless an added `.github` YAML line contains `allowed_non_write_users`. It then posts at most one security-warning comment, identified by a hidden marker. An existing marker suppresses duplicates.

This is advisory: the job does not fail or block the pull request, and it does not replace the runtime rejection.
