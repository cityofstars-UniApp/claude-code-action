# Managed Agent Tests (`managed-agent-tests.yml`)

[Workflow YAML](../../.github/workflows/managed-agent-tests.yml)

## Purpose

Run deterministic tests for the managed-only root Action, backend role routing, loopback gateways, diagnostics, and the remaining pure schema and CLI contracts. This workflow uses no model credentials.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event               | Activity types | Filters                    |
| ------------------- | -------------- | -------------------------- |
| `pull_request`      | —              | All/default activity       |
| `workflow_call`     | —              | Reusable workflow contract |
| `workflow_dispatch` | —              | Manual dispatch            |

<!-- END GENERATED: workflow-triggers -->

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job         | Runner          | Needs | Declared permissions | Condition / reusable call |
| ----------- | --------------- | ----- | -------------------- | ------------------------- |
| `fake-e2e`  | `ubuntu-latest` | —     | Not declared         | —                         |
| `contracts` | `ubuntu-latest` | —     | Not declared         | —                         |

**Action calls**

| Job / step                              | Action reference                                                   | Declared condition |
| --------------------------------------- | ------------------------------------------------------------------ | ------------------ |
| `fake-e2e` / Step 1                     | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                  |
| `fake-e2e` / Step 2                     | `oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6`       | —                  |
| `fake-e2e` / Upload local E2E artifacts | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `always()`         |
| `contracts` / Step 1                    | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                  |
| `contracts` / Step 2                    | `oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6`       | —                  |

<!-- END GENERATED: workflow-jobs -->

## Permissions and authentication

The workflow uses `contents: read` and no repository or model secrets. Provider-backed Claude, Codex, and CodeBuddy checks remain manual in the smoke workflow.

## Process and result

The contract job installs the checked-in dependencies, runs the managed test set, checks generated documentation, and runs workflow hardening. A failure fails the workflow before any provider request could occur.
