# Root Action

[Action metadata](../../action.yml) · [Bun entry point](../../src/entrypoints/run.ts)

Call this as a workflow step with `uses: cityofstars-UniApp/claude-code-action@<reviewed-commit>`, or use `./` after checking out this repository. The composite runs a Bun entry point that imports TypeScript from `base-action/` directly.

## Inputs and runtime mapping

GitHub operations use the current job's `github.token`. The Action passes it to the runtime as `DEFAULT_WORKFLOW_TOKEN`; it is not an Action input or output. The calling job controls access with `permissions:`.

| Action input                                         | Default             | Behavior                                                                                                                           |
| ---------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `agent_backend`, `managed_cli`                       | `claude`, `"false"` | Select the backend and the trusted managed contract. `cc` is a Claude alias. Managed workflows set `managed_cli: "true"`.          |
| `trigger_phrase`, `prompt`                           | `@claude`, empty    | Tag mode takes task context from the GitHub event. An explicit prompt uses agent mode unless a contextual path is selected.        |
| `codex_main_model`, `codex_subagent_model`           | Empty               | Strict `provider/model` references for managed Codex. Both main and subagent are required.                                         |
| `claude_main_model`, `claude_subagent_model`         | Empty               | Strict `provider/model` references for managed Claude. Both main and subagent are required.                                        |
| `codex_main_api_key`, `codex_subagent_api_key`       | Empty               | Codex role credentials. The subagent key may be empty when it shares the main provider and key. Different providers require both.  |
| `claude_main_api_key`, `claude_subagent_api_key`     | Empty               | Claude role credentials with the same reuse and gateway rules.                                                                     |
| `model`                                              | Empty               | Native model override for legacy and CodeBuddy paths. For managed Codex or Claude it must match the selected main native model ID. |
| `install_policy`, `timeout_seconds`                  | `auto`, empty       | Managed install policy and run deadline. The managed engine installs its fixed CLI and uses 1,800 seconds by default.              |
| `codebuddy_api_key`                                  | Empty               | Native CodeBuddy API key.                                                                                                          |
| `claude_args`, `settings`, and cloud-provider inputs | See metadata        | Configure the direct Claude compatibility path. Managed workflows pass `--permission-mode auto` in `claude_args`.                  |

The Action reads the versioned [model catalog](../../src/providers/model-catalog.json) for provider endpoints, protocol support, model IDs, and Codex model metadata. It derives one of three routes:

- Single model: one catalog model, no gateway.
- Direct dual model: two models on one provider with the same effective role key, no gateway, when the provider requires no custom per-request header.
- Gateway: different providers, different same-provider role keys, or a provider such as OpenCode that requires a session header.

There is no gateway flag. Missing or incompatible role credentials fail before the model request.

Managed runs derive the workspace and profile from the task. Leave `agent_config`, `working_directory`, `resume_session`, and `output_schema_file` empty. Use `agent_args: "[]"`, `execution_format: auto`, and `capture_native_output: "false"`.

### Managed diagnostics

`diagnostic_mode` selects bounded host-side diagnostics. The table below is generated from this Action contract; the upload owner is the calling workflow.

<!-- BEGIN GENERATED: diagnostic-action-mapping -->

| Direction | Name              | Default   | Runtime metadata                                | Description                                                                                                         |
| --------- | ----------------- | --------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Input     | `diagnostic_mode` | `summary` | Workflow value mapped to the root Action input. | Managed diagnostic capture: 'summary' for commands and bounded output tails, or 'full' to also retain native JSONL. |
| Output    | `diagnostic_dir`  | -         | `${{ steps.run.outputs.diagnostic_dir }}`       | Directory containing bounded, redacted runner diagnostics for managed execution                                     |

<!-- END GENERATED: diagnostic-action-mapping -->

### Managed PR modes

Set `managed_pr: mention` for PR conversation comments, inline review comments, and submitted reviews that contain `@agent`. Set `managed_pr: review` for automatic review on `pull_request.opened`. Both modes use the selected managed backend and a same-repository PR.

The host fetches bounded PR context and the diff through GitHub, gives the CLI an isolated empty workspace, and keeps the GitHub token. It validates the report against the captured diff and rechecks the PR head before publishing. The host can publish a reply or a `COMMENT` review with right-side findings on changed lines. Managed PR jobs need `contents: read` and `pull-requests: write`.

Claude managed PRs use the same role-model path as Codex. There is no separate Claude gateway enable flag. Keep `--permission-mode auto` in the workflow. [PR mention workflow](../workflows/claude.md) · [Automatic review workflow](../workflows/claude-review.md)

### GitHub and Claude compatibility inputs

| Input group                                                                           | Defaults and use                                                                                                                                                                   |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assignee_trigger`, `label_trigger`, `track_progress`                                 | No assignee, label `claude`, and progress tracking off. Set them to opt into the corresponding tag triggers or contextual progress tracking.                                       |
| `base_branch`, `branch_prefix`, `branch_name_template`                                | Uses the event or repository base, prefix `claude/`, and the built-in naming strategy.                                                                                             |
| `allowed_bots`, `allowed_non_write_users`, `allow_fork_prs`, `restrict_untrusted_prs` | The bot list is empty; non-empty `allowed_non_write_users` is rejected. Fork runs are off and untrusted PR restrictions are on. See [access rules](../security.md#access-control). |
| `include_comments_by_actor`, `exclude_comments_by_actor`                              | Empty filters.                                                                                                                                                                     |
| `anthropic_api_key`, `claude_code_oauth_token`                                        | Select the direct Claude compatibility credential. Managed role-model runs use the role keys.                                                                                      |
| `use_bedrock`, `use_vertex`, `use_foundry`                                            | Each cloud route defaults to `"false"`.                                                                                                                                            |
| `use_sticky_comment`, `classify_inline_comments`, `include_fix_links`                 | Sticky comment off, classification and fix links on.                                                                                                                               |
| `use_commit_signing`, `ssh_signing_key`, `bot_id`, `bot_name`                         | API signing off, empty SSH key, and the default Claude bot identity. See [commit signing](../security.md#commit-signing).                                                          |
| `display_report`, `show_full_output`                                                  | Both off by default. See [Security](../security.md) for full-output handling.                                                                                                      |

## Outputs and side effects

| Output                                                                  | Meaning                                                                      |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `conclusion`                                                            | Action conclusion                                                            |
| `backend`, `run_status`, `session_id`                                   | Selected backend and normalized status or provider session ID when available |
| `branch_name`                                                           | Branch for the run when one is reported                                      |
| `execution_file`, `result_file`, `events_file`, `native_execution_file` | Runner-local files produced by the selected execution path                   |
| `structured_output`                                                     | Inline JSON when the supported Claude structured-output path returns it      |

The Action handles actor and event validation, tracking comments where applicable, and the step summary. Managed Issue runs publish a task branch after successful runs with changes. Managed explicit tasks run from a read-only snapshot and report the result. The cleanup step removes the SSH signing key when one was configured. [Security](../security.md#backend-paths-and-trust-boundaries)
