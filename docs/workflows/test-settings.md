# Test Settings (`test-settings.yml`)

[Workflow YAML](../../.github/workflows/test-settings.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Verify that inline and file-based settings can allow or deny a Bash command.

## Trigger and filters

Runs on pull requests, manual dispatch, and `workflow_call`. All four jobs run only for a non-PR event or a PR whose head repository is this repository; fork PRs skip them.

## Runner and jobs

Four parallel jobs use `ubuntu-24.04-firewall`: inline allow, inline deny, file allow, and file deny. The file cases create `test-settings.json` in the workspace and pass its path through the `settings` input. Every case checks out the SHA-pinned repository and invokes `./base-action` with `--permission-mode auto`.

## Permissions and authentication

The workflow grants `contents: read` and `id-token: write`. It uses the OIDC federation variables for the model request, declares no API secret, and pins `ANTHROPIC_MODEL` to `claude-opus-5`.

## Process and result

The allow cases require a successful conclusion, absence of the expected denial message, and the echo output. The deny cases require the denial message for `Bash(echo:*)`. Each job can fail on its assertion; the workflow succeeds only when all four jobs pass.

## Governance

- **Source of truth:** the linked YAML and [Base Action reference](../actions/base-action.md).
- **Security boundary:** keep the firewall runner, OIDC scope, and auto permission mode; the settings tests deliberately exercise command allow and deny behavior.
- **Change review:** a broader allow rule can change what the model can execute, even if the test itself still passes.
