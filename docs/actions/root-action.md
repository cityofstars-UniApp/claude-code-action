# Root Action

[Action metadata](../../action.yml) · [Bun entry point](../../src/entrypoints/run.ts)

The root Action is the only public Agent Action in this repository. It runs a fixed managed CLI for Claude, Codex, or CodeBuddy and publishes normalized results.

## Inputs

| Input group                                                                                                           | Behavior                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `flow_id`, `publication_concurrency_key`, `agent_backend`, `diagnostic_mode`, `timeout_seconds`, `max_parallel_nodes` | Select the declarative flow, publication lease, backend, diagnostics, shared deadline, and bounded node concurrency. |
| `codex_main_model`, `codex_subagent_model`, `codex_main_api_key`, `codex_subagent_api_key`                            | Codex role model references and credentials.                                                                         |
| `claude_main_model`, `claude_subagent_model`, `claude_main_api_key`, `claude_subagent_api_key`                        | Claude role model references and credentials.                                                                        |
| `model`, `codebuddy_api_key`, `codebuddy_internet_environment`                                                        | Native CodeBuddy model, credential, and network environment.                                                         |
| `trigger_phrase`, actor controls                                                                                      | Apply the leading comment trigger and owner-only repository checks.                                                  |
| Legacy branch controls                                                                                                | Compatibility-only pre-flow inputs; unused by declarative flows.                                                     |

`flow_id` accepts `comment`, `pr-review`, `implement`, and `implement-pr`. `agent_backend` defaults to `codex`. Host GitHub operations use the current job's built-in token. Write flows require an authorized Issue comment and an enabled `write_policy`.

`max_parallel_nodes` accepts an integer from `1` to `8` and defaults to `1`. Workflows normally map it from repository variable `AGENT_MAX_PARALLEL_NODES`; `1` preserves serial execution.

`publication_concurrency_key` is required for `pr-review` publication. The reviewed workflow must derive the same repository/PR/trigger key in both job-level `concurrency.group` and this Action input; the action does not introspect GitHub's concurrency configuration. A missing, invalid, or mismatched key fails closed before any GitHub review write.

`managed_pr` and `managed_pr_context` have been removed. Current PR scope comes only from `config/flows/pr-review.yml`; passing either legacy input now fails explicitly.

The repository workflows set `flow_id` to `comment` for ordinary `@agent` Issue and PR comments, and to `pr-review` for successful CI reviews for the initial PR opening and explicit `@agent review-pr` commands. The self-repository review workflow pins accepted runtime merge `1825af7fc22d099aed875ce4c423eedd80b24762`; reusable workflows and callers use reviewed full-commit pins. `prompt` remains only for compatibility with the existing pinned caller and is rejected by the current event-routed runtime. Actor authorization is an internal invariant. The first composite step requires GitHub actor ID `147187107` and requires the triggering actor to match the initial actor before any setup or secret exposure. Other users, bots, GitHub Apps, and reruns by another actor fail closed.

<!-- BEGIN GENERATED: diagnostic-action-mapping -->

| Direction | Name              | Default   | Runtime metadata                                | Description                                                |
| --------- | ----------------- | --------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Input     | `diagnostic_mode` | `summary` | Workflow value mapped to the root Action input. | Managed diagnostic capture: summary or full.               |
| Output    | `diagnostic_dir`  | -         | `${{ steps.run.outputs.diagnostic_dir }}`       | Directory containing bounded, redacted runner diagnostics. |

<!-- END GENERATED: diagnostic-action-mapping -->

## Declarative flows

`comment` and `pr-review` are the only versioned host-owned v2 configurations. A GitHub workflow chooses the trigger and `flow_id`; callers cannot provide workflow YAML, arbitrary MCP paths, unknown flow IDs, or a per-node backend/model route. The selected YAML controls the declarative node graph, scope, prompts, skills, named outputs, transform handlers, and publisher. Repository settings continue to select one run-level backend/model route for every node.

### `comment`

The host materializes an exact read-only head snapshot. Codex uses the host-owned workspace MCP for `Glob`, `Read`, and `Grep`; Claude and CodeBuddy use their native `Glob`, `Read`, and `Grep` tools. Every backend submits one `reply` item through the result MCP and cannot write files or call an arbitrary MCP server. The host replies to the original Issue, PR conversation, or inline review thread after validating the result and, for PRs, rechecking freshness.

### `pr-review`

The host materializes read-only head and diff scopes for one immutable PR snapshot. A Router selects zero or more of the seven registered specialists; each selected specialist runs as a separate read-only managed node with its own Result MCP socket, draft, contract, authorizer, HOME, temporary directory, and diagnostics. The Normalizer validates and deduplicates `review-candidates@1` outputs, the Judge may only adjudicate existing candidates, and the report compiler produces `pr-review-report@1` before the publisher creates one freshness-checked `COMMENT` review.

Specialists submit `review-candidates@1`; the Host validates paths and RIGHT-side diff lines, deduplicates candidates, and writes bounded StageArtifacts under `/agent/context`. The Judge reads `manifest.json` and candidate files itself, emits `review-judge-report@1`, and may only adjudicate existing candidates. The Host maps accepted candidates to the existing `pr-review-report@1` contract and publishes one freshness-checked `COMMENT` review. Native subagents are not used for orchestration in this flow.

### Result handoff

The task-level result broker runs in the host and keeps the draft in memory. `submit_result` validates one item and returns a `resultId`. `update_result` replaces or withdraws an item by that ID. `requestId` provides idempotency. After the CLI exits, the host performs the full-result validation and locks the draft. If a required item is missing and the backend has a verified resumable session, the host permits one resume turn against the same draft and deadline. The final CLI text is never the publication payload.

### File boundary

Bubblewrap exposes only the task directories selected by the flow. The host checkout, GitHub token, diagnostics, and other task roots remain outside the sandbox. Target repository agent and MCP configuration is removed from the snapshot before host-owned resources are installed. Codex list, read, and search use the host-owned workspace MCP rather than `exec_command`.

Workspace `Read` is a UTF-8 text-only subset with `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is not part of this Action contract and is tracked by Issue #71.

## Outputs and side effects

The Action exposes normalized `flow_id`, `result_status`, `publication_status`, `conclusion`, `backend`, `run_status`, execution artifacts, and diagnostics. The write flows populate `branch_name` and `commit_sha` after branch delivery. `implement-pr` also populates `pr_number` and `pr_url` after draft PR delivery. A successful no-change run sets `publication_status=no-change` and leaves all four delivery fields empty.

## Rollout

Deterministic local and Linux checks cover the v2 declarative graphs, Result MCP behavior, scope plans, Context materialization, publication idempotency, diagnostics, and Bubblewrap multi-mount handling. The historical record covers Codex-hosted review before the opening-marker requirement, idempotency and stale-head behavior, diagnostics, CodeBuddy hosted explicit review and WSL execution, and Claude unit and integration coverage. [Hosted acceptance: Issue #101](../guides/hosted-acceptance-issue-101.md)

See [Configuration](../guides/configuration.md) and [Security](../security.md).
