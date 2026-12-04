# Root Action

[Action metadata](../../action.yml) · [Bun entry point](../../src/entrypoints/run.ts)

Call this as a workflow step with `uses: cityofstars-UniApp/claude-code-action@<reviewed-commit>`, or use `./` after checking out this repository's Action sources. The workflow owns the event subscriptions and job permissions. The composite runs a Bun entry point that imports TypeScript from `base-action/` directly.

## Inputs and runtime mapping

GitHub operations use the current job's `${{ github.token }}`. The Action passes it to the runtime as `DEFAULT_WORKFLOW_TOKEN`; it is not an Action input or output. The calling job controls access with `permissions:`. Model authentication is separate.

| Action input                                                                         | Default             | Behavior                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_backend`, `managed_cli`                                                       | `claude`, `"false"` | Mapped to `INPUT_AGENT_BACKEND` and `INPUT_MANAGED_CLI`. The direct Action accepts `cc` as an alias for Claude. The hosted managed paths select Codex or CodeBuddy with `managed_cli: "true"`. |
| `trigger_phrase`, `prompt`                                                           | `@claude`, empty    | Tag mode takes task context from the GitHub event. An explicit prompt uses agent mode unless `track_progress` selects the contextual tag path on a supported event.                            |
| `model`                                                                              | Empty               | Maps to `INPUT_MODEL`. A managed CLI gets `--model` when the model is supplied or selected by the gateway.                                                                                     |
| `install_policy`, `timeout_seconds`                                                  | `auto`, empty       | Maps to `INPUT_INSTALL_POLICY` and `INPUT_TIMEOUT_SECONDS`. The managed engine installs its pin and uses 1,800 seconds by default.                                                             |
| `codex_gateway_enabled`                                                              | `"false"`           | Maps to `INPUT_CODEX_GATEWAY_ENABLED`. `"true"` selects the versioned profile for managed Codex.                                                                                               |
| `codex_api_key`, `codex_main_api_key`, `codex_subagent_api_key`, `codebuddy_api_key` | Empty               | Exposed to the execution step under the matching uppercase name for the selected backend and credential mode.                                                                                  |
| `claude_args`, `settings`, and provider inputs                                       | See metadata        | Configure the Claude compatibility path. `claude_args` maps to `INPUT_CLAUDE_ARGS`.                                                                                                            |

Managed runs derive the workspace and profile from the task. Leave `agent_config`, `agent_version`, `path_to_agent_executable`, `working_directory`, `resume_session`, and `output_schema_file` empty. Use `agent_args: "[]"`, `execution_format: auto`, and `capture_native_output: "false"`. See the [backend references](../base-action/backend/README.md) for CLI invocation and credential boundaries.

### Managed PR modes

Set `managed_pr: mention` for PR conversation comments, inline review comments, and submitted reviews that include the configured `trigger_phrase`. Set `managed_pr: review` for automatic review on `pull_request.opened` and leave `prompt` empty. Both modes select managed execution for a same-repository PR. The repository workflows also pass `managed_cli: "true"`.

The Action host fetches bounded PR context and the diff through GitHub and gives the CLI a review prompt in an isolated empty workspace. The host keeps the GitHub job token and validates the report against the captured diff and current PR state before publishing the response. Publication can include right-side inline findings on changed lines. Managed PR jobs need `contents: read` and `pull-requests: write`. [PR mention workflow](../workflows/claude.md) · [Automatic review workflow](../workflows/claude-review.md)

Managed Claude requires `claude_gateway_enabled: "true"`, an explicit `claude_gateway_main_model`, and the pair `claude_main_api_key` and `claude_subagent_api_key`. The loopback Messages gateway routes the configured main model to Allin AI and `deepseek-v4.1-flash` to OpenCode Go. The host keeps both upstream keys and supplies a per-run loopback token to the CLI. Keep `--permission-mode auto` in the workflow. [Verification status](../README.md#verification-status)

### GitHub and Claude compatibility inputs

| Input group                                                                                  | Defaults and use                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assignee_trigger`, `label_trigger`, `track_progress`                                        | No assignee, label `claude`, and progress tracking off. Set them to opt into the corresponding tag triggers or contextual progress tracking.                                           |
| `base_branch`, `branch_prefix`, `branch_name_template`                                       | Uses the event or repository base, prefix `claude/`, and the built-in naming strategy.                                                                                                 |
| `allowed_bots`, `allowed_non_write_users`, `allow_fork_prs`, `restrict_untrusted_prs`        | The bot list is empty; non-empty `allowed_non_write_users` is rejected. Fork runs are off and untrusted PR restrictions are on. See the [access rules](../security.md#access-control). |
| `include_comments_by_actor`, `exclude_comments_by_actor`                                     | Empty filters.                                                                                                                                                                         |
| `anthropic_api_key`, `claude_code_oauth_token`                                               | Select the direct Claude API key or OAuth credential. Gateway runs use their separate managed keys.                                                                                    |
| `use_bedrock`, `use_vertex`, `use_foundry`                                                   | Each cloud route defaults to `"false"`.                                                                                                                                                |
| `use_sticky_comment`, `classify_inline_comments`, `include_fix_links`                        | Sticky comment off, classification and fix links on.                                                                                                                                   |
| `use_commit_signing`, `ssh_signing_key`, `bot_id`, `bot_name`                                | API signing off, empty SSH key, and the default Claude bot identity. See [commit signing](../security.md#commit-signing).                                                              |
| `path_to_claude_code_executable`, `path_to_bun_executable`, `plugins`, `plugin_marketplaces` | Empty by default. Supply runner executable paths or newline-separated plugin and marketplace lists as needed.                                                                          |
| `display_report`, `show_full_output`                                                         | Both off by default. See [Security](../security.md) for full-output handling.                                                                                                          |

## Outputs and side effects

| Output                                                                  | Meaning                                                                      |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `conclusion`                                                            | Action conclusion                                                            |
| `backend`, `run_status`, `session_id`                                   | Selected backend and normalized status or provider session ID when available |
| `branch_name`                                                           | Branch for the run when one is reported                                      |
| `execution_file`, `result_file`, `events_file`, `native_execution_file` | Runner-local files produced by the selected execution path                   |
| `structured_output`                                                     | Inline JSON when the supported Claude structured-output path returns it      |

The Action handles actor and event validation, tracking comments where applicable, and the step summary. Managed Issue runs publish a task branch after successful runs with changes. Managed explicit tasks run from a read-only snapshot and report the result. The cleanup step removes the SSH signing key when one was configured. [Security](../security.md#backend-paths-and-trust-boundaries)
