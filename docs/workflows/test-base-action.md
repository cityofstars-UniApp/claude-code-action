# Test Base Action (`test-base-action.yml`)

[Workflow YAML](../../.github/workflows/test-base-action.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Exercise the standalone action with an inline prompt and a prompt file.

## Trigger and filters

Runs on pull requests, manual dispatch with an optional `test_prompt`, and `workflow_call`. Both jobs run only for `workflow_call`, manual runs, and pull requests whose head repository is this repository; fork PRs skip them.

## Runner and jobs

The `test-inline-prompt` and `test-prompt-file` jobs run in parallel on `ubuntu-24.04-firewall`. Each checks out the SHA-pinned repository and invokes `./base-action` with the federation variables and `--permission-mode auto`; tools are limited to `LS` and `Read`.

## Permissions and authentication

The workflow grants `contents: read` and `id-token: write` for workload identity federation. It uses the repository variables for the federation rule, organization, and service account. It declares no API secret; `ANTHROPIC_MODEL` is pinned to `claude-opus-5`.

## Process and result

Each job checks the action's `conclusion` and requires a non-empty `execution_file` containing valid JSON. The prompt-file job writes the requested prompt to `test-prompt.txt` first. Any failed conclusion or malformed/missing output fails the job.

## Governance

- **Source of truth:** the linked YAML and [Base Action reference](../actions/base-action.md).
- **Security boundary:** keep the firewall runner, OIDC permission, minimal tool allow list, and `--permission-mode auto`.
- **Change review:** this is a live model test, not a deterministic unit test; do not use fork PR input with the federation credential.
