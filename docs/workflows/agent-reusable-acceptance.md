# Reusable agent acceptance

[Workflow YAML](../../.github/workflows/agent-reusable-acceptance.yml)

## Trigger and permissions

<!-- BEGIN GENERATED: workflow-triggers -->

| Event               | Activity types | Filters         |
| ------------------- | -------------- | --------------- |
| `workflow_dispatch` | —              | Manual dispatch |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job             | Runner                       | Needs | Declared permissions                          | Condition / reusable call                                                                                                        |
| --------------- | ---------------------------- | ----- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `reusable-task` | Delegated to called workflow | —     | `contents`: `read`<br>`pull-requests`: `read` | Reusable: `./.github/workflows/agent-run.yml`<br>if: `github.actor_id == '147187107' && github.triggering_actor == github.actor` |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

This manual workflow invokes the fork's local reusable Agent workflow for a read-only hosted task. It keeps the caller and reusable workflow at the same commit while the called workflow pins its managed Action to the reviewed runtime revision.

## Inputs and execution

- `agent_backend`: `codex` or `codebuddy`.
- `prompt`: the read-only task text.
- The workflow passes only the selected backend-independent repository configuration; the called reusable workflow chooses and validates the literal backend contract.
- Run it by selecting the PR's head branch in this repository after this workflow exists on the default branch; GitHub's manual dispatch accepts a branch or tag, not a synthetic pull-request ref.
