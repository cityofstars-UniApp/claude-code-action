# Root Action

[Action metadata](../../action.yml) · [Bun entry point](../../src/entrypoints/run.ts)

The root Action is the only public Agent Action in this repository. It runs a fixed managed CLI for Codex or CodeBuddy and publishes normalized results.

## Inputs

| Input group                                                                                                           | Behavior                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `flow_id`, `publication_concurrency_key`, `agent_backend`, `diagnostic_mode`, `timeout_seconds`, `max_parallel_nodes` | Select the declarative flow, publication lease, backend, diagnostics, shared deadline, and bounded node concurrency. |
| `codex_main_model`, `codex_subagent_model`, `codex_main_api_key`, `codex_subagent_api_key`                            | Codex role model references and credentials.                                                                         |
| `model`, `codebuddy_api_key`, `codebuddy_internet_environment`                                                        | Native CodeBuddy model, credential, and network environment.                                                         |
| `trigger_phrase`, actor controls                                                                                      | Apply the leading comment trigger and owner-only repository checks.                                                  |
| Legacy branch controls                                                                                                | Compatibility-only pre-flow inputs; unused by declarative flows.                                                     |

`flow_id` accepts `comment`, `pr-review`, `implement`, and `implement-pr`. `agent_backend` defaults to `codex`. Host GitHub operations use the current job's built-in token. Write flows require an authorized Issue comment and an enabled `write_policy`.

`max_parallel_nodes` accepts an integer from `1` to `8` and defaults to `1`. Workflows normally map it from repository variable `AGENT_MAX_PARALLEL_NODES`; `1` preserves serial execution.

`publication_concurrency_key` is required for `pr-review` publication. The reviewed workflow must derive the same repository/PR/trigger key in both job-level `concurrency.group` and this Action input; the action does not introspect GitHub's concurrency configuration. A missing, invalid, or mismatched key fails closed before any GitHub review write.

`managed_pr` and `managed_pr_context` have been removed. Current PR scope comes only from `config/flows/pr-review.yml`; passing either legacy input now fails explicitly.

The repository workflows set `flow_id` to `comment` for ordinary `@agent` Issue and PR comments, and to `pr-review` for successful CI reviews for the initial PR opening and explicit `@agent review-pr` commands. Shared workflows run this Action from their own revision. External callers pin the shared workflows to reviewed full commits. `prompt` remains only for legacy compatibility and is rejected by the current event-routed runtime. Actor authorization is an internal invariant. The first composite step requires GitHub actor ID `147187107` and requires the triggering actor to match the initial actor before any setup or secret exposure. Other users, bots, GitHub Apps, and reruns by another actor fail closed.

<!-- BEGIN GENERATED: diagnostic-action-mapping -->

| Direction | Name              | Default   | Runtime metadata                                | Description                                                |
| --------- | ----------------- | --------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Input     | `diagnostic_mode` | `summary` | Workflow value mapped to the root Action input. | Managed diagnostic capture: summary or full.               |
| Output    | `diagnostic_dir`  | -         | `${{ steps.run.outputs.diagnostic_dir }}`       | Directory containing bounded, redacted runner diagnostics. |

<!-- END GENERATED: diagnostic-action-mapping -->

## Declarative flows

The Host compiles the [four registered v2 flows](../workflows/prompt-assembly/README.md). A GitHub workflow chooses the trigger and `flow_id`; callers cannot provide workflow YAML, arbitrary MCP paths, unknown flow IDs, or a per-node backend/model route. The selected YAML controls the declarative node graph, scope, prompts, skills, named outputs, transform handlers, and publisher. Repository settings continue to select one run-level backend/model route for every node.

### `comment`

The host materializes an exact read-only head snapshot. Codex uses the host-owned workspace MCP for `Glob`, `Read`, and `Grep`; CodeBuddy uses native `Glob`, `Read`, and `Grep` tools. Every backend submits one `reply` item through the result MCP and cannot write files or call an arbitrary MCP server. The host replies to the original Issue or PR conversation after validating the result and, for PRs, rechecking freshness.

### `pr-review`

The host materializes read-only head and diff scopes for one immutable PR snapshot. A Router selects zero or more of the seven registered specialists; each selected specialist runs as a separate read-only managed node with its own Result MCP socket, draft, contract, authorizer, HOME, temporary directory, and diagnostics. The Normalizer validates and deduplicates `review-candidates@1` outputs, the Judge may only adjudicate existing candidates, and the report compiler produces `pr-review-report@1` before the publisher creates one freshness-checked `COMMENT` review.

Each Specialist submits a separate summary and one item per finding. The Host materializes named outputs and keeps its manifest private. The Judge receives only the declared Router selection and normalized candidate files under `/agent/context/nodes/`. See the [PR review graph](../workflows/prompt-assembly/pr-review.md).

### `implement` and `implement-pr`

Both require a frozen, authorized plan. The Agent commits locally and submits one untagged object. The Host checks the worktree before finalizing. [Branch delivery](../workflows/prompt-assembly/implement.md) accepts an empty object. [Draft PR delivery](../workflows/prompt-assembly/implement-pr.md) requires a title and body when commits changed the base.

### Result handoff

The per-attempt result broker runs in the host and keeps the draft in memory. `submit_result` validates one item and returns a `resultId`. `update_result` replaces or withdraws an item by that ID. `requestId` provides idempotency. After the CLI exits, the host performs the full-result validation and locks the draft. Configured missing results, invalid results and uncommitted changes share [one correction budget](../design/workflow/resume-prompts.md) in the same verified session, draft and deadline. The final CLI text is never the publication payload.

### File boundary

Bubblewrap exposes only the task directories selected by the flow. The host checkout, GitHub token, diagnostics, and other task roots remain outside the sandbox. Target repository agent and MCP configuration is removed from the snapshot before host-owned resources are installed. Codex list, read, and search use the host-owned workspace MCP rather than `exec_command`.

Workspace `Read` is a UTF-8 text-only subset with `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is not part of this Action contract and is tracked by Issue #71.

The generated Action mapping above reflects metadata descriptions. [Full sessions](../base-action/diagnostics.md#reading-full-sessions) can retain sensitive content, including prompts and echoed secrets.

## Outputs and side effects

The Action exposes normalized `flow_id`, `result_status`, `publication_status`, `conclusion`, `backend`, `run_status`, execution artifacts, and diagnostics. The write flows populate `branch_name` and `commit_sha` after branch delivery. `implement-pr` also populates `pr_number` and `pr_url` after draft PR delivery. A successful no-change run sets `publication_status=no-change` and leaves all four delivery fields empty.

## Rollout

Deterministic local and Linux checks cover the v2 declarative graphs, Result MCP behavior, scope plans, Context materialization, publication idempotency, diagnostics, and Bubblewrap multi-mount handling. The historical record covers Codex-hosted review before the opening-marker requirement, idempotency and stale-head behavior, diagnostics, CodeBuddy hosted explicit review and WSL execution,. [Hosted acceptance: Issue #101](../guides/hosted-acceptance-issue-101.md)

See [Configuration](../guides/configuration.md) and [Security](../security.md).
