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
| `prompt`, `trigger_phrase`, branch and actor controls                                          | Select the task and apply the trigger and owner-only repository checks. |

`flow_id` accepts `comment` or `pr-review`. `agent_backend` defaults to `codex`. GitHub operations use the current job's `github.token`; no GitHub credential is an Action input.

The generated row below documents the legacy compatibility input used only by the pre-flow `managed_pr` path. Repository workflows select `flow_id` instead.

<!-- BEGIN GENERATED: managed-pr-context-action-mapping -->

| Input                | Accepted values      | Default | Scope                                  | Description                                    |
| -------------------- | -------------------- | ------- | -------------------------------------- | ---------------------------------------------- |
| `managed_pr_context` | `diff`, `repository` | `diff`  | Managed PR `mention` and `review` only | Managed PR review context: diff or repository. |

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

The host materializes an exact read-only head snapshot. The main agent uses native list, read, and search tools, submits one `reply` item through `submit_result`, and cannot write files or call an arbitrary MCP server. The host replies to the original Issue, PR conversation, or inline review thread after validating the result and, for PRs, rechecking freshness.

### `pr-review`

The host materializes read-only head and diff scopes. `base` is supported by the compiler and can be added to the flow when needed. The main agent may delegate test-coverage analysis to the registered native subagent. Results use `pr-review-report@1`, with one summary and zero or more line-anchored findings.

### Result handoff

The task-level result broker runs in the host and keeps the draft in memory. `submit_result` validates one item and returns a `resultId`. `update_result` replaces or withdraws an item by that ID. `requestId` provides idempotency. After the CLI exits, the host performs the full-result validation and locks the draft. If a required item is missing and the backend has a verified resumable session, the host permits one resume turn against the same draft and deadline. The final CLI text is never the publication payload.

### File boundary

Bubblewrap exposes only the task directories selected by the flow. The host checkout, GitHub token, diagnostics, and other task roots remain outside the sandbox. Target repository agent and MCP configuration is removed from the snapshot before host-owned resources are installed. Codex list, read, and search use the host-owned workspace MCP rather than `exec_command`.

Workspace `Read` is a UTF-8 text-only subset with `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is not part of this Action contract and is tracked by Issue #71.

## Outputs and side effects

The Action exposes normalized `flow_id`, `result_status`, `publication_status`, `conclusion`, `backend`, `run_status`, execution artifacts, diagnostics, and task branch outputs. Declarative flows are read-only and only the host publishes replies or `COMMENT` reviews.

## Rollout\n\nThe v1 declarative flows pass local deterministic tests. Hosted acceptance for all three backends, result MCP resume, Bubblewrap scopes, comment targets, and PR review publication is pending. Local fixtures and Windows CLI probes are not hosted acceptance.\n\nSee [Configuration](../guides/configuration.md) and [Security](../security.md).
