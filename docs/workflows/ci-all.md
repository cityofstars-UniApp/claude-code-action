# CI All (`ci-all.yml`)

[Workflow YAML](../../.github/workflows/ci-all.yml) · [Core CI details](ci.md) · [Hardening check](workflow-hardening.md)

## Purpose

Run the repository's core checks and all five Action integration suites through one workflow.

## Trigger and filters

- Runs on every pull request, every push to `main`, and manual dispatch.
- The push filter is branch-only; pull requests have no path filter.

## Runner and jobs

The caller has six jobs and no runner of its own. It invokes the reusable workflows `ci.yml`, `test-base-action.yml`, `test-custom-executables.yml`, `test-mcp-servers.yml`, `test-settings.yml`, and `test-structured-output.yml`. Each called workflow chooses its own runner and steps.

## Permissions and authentication

The workflow grants `contents: read` and `id-token: write`. The OIDC permission is passed to the integration tests for workload identity federation. No secrets are declared here; the called workflows handle their own authentication.

## Process and result

The six called workflows run as parallel jobs. CI All succeeds only when all called workflows succeed. It publishes no artifacts or outputs, but its success or failure is the result consumed by the release workflow.

## Governance

- **Source of truth:** the linked YAML; this page is a short reference only.
- **Boundary:** keep runner, permissions, and authentication decisions in the called workflows rather than adding hidden work to the caller.
- **Change review:** changing the `CI All` workflow name breaks the `workflow_run` filter in `release.yml`; adding Claude execution to the caller would also require the agent hardening rules.
