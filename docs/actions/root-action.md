# Root Action

[Action metadata](../../action.yml) · [Bun entry point](../../src/entrypoints/run.ts)

The root Action is the only public Agent Action in this repository. It runs a fixed managed CLI for Claude, Codex, or CodeBuddy and publishes normalized results.

## Inputs

| Input group                                                                                    | Behavior                                                                  |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `agent_backend`, `managed_pr`, `diagnostic_mode`, `timeout_seconds`                            | Select the managed backend, read-only PR mode, diagnostics, and deadline. |
| `codex_main_model`, `codex_subagent_model`, `codex_main_api_key`, `codex_subagent_api_key`     | Codex role model references and credentials.                              |
| `claude_main_model`, `claude_subagent_model`, `claude_main_api_key`, `claude_subagent_api_key` | Claude role model references and credentials.                             |
| `codebuddy_model`, `codebuddy_api_key`, `codebuddy_internet_environment`                       | Native CodeBuddy model, credential, and network environment.              |
| `prompt`, `trigger_phrase`, branch and actor controls                                          | Select the task and apply the trigger and owner-only repository checks.   |

`agent_backend` defaults to `codex`. GitHub operations use the current job's `github.token`; no GitHub credential is an Action input.

Actor authorization is an internal invariant, not an input. The first composite step requires GitHub actor ID `147187107` and requires the triggering actor to match the initial actor before any setup or secret exposure. Other users, bots, GitHub Apps, and reruns by another actor fail closed.

<!-- BEGIN GENERATED: diagnostic-action-mapping -->

| Direction | Name              | Default   | Runtime metadata                                | Description                                                |
| --------- | ----------------- | --------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Input     | `diagnostic_mode` | `summary` | Workflow value mapped to the root Action input. | Managed diagnostic capture: summary or full.               |
| Output    | `diagnostic_dir`  | -         | `${{ steps.run.outputs.diagnostic_dir }}`       | Directory containing bounded, redacted runner diagnostics. |

<!-- END GENERATED: diagnostic-action-mapping -->

## Outputs and side effects

The Action exposes normalized `conclusion`, `backend`, `run_status`, `execution_file`, `result_file`, `events_file`, `native_execution_file`, `diagnostic_dir`, and task branch outputs. Managed Issue tasks may publish a task branch after a successful run with changes. Managed PR tasks are read-only and only the host publishes replies or `COMMENT` reviews.

See [Configuration](../guides/configuration.md) and [Security](../security.md).
