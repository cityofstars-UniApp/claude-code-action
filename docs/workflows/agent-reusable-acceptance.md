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

| Job             | Runner                       | Needs | Declared permissions                          | Condition / reusable call                                                                                                                                                                                     |
| --------------- | ---------------------------- | ----- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reusable-task` | Delegated to called workflow | —     | `contents`: `read`<br>`pull-requests`: `read` | Reusable: `cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@cb87d67788bfdca3adb9b3558772abff2b589f1c`<br>if: `github.actor_id == '147187107' && github.triggering_actor == github.actor` |

**Action calls**

_No step-level Action calls._

<!-- END GENERATED: workflow-jobs -->

This manual workflow keeps the last reviewed legacy reusable Agent workflow available for a read-only hosted task while the event-routed bridge is released. Both this caller and `examples/agent-run.yml` remain pinned to `cb87d67788bfdca3adb9b3558772abff2b589f1c` until the immediate post-bridge pin-uplift points them together at the bridge merge SHA and its event-routed interface.

## Inputs and execution

- `agent_backend`: `codex` or `codebuddy`.
- `prompt`: the legacy read-only task text.
- The workflow passes only the selected backend-independent repository configuration; the pinned legacy reusable workflow chooses and validates the literal backend contract.
- Run it after the bridge follow-up either changes this caller to an event-routed trigger or pins it to the reviewed bridge revision.
