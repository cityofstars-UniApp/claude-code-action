# CI All (`ci-all.yml`)

[Workflow YAML](../../.github/workflows/ci-all.yml) · [Core CI details](ci.md) · [Hardening check](workflow-hardening.md)

## Purpose

Run the repository's complete deterministic PR validation through one workflow, including core tests, managed Agent tests, workflow hardening, and the advisory non-write-users check. Automatic PR review is eligible only after this workflow succeeds for the PR's opening head.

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

| Job                                                                                                            | Runner                       | Needs | Declared permissions                           | Condition / reusable call                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------- | ----- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mark-pr-opened`<br>PR opened ${{ github.event.pull_request.id }} at ${{ github.event.pull_request.head.sha }} | `ubuntu-latest`              | —     | None (explicit)                                | if: `github.event_name == 'pull_request' && github.event.action == 'opened' && github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.pull_request.head.repo.id == github.event.repository.id` |
| `ci`                                                                                                           | Delegated to called workflow | —     | Not declared                                   | Reusable: `./.github/workflows/ci.yml`                                                                                                                                                                                            |
| `managed-agent-tests`                                                                                          | Delegated to called workflow | —     | Not declared                                   | Reusable: `./.github/workflows/managed-agent-tests.yml`                                                                                                                                                                           |
| `workflow-hardening`                                                                                           | Delegated to called workflow | —     | `contents`: `read`                             | Reusable: `./.github/workflows/workflow-hardening.yml`                                                                                                                                                                            |
| `non-write-users-check`                                                                                        | Delegated to called workflow | —     | `contents`: `read`<br>`pull-requests`: `write` | Reusable: `./.github/workflows/non-write-users-check.yml`                                                                                                                                                                         |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

The four validation jobs delegate to checked-in reusable workflows, which choose their own runners and steps. The `mark-pr-opened` job runs directly on `ubuntu-latest` with one inline no-op step.

## Permissions and authentication

The generated declarations are the complete workflow permissions. The caller declares no secrets; called workflows own their authentication.

## Process and result

The four called workflows run in parallel on opens, synchronizations, and reopens. On an owner-opened same-repository PR, `mark-pr-opened` also runs with empty token permissions and a single no-op step. GitHub records its completed job name with the PR ID and opening head SHA. `pr-review-multi.yml` checks all attempts of the triggering run for that record and revalidates the live PR head. A retry of only failed jobs can reuse the marker from an earlier attempt. The marker job has no checkout, secrets, or artifact upload.
