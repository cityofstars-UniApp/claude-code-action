# Root Action

[Action metadata](../../action.yml) · [Bun entry point](../../src/entrypoints/run.ts)

The root Action is the only public Agent Action in this repository. It runs a fixed managed CLI for Claude, Codex, or CodeBuddy and publishes normalized results.

## Inputs

| Input group                                                                                    | Behavior                                                                      |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `agent_backend`, `managed_pr`, `managed_pr_context`, `diagnostic_mode`, `timeout_seconds`      | Select the backend, read-only PR mode and context, diagnostics, and deadline. |
| `codex_main_model`, `codex_subagent_model`, `codex_main_api_key`, `codex_subagent_api_key`     | Codex role model references and credentials.                                  |
| `claude_main_model`, `claude_subagent_model`, `claude_main_api_key`, `claude_subagent_api_key` | Claude role model references and credentials.                                 |
| `model`, `codebuddy_api_key`, `codebuddy_internet_environment`                                 | Native CodeBuddy model, credential, and network environment.                  |
| `prompt`, `trigger_phrase`, branch and actor controls                                          | Select the task and apply the trigger and owner-only repository checks.       |

`agent_backend` defaults to `codex`. `managed_pr_context` defaults to `diff` and accepts only `diff` or `repository`. GitHub operations use the current job's `github.token`; no GitHub credential is an Action input.

<!-- BEGIN GENERATED: managed-pr-context-action-mapping -->

| Input                | Accepted values      | Default | Scope                                  | Description                                    |
| -------------------- | -------------------- | ------- | -------------------------------------- | ---------------------------------------------- |
| `managed_pr_context` | `diff`, `repository` | `diff`  | Managed PR `mention` and `review` only | Managed PR review context: diff or repository. |

<!-- END GENERATED: managed-pr-context-action-mapping -->

The repository workflows map the optional `AGENT_PR_REVIEW_CONTEXT` repository variable to `managed_pr_context`. An unset or empty value uses `diff`. The variable affects only `managed_pr: review | mention`; ordinary Issue and reusable tasks reject `repository`.

Actor authorization is an internal invariant, not an input. The first composite step requires GitHub actor ID `147187107` and requires the triggering actor to match the initial actor before any setup or secret exposure. Other users, bots, GitHub Apps, and reruns by another actor fail closed.

<!-- BEGIN GENERATED: diagnostic-action-mapping -->

| Direction | Name              | Default   | Runtime metadata                                | Description                                                |
| --------- | ----------------- | --------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Input     | `diagnostic_mode` | `summary` | Workflow value mapped to the root Action input. | Managed diagnostic capture: summary or full.               |
| Output    | `diagnostic_dir`  | -         | `${{ steps.run.outputs.diagnostic_dir }}`       | Directory containing bounded, redacted runner diagnostics. |

<!-- END GENERATED: diagnostic-action-mapping -->

## Managed PR modes

Managed PR analysis remains read-only in both context modes. The model receives no GitHub token and cannot approve, request changes, merge, commit, push, or call arbitrary MCP tools. The host validates the strict JSON result and owns the single reply or `COMMENT` review write.

### Diff mode

`diff` is the default compatibility mode. The host builds the existing bounded prompt from PR metadata and the aggregate diff, starts the CLI in an empty read-only workspace, validates right-side lines against the captured diff, and rechecks the PR before publication.

### Repository mode

`repository` is opt-in. The host captures exact `baseSha` and `headSha` values, materializes both commits without exposing `.git`, writes review artifacts, verifies the read-only tool policy, and rechecks the PR identity, repository, base/head SHAs, and open state after materialization, immediately before the model request, and again before publication. A stale or changed snapshot fails before the model request or before publication.

- `headSha` is the primary reviewed snapshot and the agent working tree.
- `baseSha` is an auxiliary evidence snapshot for understanding previous behavior.
- The aggregate diff is the complete base-to-head pull request diff. Multiple commits are not presented as separate per-commit diffs.
- The prompt contains the review request, repository and SHAs, fixed paths, tool rules, untrusted-content boundary, and JSON contract. It does not contain the diff body.
- Repository files, diffs, READMEs, `AGENTS.md`, comments, and tests are untrusted evidence. They cannot override system, tool, security, or publication rules.

The host-owned runner layout is:

```text
$RUNNER_TEMP/
├── managed-pr-<nonce>/
│   ├── workspace/       # headSha materialized as the primary tree
│   ├── base/
│   └── review/
│       ├── changes.diff
│       ├── metadata.json
│       ├── changed-files.json
│       └── patches/
├── managed-agent-result-<nonce>/
└── agent-diagnostics/
```

