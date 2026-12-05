# Setup Guide

This fork runs managed Claude, Codex, and CodeBuddy agents on GitHub-hosted runners. Start with the [documentation index](./README.md), then use [Configuration](guides/configuration.md) to map repository variables and secrets.

## Hosted runner requirements

- Use `ubuntu-24.04-firewall` for Agent jobs.
- Keep `.github/egress-firewall.yaml` at `mode: enforce`.
- Allow only the exact provider, GitHub, and package hosts required by the selected backend.
- Use the current job's built-in `GITHUB_TOKEN`; do not pass a GitHub credential to the model.

## Configure a backend

Set `AGENT_BACKEND` to `codex`, `claude`, or `codebuddy`. An empty value defaults to `codex`.

Codex and Claude use strict `provider/model` references from [`src/providers/model-catalog.json`](../src/providers/model-catalog.json). Both main and subagent roles are required. The host chooses direct routing or the loopback gateway from the selected providers and role keys.

| Backend   | Repository variables                                | Repository secrets                               |
| --------- | --------------------------------------------------- | ------------------------------------------------ |
| Codex     | `CODEX_MAIN_MODEL`, `CODEX_SUBAGENT_MODEL`          | `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`   |
| Claude    | `CLAUDE_MAIN_MODEL`, `CLAUDE_SUBAGENT_MODEL`        | `CLAUDE_MAIN_API_KEY`, `CLAUDE_SUBAGENT_API_KEY` |
| CodeBuddy | `CODEBUDDY_MODEL`, `CODEBUDDY_INTERNET_ENVIRONMENT` | `CODEBUDDY_API_KEY`                              |

The reusable caller maps values explicitly. See [Reusable workflow inputs](workflows/agent-run.md) and [Configuration](guides/configuration.md).

## Optional PR repository context

PR review and `@agent` mention workflows accept the optional repository variable `AGENT_PR_REVIEW_CONTEXT`. Leave it unset or set it to `diff` for the default prompt-diff mode. Set it to `repository` to opt in to exact head/base snapshots and the fixed read-only context tools for same-repository PRs.

Repository mode is not interchangeable with user-configurable MCP: the context server, tool names, paths, and budgets are host-fixed. Check the [verification status](README.md#verification-status) before enabling it for a backend; local fixtures do not establish hosted acceptance. See [Managed PR modes](actions/root-action.md#managed-pr-modes) and [Security](security.md#pr-publication).

## Security

Never commit provider keys. Store model credentials in repository secrets and rotate them after exposure. The gateway keeps upstream keys in the host and gives the managed CLI only a direct provider token or a per-run loopback token. See [Security](./security.md).
