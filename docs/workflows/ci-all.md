# CI All (`ci-all.yml`)

[Workflow YAML](../../.github/workflows/ci-all.yml) · [Core CI details](ci.md) · [Hardening check](workflow-hardening.md)

## Purpose

Run the repository's core checks and all five Action integration suites through one workflow.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event               | Activity types | Filters              |
| ------------------- | -------------- | -------------------- |
| `push`              | —              | `branches`: `main`   |
| `pull_request`      | —              | All/default activity |
| `workflow_dispatch` | —              | Manual dispatch      |

<!-- END GENERATED: workflow-triggers -->

The push filter is branch-only. Pull requests have no path filter, so every review runs the complete aggregation.

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`<br>`id-token`: `write`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                       | Runner                       | Needs | Declared permissions | Condition / reusable call                                   |
| ------------------------- | ---------------------------- | ----- | -------------------- | ----------------------------------------------------------- |
| `ci`                      | Delegated to called workflow | —     | Not declared         | Reusable: `./.github/workflows/ci.yml`                      |
| `test-base-action`        | Delegated to called workflow | —     | Not declared         | Reusable: `./.github/workflows/test-base-action.yml`        |
| `test-custom-executables` | Delegated to called workflow | —     | Not declared         | Reusable: `./.github/workflows/test-custom-executables.yml` |
| `test-mcp-servers`        | Delegated to called workflow | —     | Not declared         | Reusable: `./.github/workflows/test-mcp-servers.yml`        |
| `test-settings`           | Delegated to called workflow | —     | Not declared         | Reusable: `./.github/workflows/test-settings.yml`           |
| `test-structured-output`  | Delegated to called workflow | —     | Not declared         | Reusable: `./.github/workflows/test-structured-output.yml`  |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

The caller declares no runner or steps. Each job delegates to a checked-in reusable workflow, which chooses its own runner and steps.

## Permissions and authentication

The generated declarations are the complete workflow permissions. `id-token: write` is forwarded to the integration workflows for workload identity federation. The caller declares no secrets; called workflows own their authentication.

## Process and result

The six called workflows run as parallel jobs. CI All succeeds only when all called workflows succeed. It publishes no artifacts or outputs.