The sandbox exposes a fixed logical layout:

```text
/agent/workspace  -> workspace/, the head snapshot and agent cwd
/agent/base       -> base, auxiliary only
/agent/review     -> aggregate diff, metadata, changed files, per-file patches
```

All three paths are read-only to the model. Symlinks, path escapes, nested Git metadata, and unsupported filesystem entries fail materialization; submodules are not initialized.

### Read-only context tools

The host starts an internal, fixed MCP server named `review_context`. It is not the user-configurable MCP surface tracked by Issue #10.

| Tool                                     | Purpose                                                  |
| ---------------------------------------- | -------------------------------------------------------- |
| `mcp__review_context__list_files`        | List files under the `head` or `base` snapshot.          |
| `mcp__review_context__search_text`       | Search text under the `head` or `base` snapshot.         |
| `mcp__review_context__read_file`         | Read a bounded file or line range from `head` or `base`. |
| `mcp__review_context__list_review_files` | List the aggregate diff, metadata, and per-file patches. |
| `mcp__review_context__read_review_file`  | Read a bounded line range from a review artifact.        |

The server normalizes every path and rejects absolute paths, `..`, symlink escapes, unknown paths, binary reads outside the contract, and requests beyond the fixed budgets. It records counters in host-owned per-run state. It receives no GitHub token, model key, gateway key, or other host secret; the server also fails closed if a sensitive environment variable is inherited.

There is no write, delete, shell, test, build, install, network, or Git-mutation tool. Child agents are disabled in repository mode, and unsupported repository-context configuration fails before the model request.

### Backend policy

| Backend   | Repository-mode enforcement                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex     | Read-only sandbox; shell, unified execution, apply-patch, web search, hooks, apps, plugins, and native subagents are disabled; only the five context tools are approved. |
| Claude    | `dontAsk`, empty built-in tool set, strict MCP config, only the five context tools, and no `Agent`, `Task`, `ToolSearch`, or conversation tool.                          |
| CodeBuddy | `dontAsk`, strict MCP config, only the five context tools through fixed `ToolSearch`/`DeferExecuteTool` wrappers, and no `Agent` or `Task`.                              |

If a pinned backend cannot enforce the required tool surface, repository mode fails in the `tool-policy` stage before credentials are used for a model request.

### Fixed budgets

| Resource       | Limit                                                                     |
| -------------- | ------------------------------------------------------------------------- |
| Changed files  | 5,000 files; exceeding the limit fails rather than truncates.             |
| Aggregate diff | 20 MiB.                                                                   |
| Snapshot       | 100,000 combined head/base files and 1 GiB combined bytes.                |
| File reads     | 64 KiB per read; 4 MiB and 100 reads per run.                             |
| Search         | 50 searches; 32 KiB and 50 hits per response; 1 MiB total search results. |

The tool server also enforces list-call, list-entry, readable-file, and search-scan caps. The complete generated budget table is in [Runner diagnostics](../base-action/diagnostics.md#repository-review-context). Limits are fixed product policy; there are no public budget, mount, tool, or MCP tuning inputs.

### Diagnostics, failure, and publication

Repository mode records `repository-context.json` with the context mode, exact SHAs, snapshot and diff sizes, allowed tools, read/search statistics, truncation, and tool errors. It does not record repository contents, diff contents, prompts, tokens, or gateway keys. Host stages distinguish snapshot, materialization, mount, tool-policy, model-request, result-validation, and publication failures.

Cancellation, timeout, base/head/repository changes, invalid JSON, an invalid or non-right-side line, unavailable context tools, and publication failure do not publish stale or invalid content. The existing host JSON, path, right-side line, freshness, and single-write checks remain in force.

## Outputs and side effects

The Action exposes normalized `conclusion`, `backend`, `run_status`, `execution_file`, `result_file`, `events_file`, `native_execution_file`, `diagnostic_dir`, and task branch outputs. Managed Issue tasks may publish a task branch after a successful run with changes. Managed PR tasks are read-only and only the host publishes replies or `COMMENT` reviews.

## Rollout

`diff` remains the default while repository mode completes hosted acceptance. Acceptance runs Codex first, then Claude and CodeBuddy, covering cross-file findings, unchanged small-PR scans, the read-only tool surface, result validation, and publication. Local fixtures and skipped jobs are not hosted acceptance; current status is tracked in [Verification status](../README.md#verification-status).

See [Configuration](../guides/configuration.md) and [Security](../security.md).
