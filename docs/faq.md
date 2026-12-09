# Frequently Asked Questions

## Routing

### Which trigger does this repository use?

`@agent` on supported Issue comments, PR comments, and PR reviews. Opened and assigned Issue events no longer start a direct Claude run.

### Which backend handles PR comments and automatic reviews?

`AGENT_BACKEND` selects `claude`, `codex`, or `codebuddy`. Empty defaults to `codex`. The `comment` flow answers from a read-only head snapshot. The `pr-review` flow uses read-only head and diff scopes and submits validated findings through the result MCP.

### Where does a managed Issue reply go?

The read-only `comment` flow publishes one host-validated reply to the original Issue. It does not create, commit, or push a task branch.

### What happened to writable Issue tasks?

Writable Issue delivery is not part of the current v1 entry points. A future write path must be designed separately instead of changing the read-only `comment` flow in place. The legacy task-change implementation remains internal compatibility code.

### Is `AGENT_PR_REVIEW_CONTEXT` obsolete?

Yes. It is obsolete and is not read by active workflows. Flow scope comes only from `config/flows/*.yml`. `managed_pr_context` is different: it remains a legacy-only compatibility input for the pre-flow `managed_pr` path and must not be set when using `flow_id`.

### What hosted acceptance is complete?

Hosted acceptance covers the current `comment` flow and both Codex `pr-review-multi` triggers. The automatic opened-PR run [48261050370](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48261050370) and explicit `@agent review-pr` run [48259665330](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48259665330) both published `github-actions[bot]` `COMMENTED` reviews with validated inline findings. See [the Issue #6 matrix](hosted-acceptance-issue-6.md) for comment-flow evidence and [Hosted acceptance: multi-reviewer PR review](hosted-acceptance-pr-review-multi.md) for both Codex review entry points. Older branch, diff, and repository-context runs remain component evidence, not current-flow acceptance.

## Authentication and permissions

### Why does the Action reject my comment?

The actor must have repository write permission, the PR must not come from a fork, and the configured backend must have both role models and credentials.

### Why are GitHub API writes showing `github-actions[bot]`?

The root Action uses the current job's built-in `GITHUB_TOKEN`; it does not use a personal token or a Claude GitHub App.

### Where do provider credentials go?

Use repository secrets: `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`, `CLAUDE_MAIN_API_KEY`, `CLAUDE_SUBAGENT_API_KEY`, and `CODEBUDDY_API_KEY`. Never place them in variables or checked-in files.

## Capabilities

### Can managed agents use custom settings, MCP servers, output schemas, or arbitrary CLI arguments?

Not yet. The managed interface rejects user-provided settings, MCP servers, output schemas, and arbitrary CLI arguments. Current flows add only host-owned internal servers: Codex uses `workspace` plus `result`, while Claude and CodeBuddy use native `Glob`/`Read`/`Grep` plus `result`. The legacy repository-context mode uses a fixed workspace server. Public MCP/settings support remains tracked in Issue #10.

### What can the current `pr-review` flow read?

It reads only the selected head and diff scopes. Codex receives a host-owned workspace MCP plus the required Result MCP; Claude and CodeBuddy receive native `Glob`/`Read`/`Grep` plus the Result MCP. Validated findings are published as one host-owned `COMMENT` review with inline locations. The model cannot access `.git`, submodules, symlinks, paths outside those roots, shell commands, tests, builds, or network tools.

### What can the legacy repository-context mode read?

The legacy internal mode reads captured head and base snapshots plus host-written review artifacts. `/agent/workspace` is the head tree and cwd, `/agent/base` is auxiliary evidence, and `/agent/review` contains `changes.diff`, metadata, changed-file details, and per-file patches. This mode is retained for pre-flow compatibility and is not current-flow acceptance evidence.

### Can the model publish PR reviews directly?

No. The host validates the model result and publishes the reply or `COMMENT` review. The model cannot approve, request changes, merge, commit, or push from the PR path.

### How do I debug a run?

Set `AGENT_DIAGNOSTIC_MODE=full` for a manual run and download the workflow artifact. The default `summary` mode retains bounded command diagnostics. Secrets are redacted.

## Configuration

Use the [Configuration guide](guides/configuration.md) for variables, secrets, model routing, and workflow-to-CLI traces.
