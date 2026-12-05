# Frequently Asked Questions

## Routing

### Which trigger does this repository use?

`@agent` on supported Issue comments, PR comments, and PR reviews. Opened and assigned Issue events no longer start a direct Claude run.

### Which backend handles PR comments and automatic reviews?

`AGENT_BACKEND` selects `claude`, `codex`, or `codebuddy`. Empty defaults to `codex`. PR analysis is always read-only.

### Where do managed Issue changes go?

A successful managed Issue task with changes publishes a task branch. The maintainer opens the PR.

### Why is hosted acceptance still pending?

Hosted acceptance is tracked separately in the repository issues. Local tests do not prove a real hosted provider run.

## Authentication and permissions

### Why does the Action reject my comment?

The actor must have repository write permission, the PR must not come from a fork, and the configured backend must have both role models and credentials.

### Why are GitHub API writes showing `github-actions[bot]`?

The root Action uses the current job's built-in `GITHUB_TOKEN`; it does not use a personal token or a Claude GitHub App.

### Where do provider credentials go?

Use repository secrets: `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`, `CLAUDE_MAIN_API_KEY`, `CLAUDE_SUBAGENT_API_KEY`, and `CODEBUDDY_API_KEY`. Never place them in variables or checked-in files.

## Capabilities

### Can managed agents use user-configured settings, MCP servers, output schemas, or arbitrary CLI arguments?

Not yet. The managed interface rejects those capabilities. Future support is tracked separately so it can be designed with the same isolation and credential boundaries.

### Can the model publish PR reviews directly?

No. The host validates the model result and publishes the reply or `COMMENT` review. The model cannot approve, request changes, merge, commit, or push from the PR path.

### How do I debug a run?

Set `AGENT_DIAGNOSTIC_MODE=full` for a manual run and download the workflow artifact. The default `summary` mode retains bounded command diagnostics. Secrets are redacted.

## Configuration

Use the [Configuration guide](guides/configuration.md) for variables, secrets, model routing, and workflow-to-CLI traces.
