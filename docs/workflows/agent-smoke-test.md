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

| Job                                                           | Runner                  | Needs | Declared permissions | Condition / reusable call |
| ------------------------------------------------------------- | ----------------------- | ----- | -------------------- | ------------------------- |
| `smoke`<br>Smoke ${{ inputs.backend }} ${{ inputs.scenario }} | `ubuntu-24.04-firewall` | —     | Not declared         | —                         |

**Action calls**

| Job / step                                                     | Action reference                                                   | Declared condition                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `smoke` / Checkout repository                                  | `actions/checkout@v6`                                              | —                                                                 |
| `smoke` / `codex-connectivity`<br>Run Codex connectivity smoke | `./`                                                               | `inputs.backend == 'codex' && inputs.scenario == 'connectivity'`  |
| `smoke` / `codex-subagent`<br>Run Codex native-subagent smoke  | `./`                                                               | `inputs.backend == 'codex' && inputs.scenario == 'subagent'`      |
| `smoke` / `codebuddy`<br>Run CodeBuddy smoke                   | `./`                                                               | `inputs.backend == 'codebuddy'`                                   |
| `smoke` / `claude`<br>Run Claude smoke                         | `./`                                                               | `inputs.backend == 'claude' && inputs.scenario == 'connectivity'` |
| `smoke` / Upload smoke diagnostics                             | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `always()`                                                        |

<!-- END GENERATED: workflow-jobs -->

This manual workflow checks that the selected managed backend can install its fixed CLI, authenticate, reach the provider, apply the catalog route, and consume a model response. It does not modify files or publish a branch. The workflow always attempts to upload the bounded diagnostic directory, including when the backend step fails.

## Inputs and execution

- `backend`: `codex`, `codebuddy`, or `claude`.
- `diagnostic_mode`: `summary` or `full`.
- Every backend uses the same fixed prompt: return `SMOKE_OK` without tools or file changes.
- A hosted ordinary Issue run has passed for CodeBuddy and Codex. This manual smoke workflow remains the shorter backend-connectivity check for repeat runs; Claude is still pending.
