# Setup Guide

This fork runs managed Claude, Codex, and CodeBuddy agents on GitHub-hosted runners. Start with the [documentation index](./README.md), then use [Configuration](guides/configuration.md) to map repository variables and secrets.

## Hosted runner requirements

- Use `ubuntu-24.04-firewall` for Agent jobs.
- Keep `.github/egress-firewall.yaml` at `mode: enforce`.
- Allow only the exact provider, GitHub, and package hosts required by the selected backend.
- Use the current job's built-in `GITHUB_TOKEN`; do not pass a GitHub credential to the model.

## Configure a backend

Set `AGENT_BACKEND` to `codex`, `claude`, or `codebuddy`. An empty value defaults to `codex`.

`AGENT_MAX_PARALLEL_NODES` is optional. It accepts an integer from `1` to `8`; the default `1` preserves serial execution. Values above `1` only overlap nodes whose dependencies are complete.

Codex and Claude use strict `provider/model` references from [`src/providers/model-catalog.json`](../src/providers/model-catalog.json). Both main and subagent roles are required. The host chooses direct routing or the loopback gateway from the selected providers and role keys.

| Backend   | Repository variables                                | Repository secrets                               |
| --------- | --------------------------------------------------- | ------------------------------------------------ |
| Codex     | `CODEX_MAIN_MODEL`, `CODEX_SUBAGENT_MODEL`          | `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`   |
| Claude    | `CLAUDE_MAIN_MODEL`, `CLAUDE_SUBAGENT_MODEL`        | `CLAUDE_MAIN_API_KEY`, `CLAUDE_SUBAGENT_API_KEY` |
| CodeBuddy | `CODEBUDDY_MODEL`, `CODEBUDDY_INTERNET_ENVIRONMENT` | `CODEBUDDY_API_KEY`                              |

The reusable caller maps values explicitly. See [Reusable workflow inputs](workflows/agent-run.md) and [Configuration](guides/configuration.md).

## Declarative flows

The repository workflows select `flow_id: comment` for ordinary comments and `flow_id: pr-review` for automatic or explicit PR reviews. These are the only public v2 flows. Each checked-in flow configuration declares its node graph, read-only scope, prompts, resources, output contracts, transforms, and publisher. Repository variables continue to select the backend, model roles, deadline, diagnostics, and bounded node parallelism. See [Flow declarations](../config/README.md).

The `comment` flow is head-only and publishes one validated Issue, PR, or review-thread reply. It does not create or push a task branch. Use the separate [Issue implementation workflows](guides/usage.md#repository-workflows) to authorize a writable checkout.

Flow scope comes only from `config/flows/*.yml`. `AGENT_PR_REVIEW_CONTEXT` is obsolete and is not read by active workflows. `managed_pr` and `managed_pr_context` have been removed and now fail explicitly.

## Security

Never commit provider keys. Store model credentials in repository secrets and rotate them after exposure. The gateway keeps upstream keys in the host and gives the managed CLI only a direct provider token or a per-run loopback token. See [Security](./security.md).
