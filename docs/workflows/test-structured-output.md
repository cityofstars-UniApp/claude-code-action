# Test Structured Output (`test-structured-output.yml`)

[Workflow YAML](../../.github/workflows/test-structured-output.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Exercise JSON Schema output, value conversion, field-name handling, and the structured result in the execution file.

## Trigger and filters

Runs on pull requests, manual dispatch, and `workflow_call`. The test jobs and final summary run only for a non-PR event or a PR whose head repository is this repository; fork PRs skip them.

## Runner and jobs

Five parallel test jobs use `ubuntu-24.04-firewall`. The `test-summary` job runs afterward on `ubuntu-latest` and depends on all five. Every test checks out the SHA-pinned repository and invokes `./base-action` with a distinct `--json-schema` and `--permission-mode auto`.

## Permissions and authentication

The workflow grants `contents: read` and `id-token: write`. It uses the GitHub OIDC federation variables for the model request, declares no API secret, and pins `ANTHROPIC_MODEL` to `claude-opus-5`.

## Process and result

The tests cover basic scalar conversion, arrays and objects, numeric and empty-string edge cases, hyphen/underscore field names, and the `structured_output` field in the result event. The summary uses `always()` to report every job, writes a result table, and fails if any test result is not `success`. Missing or invalid structured output fails the corresponding test.

## Governance

- **Source of truth:** the linked YAML and [Base Action reference](../actions/base-action.md).
- **Security boundary:** retain the firewall runner, OIDC scope, Bash-only tool allow list, and auto permission mode.
- **Change review:** the schema and assertions are the contract for structured output; summary formatting must not hide a failed test.
