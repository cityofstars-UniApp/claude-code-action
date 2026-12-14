# CI All (`ci-all.yml`)

[Workflow YAML](../../.github/workflows/ci-all.yml) · [Core CI details](ci.md) · [Hardening check](workflow-hardening.md)

## Purpose

Run the repository's complete deterministic PR validation through one workflow, including core tests, managed Agent tests, workflow hardening, and the advisory non-write-users check. Automatic PR review is triggered only after this workflow succeeds for the tested head.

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

**Workflow-level permissions:** `contents`: `read`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                     | Runner                       | Needs | Declared permissions                           | Condition / reusable call                                 |
| ----------------------- | ---------------------------- | ----- | ---------------------------------------------- | --------------------------------------------------------- |
| `ci`                    | Delegated to called workflow | —     | Not declared                                   | Reusable: `./.github/workflows/ci.yml`                    |
| `managed-agent-tests`   | Delegated to called workflow | —     | Not declared                                   | Reusable: `./.github/workflows/managed-agent-tests.yml`   |
| `workflow-hardening`    | Delegated to called workflow | —     | `contents`: `read`                             | Reusable: `./.github/workflows/workflow-hardening.yml`    |
| `non-write-users-check` | Delegated to called workflow | —     | `contents`: `read`<br>`pull-requests`: `write` | Reusable: `./.github/workflows/non-write-users-check.yml` |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

The caller declares no runner or steps. Each job delegates to a checked-in reusable workflow, which chooses its own runner and steps.

## Permissions and authentication

The generated declarations are the complete workflow permissions. The caller declares no secrets; called workflows own their authentication.

## Process and result

The four called workflows run as parallel jobs. CI All succeeds only when all called jobs succeed. It publishes no artifacts or outputs. `pr-review-multi.yml` listens to successful CI All completion through `workflow_run` and independently revalidates the live PR head before review.
