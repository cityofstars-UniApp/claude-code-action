# Reusable agent acceptance

[Workflow YAML](../../.github/workflows/agent-reusable-acceptance.yml)

## Trigger and permissions

<!-- BEGIN GENERATED: workflow-triggers -->

| Event          | Activity types | Filters              |
| -------------- | -------------- | -------------------- |
| `pull_request` | `opened`       | All/default activity |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`<br>`pull-requests`: `write`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job             | Runner                       | Needs | Declared permissions                           | Condition / reusable call                                                                                                                                                                                                                                                                                                              |
| --------------- | ---------------------------- | ----- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reusable-task` | Delegated to called workflow | —     | `contents`: `read`<br>`pull-requests`: `write` | Reusable: `cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@ab3332da663ac7f9c584a32b87936fef53ff662e`<br>if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.pull_request.head.repo.full_name == github.repository && startsWith(github.head_ref, 'accept-reusable/')` |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

This event-routed acceptance caller runs only for a same-repository PR opened from an `accept-reusable/...` branch. It exercises `pull_request.opened -> pr-review`, passes the matching publication concurrency key, and does not add a separate manual prompt path. It and `examples/agent-run.yml` remain on accepted immutable bridge `ab3332da663ac7f9c584a32b87936fef53ff662e` for this intermediate PR. The immediate post-merge caller-only PR moves both pins to the uplift PR's rebase merge SHA, which is guaranteed to remain in base branch ancestry.

## Inputs and execution

- `AGENT_BACKEND` and the selected backend's model variables come from repository configuration.
- `pull_request.opened` supplies the flow, target, and review prompt; no caller prompt or `flow_id` is required.
- The caller uses the same repository/PR/event/head concurrency group as `publication_concurrency_key` and sets `cancel-in-progress: false`.
- Open a same-repository PR from an `accept-reusable/...` branch to run the acceptance path.
