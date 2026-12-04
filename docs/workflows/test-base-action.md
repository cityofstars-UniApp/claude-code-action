# Test Base Action (`test-base-action.yml`)

[Workflow YAML](../../.github/workflows/test-base-action.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Exercise the standalone action with an inline prompt and a prompt file.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event               | Activity types | Filters                    |
| ------------------- | -------------- | -------------------------- |
| `pull_request`      | —              | All/default activity       |
| `workflow_dispatch` | —              | Manual dispatch            |
| `workflow_call`     | —              | Reusable workflow contract |

<!-- END GENERATED: workflow-triggers -->

Manual dispatch accepts an optional `test_prompt`. The job conditions allow manual and reusable runs and skip pull requests from forks.

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`<br>`id-token`: `write`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                  | Runner                  | Needs | Declared permissions | Condition / reusable call                                                                                         |
| -------------------- | ----------------------- | ----- | -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `test-inline-prompt` | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |
| `test-prompt-file`   | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |

**Action calls**

| Job / step                                                                         | Action reference                                            | Declared condition |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------ |
| `test-inline-prompt` / Step 1                                                      | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-inline-prompt` / `inline-test`<br>Test with inline prompt                    | `./base-action`                                             | —                  |
| `test-prompt-file` / Step 1                                                        | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-prompt-file` / `prompt-file-test`<br>Test with prompt file and allowed tools | `./base-action`                                             | —                  |

<!-- END GENERATED: workflow-jobs -->

Each job checks out the SHA-pinned repository and invokes `./base-action` with federation variables and `--permission-mode auto`; tools are limited to `LS` and `Read`.

## Permissions and authentication

The generated declarations are complete. Workload identity federation uses the repository's federation rule, organization, and service-account variables. The workflow declares no API secret, and `ANTHROPIC_MODEL` is pinned to `claude-opus-5`.

## Process and result

Each job checks the action's `conclusion` and requires a non-empty `execution_file` containing valid JSON. The prompt-file job writes the requested prompt to `test-prompt.txt` first. Any failed conclusion or malformed/missing output fails the job.
