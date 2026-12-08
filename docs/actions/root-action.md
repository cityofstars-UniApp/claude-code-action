# Root Action

[Action metadata](../../action.yml) · [Bun entry point](../../src/entrypoints/run.ts)

The root Action is the only public Agent Action in this repository. It runs a fixed managed CLI for Claude, Codex, or CodeBuddy and publishes normalized results.

## Inputs

| Input group                                                                                    | Behavior                                                                |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `flow_id`, `agent_backend`, `diagnostic_mode`, `timeout_seconds`                               | Select the declarative flow, backend, diagnostics, and shared deadline. |
| `codex_main_model`, `codex_subagent_model`, `codex_main_api_key`, `codex_subagent_api_key`     | Codex role model references and credentials.                            |
| `claude_main_model`, `claude_subagent_model`, `claude_main_api_key`, `claude_subagent_api_key` | Claude role model references and credentials.                           |
| `model`, `codebuddy_api_key`, `codebuddy_internet_environment`                                 | Native CodeBuddy model, credential, and network environment.            |
| `prompt`, `trigger_phrase`, actor controls                                                     | Select the task and apply the trigger and owner-only repository checks. |
| Legacy branch controls                                                                         | Compatibility-only pre-flow inputs; unused by declarative flows.        |

`flow_id` accepts `comment` or `pr-review`. `agent_backend` defaults to `codex`. GitHub operations use the current job's `github.token`; no GitHub credential is an Action input.

The generated row below documents the legacy-only compatibility input used by the pre-flow `managed_pr` path. It must not be set when using `flow_id`; current declarative scope comes from `config/flows/*.yml`.

<!-- BEGIN GENERATED: managed-pr-context-action-mapping -->

| Input                | Accepted values      | Default | Scope                                                                                         | Description                                    |
| -------------------- | -------------------- | ------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `managed_pr_context` | `diff`, `repository` | `diff`  | Legacy-only compatibility input for the pre-flow `managed_pr` path; do not set with `flow_id` | Managed PR review context: diff or repository. |

<!-- END GENERATED: managed-pr-context-action-mapping -->

The repository workflows set `flow_id` to `comment` for `@agent` Issue and PR comments and to `pr-review` for automatic reviews. `prompt` remains the independent reusable-task path. Actor authorization is an internal invariant. The first composite step requires GitHub actor ID `147187107` and requires the triggering actor to match the initial actor before any setup or secret exposure. Other users, bots, GitHub Apps, and reruns by another actor fail closed.

<!-- BEGIN GENERATED: diagnostic-action-mapping -->

| Direction | Name              | Default   | Runtime metadata                                | Description                                                |
| --------- | ----------------- | --------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Input     | `diagnostic_mode` | `summary` | Workflow value mapped to the root Action input. | Managed diagnostic capture: summary or full.               |
| Output    | `diagnostic_dir`  | -         | `${{ steps.run.outputs.diagnostic_dir }}`       | Directory containing bounded, redacted runner diagnostics. |

<!-- END GENERATED: diagnostic-action-mapping -->

## Declarative flows

`comment` and `pr-review` are versioned host-owned configurations. A GitHub workflow chooses the trigger and `flow_id`. The selected YAML controls scope, prompt, native subagents, skills, output contract, and publisher. Repository settings remain Action inputs.

### `comment`

The host materializes an exact read-only head snapshot. Codex uses the host-owned workspace MCP for `Glob`, `Read`, and `Grep`; Claude and CodeBuddy use their native `Glob`, `Read`, and `Grep` tools. Every backend submits one `reply` item through the result MCP and cannot write files or call an arbitrary MCP server. The host replies to the original Issue, PR conversation, or inline review thread after validating the result and, for PRs, rechecking freshness.

### `pr-review`

The host materializes read-only head and diff scopes. `base` is supported by the compiler and can be added to the flow when needed. The main agent may delegate test-coverage analysis to the registered native subagent. Results use `pr-review-report@1`, with one summary and zero or more line-anchored findings.

### Result handoff

The task-level result broker runs in the host and keeps the draft in memory. `submit_result` validates one item and returns a `resultId`. `update_result` replaces or withdraws an item by that ID. `requestId` provides idempotency. After the CLI exits, the host performs the full-result validation and locks the draft. If a required item is missing and the backend has a verified resumable session, the host permits one resume turn against the same draft and deadline. The final CLI text is never the publication payload.

### File boundary

Bubblewrap exposes only the task directories selected by the flow. The host checkout, GitHub token, diagnostics, and other task roots remain outside the sandbox. Target repository agent and MCP configuration is removed from the snapshot before host-owned resources are installed. Codex list, read, and search use the host-owned workspace MCP rather than `exec_command`.

Workspace `Read` is a UTF-8 text-only subset with `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is not part of this Action contract and is tracked by Issue #71.

## Outputs and side effects

The Action exposes normalized `flow_id`, `result_status`, `publication_status`, `conclusion`, `backend`, `run_status`, execution artifacts, and diagnostics. The `branch_name` output and legacy branch inputs remain part of the Action compatibility contract for the pre-flow task path; they are not used by declarative flows. Current declarative flows are read-only and only the host publishes replies or `COMMENT` reviews.

## Rollout

Deterministic local and Linux checks cover the v1 declarative flows, Result MCP behavior, scope plans, and Bubblewrap multi-mount handling. Hosted acceptance for all three backends, Result MCP resume, Issue/PR/review-thread replies, and PR review publication is pending in Issue #6. Older branch, diff, and repository-context runs are component evidence only; local fixtures and Windows CLI probes are not hosted acceptance.

See [Configuration](../guides/configuration.md) and [Security](../security.md).
