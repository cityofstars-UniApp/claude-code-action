# Non-write Users Check (`non-write-users-check.yml`)

[Workflow YAML](../../.github/workflows/non-write-users-check.yml)

## Purpose

Warn maintainers when a pull request adds `allowed_non_write_users` to `.github` YAML. This fork rejects the setting at runtime.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event          | Activity types | Filters               |
| -------------- | -------------- | --------------------- |
| `pull_request` | —              | `paths`: `.github/**` |

<!-- END GENERATED: workflow-triggers -->

The path filter limits the advisory check to changes below `.github/`.

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`<br>`pull-requests`: `write`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                       | Runner          | Needs | Declared permissions | Condition / reusable call |
| ------------------------- | --------------- | ----- | -------------------- | ------------------------- |
| `allowed-non-write-check` | `ubuntu-latest` | —     | Not declared         | —                         |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

The job calls `gh` directly and has no checkout step.

## Permissions and authentication

The generated declarations are complete. The job exposes the default job token as `GH_TOKEN` and uses no repository secret.

## Process and result

The job inspects the PR diff. It exits successfully unless an added `.github` YAML line contains `allowed_non_write_users`. It then posts at most one security-warning comment, identified by a hidden marker. An existing marker suppresses duplicates.

This is advisory: the job does not fail or block the pull request, and it does not replace the runtime rejection.
