# Test Custom Executables (`test-custom-executables.yml`)

[Workflow YAML](../../.github/workflows/test-custom-executables.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Verify that the Action honors explicit paths to both the Bun and Claude Code executables.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event               | Activity types | Filters                    |
| ------------------- | -------------- | -------------------------- |
| `pull_request`      | —              | All/default activity       |
| `workflow_dispatch` | —              | Manual dispatch            |
| `workflow_call`     | —              | Reusable workflow contract |

<!-- END GENERATED: workflow-triggers -->

The job condition allows manual and reusable runs and skips pull requests from forks.

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`<br>`id-token`: `write`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                       | Runner                  | Needs | Declared permissions | Condition / reusable call                                                                                         |
| ------------------------- | ----------------------- | ----- | -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `test-custom-executables` | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |

**Action calls**

| Job / step                                                                     | Action reference                                            | Declared condition |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------- | ------------------ |
| `test-custom-executables` / Step 1                                             | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-custom-executables` / `custom-test`<br>Test with both custom executables | `./base-action`                                             | —                  |

<!-- END GENERATED: workflow-jobs -->

The job downloads Bun with the official installer, downloads the latest Claude Code CLI, and passes `/home/runner/.bun/bin/bun` and `/home/runner/.local/bin/claude` to `./base-action`.

## Permissions and authentication

The generated declarations are complete. The Action exchanges the GitHub OIDC token using the federation rule, organization, and service-account variables. No API secret is declared, and `ANTHROPIC_MODEL` is pinned to `claude-opus-5`.

## Process and result

The Action runs with `--permission-mode auto` and only the `LS` and `Read` tools. The job requires a successful `conclusion`, a non-empty `execution_file`, and valid JSON. A missing `package` result only produces a warning; authentication, execution, or JSON-format failures fail the job.
