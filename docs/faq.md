# Frequently Asked Questions

## Routing

### Which trigger does this repository use?

Start an Issue or PR conversation comment with `@agent`. Use `@agent review-pr` on a same-repository PR for immediate review. Review bodies and inline comments do not route to an Agent. [Automatic review](workflows/pr-review.md) follows the opening head’s successful CI run.

### Which backend handles PR comments and automatic reviews?

`AGENT_BACKEND` selects `codex`, or `codebuddy`. Empty defaults to `codex`. The `comment` flow answers from a read-only head snapshot. The `pr-review` flow uses read-only head and diff scopes and submits validated findings through the result MCP.

### Where does a managed Issue reply go?

The read-only `comment` flow publishes one host-validated reply to the original Issue. It does not create, commit, or push a task branch.

### How can the owner request an implementation?

Enable the [write policy](guides/configuration.md) and reference the Host's plan reply on an open Issue. Use [implement](workflows/implement.md) for a branch or [implement-pr](workflows/implement-pr.md) for a branch and draft PR. The Agent commits locally. The Host verifies and publishes changes.

### Is `AGENT_PR_REVIEW_CONTEXT` obsolete?

Yes. It is obsolete and is not read by active workflows. Flow scope comes only from `config/flows/*.yml`. The old `managed_pr` and `managed_pr_context` inputs have been removed and now fail explicitly.

### What hosted acceptance is complete?

The [historical Issue #101 record](guides/hosted-acceptance-issue-101.md) covers Codex-hosted automatic and explicit `pr-review`, publication and diagnostics checks, and CodeBuddy hosted explicit review and WSL execution. Its automatic-review samples predate the opening-marker requirement. See [verification status](README.md#verification-status) for current coverage.

## Authentication and permissions

### Why does the Action reject my comment?

Check the [owner and rerun gates](security.md#access-control), repository permissions and fork status. Codex requires both role configurations. CodeBuddy uses one model and its own credential.

### Why are GitHub API writes showing `github-actions[bot]`?

The root Action uses the current job's built-in `GITHUB_TOKEN`; it does not use a personal token.

### Where do provider credentials go?

Use repository secrets: `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`, and `CODEBUDDY_API_KEY`. Never place them in variables or checked-in files.

## Capabilities

### Can managed agents use custom settings, MCP servers, output schemas, or arbitrary CLI arguments?

Not yet. The managed interface rejects user-provided settings, MCP servers, output schemas, and arbitrary CLI arguments. Current flows add only host-owned internal servers: Codex uses `workspace` plus `result`, while CodeBuddy uses native `Glob`/`Read`/`Grep` plus `result`. The legacy repository-context mode uses a fixed workspace server. Public MCP/settings support remains tracked in Issue #10.

### What can the current `pr-review` flow read?

The repository scopes are head and diff. The Judge also receives the Router selection and normalized candidates through [declared read-only context files](workflows/prompt-assembly/pr-review.md). Codex receives a host-owned workspace MCP plus the required Result MCP; CodeBuddy receives native `Glob`/`Read`/`Grep` plus the Result MCP. Validated findings are published as one host-owned `COMMENT` review with inline locations. The review sandbox excludes Git metadata and does not allow shell commands, test execution, builds, or network tools.

### What can the legacy repository-context mode read?

The legacy internal mode reads captured head and base snapshots plus host-written review artifacts. `/agent/workspace` is the head tree and cwd, `/agent/base` is auxiliary evidence, and `/agent/review` contains `changes.diff`, metadata, changed-file details, and per-file patches. This mode is retained for pre-flow compatibility and is not current-flow acceptance evidence.

### Can the model publish PR reviews directly?

No. The host validates the model result and publishes the reply or `COMMENT` review. The model cannot approve, request changes, merge, commit, or push from the PR path.

### How do I debug a run?

Use the default `summary` artifact first. Match the node and attempt to its [prompt and result contract](workflows/prompt-assembly/README.md). For a missing result, compare accepted counts with the required items. An accepted finding alone cannot complete a Specialist draft.

Only enable `AGENT_DIAGNOSTIC_MODE=full` when artifact readers may see the [complete observed session](base-action/diagnostics.md#reading-full-sessions). Only Host GitHub credentials and their authentication forms are masked. Echoed secrets may remain visible.

## Configuration

Use the [Configuration guide](guides/configuration.md) for variables, secrets, model routing, and workflow-to-CLI traces.
