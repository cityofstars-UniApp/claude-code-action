# Test Settings (`test-settings.yml`)

[Workflow YAML](../../.github/workflows/test-settings.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Verify that inline and file-based settings can allow or deny a Bash command.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event               | Activity types | Filters                    |
| ------------------- | -------------- | -------------------------- |
| `pull_request`      | —              | All/default activity       |
| `workflow_dispatch` | —              | Manual dispatch            |
| `workflow_call`     | —              | Reusable workflow contract |

<!-- END GENERATED: workflow-triggers -->

The job conditions allow manual and reusable runs and skip pull requests from forks.

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`<br>`id-token`: `write`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                          | Runner                  | Needs | Declared permissions | Condition / reusable call                                                                                         |
| ---------------------------- | ----------------------- | ----- | -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `test-settings-inline-allow` | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |
| `test-settings-inline-deny`  | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |
| `test-settings-file-allow`   | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |
| `test-settings-file-deny`    | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |

**Action calls**

| Job / step                                                                                             | Action reference                                            | Declared condition |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ------------------ |
| `test-settings-inline-allow` / Step 1                                                                  | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-settings-inline-allow` / `inline-settings-test`<br>Test with inline settings JSON (echo allowed) | `./base-action`                                             | —                  |
| `test-settings-inline-deny` / Step 1                                                                   | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-settings-inline-deny` / `inline-settings-test`<br>Test with inline settings JSON (echo denied)   | `./base-action`                                             | —                  |
| `test-settings-file-allow` / Step 1                                                                    | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-settings-file-allow` / `file-settings-test`<br>Test with settings file                           | `./base-action`                                             | —                  |
| `test-settings-file-deny` / Step 1                                                                     | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-settings-file-deny` / `file-settings-test`<br>Test with settings file                            | `./base-action`                                             | —                  |

<!-- END GENERATED: workflow-jobs -->

The file cases create `test-settings.json` in the workspace and pass its path through the `settings` input. Every case invokes `./base-action` with `--permission-mode auto`.

## Permissions and authentication

The generated declarations are complete. The model request uses OIDC federation variables, no API secret is declared, and `ANTHROPIC_MODEL` is pinned to `claude-opus-5`.

## Process and result

The allow cases require a successful conclusion, absence of the expected denial message, and the echo output. The deny cases require the denial message for `Bash(echo:*)`. Each job can fail on its assertion; the workflow succeeds only when all four jobs pass.
