# Test Structured Output (`test-structured-output.yml`)

[Workflow YAML](../../.github/workflows/test-structured-output.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Exercise JSON Schema output, value conversion, field-name handling, and the structured result in the execution file.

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

| Job                                                           | Runner                  | Needs                                                                                                                  | Declared permissions | Condition / reusable call                                                                                                              |
| ------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `test-basic-types`<br>Test Basic Type Conversions             | `ubuntu-24.04-firewall` | —                                                                                                                      | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository`                      |
| `test-complex-types`<br>Test Arrays and Objects               | `ubuntu-24.04-firewall` | —                                                                                                                      | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository`                      |
| `test-edge-cases`<br>Test Edge Cases                          | `ubuntu-24.04-firewall` | —                                                                                                                      | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository`                      |
| `test-name-sanitization`<br>Test Output Name Sanitization     | `ubuntu-24.04-firewall` | —                                                                                                                      | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository`                      |
| `test-execution-file-structure`<br>Test Execution File Format | `ubuntu-24.04-firewall` | —                                                                                                                      | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository`                      |
| `test-summary`<br>Summary                                     | `ubuntu-latest`         | `test-basic-types`, `test-complex-types`, `test-edge-cases`, `test-name-sanitization`, `test-execution-file-structure` | Not declared         | if: `${{ always() && (github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository) }}` |

**Action calls**

| Job / step                                                                  | Action reference                                            | Declared condition |
| --------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------ |
| `test-basic-types` / Checkout                                               | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-basic-types` / `test`<br>Test with explicit values                    | `./base-action`                                             | —                  |
| `test-complex-types` / Checkout                                             | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-complex-types` / `test`<br>Test complex types                         | `./base-action`                                             | —                  |
| `test-edge-cases` / Checkout                                                | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-edge-cases` / `test`<br>Test edge cases                               | `./base-action`                                             | —                  |
| `test-name-sanitization` / Checkout                                         | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-name-sanitization` / `test`<br>Test special characters in field names | `./base-action`                                             | —                  |
| `test-execution-file-structure` / Checkout                                  | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd` | —                  |
| `test-execution-file-structure` / `test`<br>Run with structured output      | `./base-action`                                             | —                  |

<!-- END GENERATED: workflow-jobs -->

Every test invokes `./base-action` with a distinct `--json-schema` and `--permission-mode auto`. The summary job depends on all five test jobs.

## Permissions and authentication

The generated declarations are complete. The model request uses OIDC federation variables, no API secret is declared, and `ANTHROPIC_MODEL` is pinned to `claude-opus-5`.

## Process and result

The tests cover basic scalar conversion, arrays and objects, numeric and empty-string edge cases, hyphen/underscore field names, and the `structured_output` field in the result event. The summary uses `always()` to report every job, writes a result table, and fails if any test result is not `success`. Missing or invalid structured output fails the corresponding test.
