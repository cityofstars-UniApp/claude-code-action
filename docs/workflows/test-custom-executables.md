# Test Custom Executables (`test-custom-executables.yml`)

[Workflow YAML](../../.github/workflows/test-custom-executables.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Verify that the Action honors explicit paths to both the Bun and Claude Code executables.

## Trigger and filters

Runs on pull requests, manual dispatch, and `workflow_call`. The single job runs only for a non-PR event or a PR whose head repository is this repository; fork PRs skip it.

## Runner and jobs

The `test-custom-executables` job uses `ubuntu-24.04-firewall`. It checks out the SHA-pinned repository, downloads Bun with the official installer, downloads the latest Claude Code CLI, and passes `/home/runner/.bun/bin/bun` and `/home/runner/.local/bin/claude` to `./base-action`.

## Permissions and authentication

The workflow grants `contents: read` and `id-token: write`. The Action exchanges the GitHub OIDC token using the federation rule, organization, and service-account variables. No API secret is declared, and `ANTHROPIC_MODEL` is pinned to `claude-opus-5`.

## Process and result

The Action runs with `--permission-mode auto` and only the `LS` and `Read` tools. The job requires a successful `conclusion`, a non-empty `execution_file`, and valid JSON. A missing `package` result only produces a warning; authentication, execution, or JSON-format failures fail the job.

## Governance

- **Source of truth:** the linked YAML and [Base Action reference](../actions/base-action.md).
- **Security boundary:** the installer hosts `bun.sh` and `claude.ai` are on the egress allow list; retain the firewall runner and minimal tool allow list.
- **Change review:** the Claude CLI is installed from `latest`, so this is a live compatibility test rather than a fully pinned toolchain test.
