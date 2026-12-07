# Frequently Asked Questions

## Routing

### Which trigger does this repository use?

`@agent` on supported Issue comments, PR comments, and PR reviews. Opened and assigned Issue events no longer start a direct Claude run.

### Which backend handles PR comments and automatic reviews?

`AGENT_BACKEND` selects `claude`, `codex`, or `codebuddy`. Empty defaults to `codex`. The `comment` flow answers from a read-only head snapshot. The `pr-review` flow uses read-only head and diff scopes and submits validated findings through the result MCP.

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

### Can managed agents use custom settings, MCP servers, output schemas, or arbitrary CLI arguments?

Not yet. The managed interface rejects user-provided settings, MCP servers, output schemas, and arbitrary CLI arguments. Repository review mode is not an exception: it uses one host-owned, fixed internal workspace server with `Read`, `Glob`, and `Grep` and no user configuration. Public MCP/settings support remains tracked in Issue #10.

### What can a repository-mode PR review read?

Only the captured head and base snapshots and the host-written review artifacts. `/agent/workspace` is the head tree and cwd, `/agent/base` is auxiliary evidence, and `/agent/review` contains `changes.diff`, metadata, changed-file details, and per-file patches. The model cannot access `.git`, submodules, symlinks, paths outside those roots, shell commands, tests, builds, or network tools. Budget exhaustion fails the run rather than truncating the review context silently.

### Can the model publish PR reviews directly?

No. The host validates the model result and publishes the reply or `COMMENT` review. The model cannot approve, request changes, merge, commit, or push from the PR path.

### How do I debug a run?

Set `AGENT_DIAGNOSTIC_MODE=full` for a manual run and download the workflow artifact. The default `summary` mode retains bounded command diagnostics. Secrets are redacted.

## Configuration

Use the [Configuration guide](guides/configuration.md) for variables, secrets, model routing, and workflow-to-CLI traces.
