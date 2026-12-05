# Agent smoke test

[Workflow YAML](../../.github/workflows/agent-smoke-test.yml)

## Trigger and permissions

<!-- BEGIN GENERATED: workflow-triggers -->

| Event               | Activity types | Filters         |
| ------------------- | -------------- | --------------- |
| `workflow_dispatch` | —              | Manual dispatch |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                                                           | Runner                  | Needs | Declared permissions | Condition / reusable call                                                       |
| ------------------------------------------------------------- | ----------------------- | ----- | -------------------- | ------------------------------------------------------------------------------- |
| `smoke`<br>Smoke ${{ inputs.backend }} ${{ inputs.scenario }} | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor` |

**Action calls**

| Job / step                                                     | Action reference                                                   | Declared condition                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `smoke` / Checkout repository                                  | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                                 |
| `smoke` / `codex-connectivity`<br>Run Codex connectivity smoke | `./`                                                               | `inputs.backend == 'codex' && inputs.scenario == 'connectivity'`  |
| `smoke` / `codex-subagent`<br>Run Codex native-subagent smoke  | `./`                                                               | `inputs.backend == 'codex' && inputs.scenario == 'subagent'`      |
| `smoke` / `codebuddy`<br>Run CodeBuddy smoke                   | `./`                                                               | `inputs.backend == 'codebuddy'`                                   |
| `smoke` / `claude`<br>Run Claude smoke                         | `./`                                                               | `inputs.backend == 'claude' && inputs.scenario == 'connectivity'` |
| `smoke` / Upload smoke diagnostics                             | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `always()`                                                        |

<!-- END GENERATED: workflow-jobs -->

This manual workflow checks that the selected managed backend can install its fixed CLI, authenticate, reach the provider, apply the catalog route, and consume a model response. The Codex `subagent` scenario additionally requires a native `spawn_agent` call, a completed child, both configured gateway routes, and the two fixed probe markers. The workflow does not modify files or publish a branch and always attempts to upload diagnostics.

## Inputs and execution

- `backend`: `codex`, `codebuddy`, or `claude`.
- `scenario`: `connectivity`, or `subagent` for Codex only.
- `diagnostic_mode`: `summary` or `full`.
- Connectivity uses a fixed `SMOKE_OK` prompt without tools or file edits.
- Hosted Codex native delegation and Claude connectivity runs have passed. These scenarios remain the repeatable backend-connectivity gates.
