# Reusable agent acceptance

[Workflow YAML](../../.github/workflows/agent-reusable-acceptance.yml)

## Trigger and permissions

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters                    |
| --------------- | -------------- | -------------------------- |
| `workflow_call` | —              | Reusable workflow contract |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`<br>`issues`: `write`<br>`pull-requests`: `write`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job             | Runner                       | Needs | Declared permissions                                                | Condition / reusable call                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------- | ---------------------------- | ----- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reusable-task` | Delegated to called workflow | —     | `contents`: `read`<br>`issues`: `write`<br>`pull-requests`: `write` | Reusable: `cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@e6fefdc5e25c6e61cfe498387931612515946676`<br>if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event_name == 'pull_request' && github.event.action == 'opened' && github.event.pull_request.head.repo.full_name == github.repository && startsWith(github.head_ref, 'accept-reusable/')` |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

This reusable acceptance harness requires an explicit caller and an owner-opened same-repository PR from an `accept-reusable/...` branch. It exercises `pull_request.opened -> pr-review` and passes the matching publication concurrency key. The harness and `examples/agent-run.yml` pin the reusable workflow object at `e6fefdc5e25c6e61cfe498387931612515946676`, whose internal Action steps use accepted runtime `1825af7fc22d099aed875ce4c423eedd80b24762`. This repository's automatic review is managed by [pr-review-multi](pr-review-multi.md).

## Inputs and execution

<!-- BEGIN GENERATED: workflow-call-contract -->

Generated from `on.workflow_call`.

### Inputs

_None declared._

### Secrets

| Secret                    | Required | Description                           |
| ------------------------- | -------- | ------------------------------------- |
| `CLAUDE_MAIN_API_KEY`     | No       | API key for the Claude main model     |
| `CLAUDE_SUBAGENT_API_KEY` | No       | API key for the Claude subagent model |
| `CODEX_MAIN_API_KEY`      | No       | API key for the Codex main model      |
| `CODEX_SUBAGENT_API_KEY`  | No       | API key for the Codex subagent model  |
| `CODEBUDDY_API_KEY`       | No       | API key for the CodeBuddy model       |

### Outputs

_None declared._

<!-- END GENERATED: workflow-call-contract -->

- `AGENT_BACKEND` and the selected backend's model variables come from repository configuration.
- In the calling job, explicitly map the selected backend's repository secrets to the same names under `secrets`. Pass both role keys for Claude or Codex, or the single key for CodeBuddy. The harness forwards these credentials to the nested workflow.
- `pull_request.opened` supplies the flow, target, and review prompt; no caller prompt or `flow_id` is required.
- The caller uses the same repository/PR/event/head concurrency group as `publication_concurrency_key` and sets `cancel-in-progress: false`.
- To exercise the acceptance path, use an explicit `pull_request.opened` caller in an acceptance repository and open a same-repository PR from an `accept-reusable/...` branch. Grant the caller the permissions in the job table.
