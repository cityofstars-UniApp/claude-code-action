# Workflow Hardening (`workflow-hardening.yml`)

[Workflow YAML](../../.github/workflows/workflow-hardening.yml) | [Check script](../../.github/scripts/check_workflow_hardening.py) | [Egress allow list](../../.github/egress-firewall.yaml)

## Purpose

Reject workflow changes that weaken the security controls around jobs that invoke an agent backend.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters                    |
| --------------- | -------------- | -------------------------- |
| `workflow_call` | —              | Reusable workflow contract |
| `push`          | —              | `branches`: `main`         |

<!-- END GENERATED: workflow-triggers -->

CI All calls this reusable workflow for pull requests, and the same check also runs on pushes to `main`. There are no path filters, so workflow, action, policy, and check-script changes are all reviewed.

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                                             | Runner          | Needs | Declared permissions | Condition / reusable call |
| ----------------------------------------------- | --------------- | ----- | -------------------- | ------------------------- |
| `workflow-hardening`<br>Check security settings | `ubuntu-latest` | —     | Not declared         | —                         |

**Action calls**

| Job / step                                 | Action reference                                             | Declared condition |
| ------------------------------------------ | ------------------------------------------------------------ | ------------------ |
| `workflow-hardening` / Checkout repository | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`  | —                  |
| `workflow-hardening` / Install Bun         | `oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6` | —                  |

<!-- END GENERATED: workflow-jobs -->

The job checks out the repository and runs `python3 .github/scripts/check_workflow_hardening.py`.

## Permissions and authentication

The generated declarations are complete. The job uses the default checkout token and declares no secrets or OIDC access.

## Process and result

The script follows local composite actions and reusable workflows to the jobs that invoke an Agent. It reads a pinned reusable workflow and its local actions from the exact commit in local Git objects. A missing object, unreadable action, or unsafe reference fails the audit.

The audit rejects upstream Anthropic Actions, including calls from local composite actions.

Agent jobs use the `ubuntu-24.04-firewall` runner. Each Agent Action step selects a literal `codex` or `codebuddy` backend. Manual backend choices use those same values. Each invocation is checked for inputs and environment belonging to the other backend, including environment inherited from the workflow, job, or a local composite action.

The egress policy must be present, non-empty, in `mode: enforce`, and use exact hosts. Any reported error makes the job exit nonzero.
