# CI (`ci.yml`)

[Workflow YAML](../../.github/workflows/ci.yml) | [Aggregate workflow](ci-all.md)

## Purpose

Run the repository's fast, model-free checks for tests, formatting, and TypeScript types.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters                    |
| --------------- | -------------- | -------------------------- |
| `pull_request`  | —              | All/default activity       |
| `workflow_call` | —              | Reusable workflow contract |

<!-- END GENERATED: workflow-triggers -->

The workflow has no direct `push` trigger. Main-branch coverage comes through [CI All](ci-all.md).

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job         | Runner          | Needs | Declared permissions | Condition / reusable call |
| ----------- | --------------- | ----- | -------------------- | ------------------------- |
| `test`      | `ubuntu-latest` | —     | Not declared         | —                         |
| `prettier`  | `ubuntu-latest` | —     | Not declared         | —                         |
| `typecheck` | `ubuntu-latest` | —     | Not declared         | —                         |

**Action calls**

| Job / step           | Action reference       | Declared condition |
| -------------------- | ---------------------- | ------------------ |
| `test` / Step 1      | `actions/checkout@v6`  | —                  |
| `test` / Step 2      | `oven-sh/setup-bun@v2` | —                  |
| `prettier` / Step 1  | `actions/checkout@v6`  | —                  |
| `prettier` / Step 2  | `oven-sh/setup-bun@v2` | —                  |
| `typecheck` / Step 1 | `actions/checkout@v6`  | —                  |
| `typecheck` / Step 2 | `oven-sh/setup-bun@v2` | —                  |

<!-- END GENERATED: workflow-jobs -->

Each job installs dependencies independently. The three checks are `bun test`, `bun run format:check`, and `bun run typecheck`; Bun is installed through `oven-sh/setup-bun`.

## Permissions and authentication

The generated job table is the complete permission declaration. Checkout uses the job token; the workflow declares no secret or OIDC permission.

## Process and result

Each job runs one check. The workflow succeeds only if all three jobs pass; a failed command fails its job and therefore the workflow. There is no summary or artifact.
