# Reusable agent acceptance

[Workflow YAML](../../.github/workflows/agent-reusable-acceptance.yml)

## Trigger and permissions

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters                    |
| --------------- | -------------- | -------------------------- |
| `workflow_call` | —              | Reusable workflow contract |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** None (explicit)

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job             | Runner                       | Needs | Declared permissions                                                | Condition / reusable call                                                                                                                                                                                                                              |
| --------------- | ---------------------------- | ----- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reusable-task` | Delegated to called workflow | —     | `actions`: `read`<br>`contents`: `read`<br>`pull-requests`: `write` | Reusable: `$/.github/workflows/pr-review-multi.yml`<br>if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event_name == 'workflow_run' && startsWith(github.event.workflow_run.head_branch, 'accept-reusable/')` |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

This explicit harness delegates successful CI completion events for the acceptance branch namespace to the shared [opening review workflow](pr-review-multi.md). Use an isolated acceptance repository or disable its ordinary review caller to exercise a single publication path.

<!-- BEGIN GENERATED: workflow-call-contract -->

Generated from `on.workflow_call`.

### Inputs

_None declared._

### Secrets

| Secret                   | Required | Description |
| ------------------------ | -------- | ----------- |
| `CODEX_MAIN_API_KEY`     | No       | —           |
| `CODEX_SUBAGENT_API_KEY` | No       | —           |
| `CODEBUDDY_API_KEY`      | No       | —           |

### Outputs

_None declared._

<!-- END GENERATED: workflow-call-contract -->
