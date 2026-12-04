# Reusable agent run

[Workflow YAML](../../.github/workflows/agent-run.yml) · [Caller template](../../examples/agent-run.yml)

## Trigger and permissions

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters                    |
| --------------- | -------------- | -------------------------- |
| `workflow_call` | —              | Reusable workflow contract |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                      | Runner                  | Needs | Declared permissions                          | Condition / reusable call |
| ------------------------ | ----------------------- | ----- | --------------------------------------------- | ------------------------- |
| `agent-run`<br>Agent run | `ubuntu-24.04-firewall` | —     | `contents`: `read`<br>`pull-requests`: `read` | —                         |

**Action calls**

| Job / step                                             | Action reference                                                                 | Declared condition                            |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- | --------------------------------------------- |
| `agent-run` / Checkout the calling repository          | `actions/checkout@v6`                                                            | —                                             |
| `agent-run` / `claude`<br>Run the Claude backend       | `cityofstars-UniApp/claude-code-action@5903615d1eb8d66a1cd87c323fc8909baf42f9df` | `steps.select.outputs.backend == 'claude'`    |
| `agent-run` / `codex`<br>Run the Codex backend         | `cityofstars-UniApp/claude-code-action@5903615d1eb8d66a1cd87c323fc8909baf42f9df` | `steps.select.outputs.backend == 'codex'`     |
| `agent-run` / `codebuddy`<br>Run the CodeBuddy backend | `cityofstars-UniApp/claude-code-action@5903615d1eb8d66a1cd87c323fc8909baf42f9df` | `steps.select.outputs.backend == 'codebuddy'` |

<!-- END GENERATED: workflow-jobs -->

The caller owns the event that reaches `workflow_call`. The host checks any associated PR for a same-repository head, requires the actor to have write, maintain, or admin access, and stops unresolved checks before checkout. The calling repository supplies the enforced egress policy. [Security](../security.md#workflow-and-runner-protections)

## Execution flow

1. Require a nonempty `prompt`. Choose an explicit `agent_backend` unless it is empty or `repository-default`. Then use the caller's `vars.AGENT_BACKEND`, followed by `repository_default_backend`, and finally `codex`. A selected backend must be `claude`, `codex`, or `codebuddy`.
2. Check out the calling repository at depth 1 with credential persistence disabled.
3. Run the selected literal backend step. All three steps pin the same root Action revision shown in the generated Action-call table above. Codex and CodeBuddy set `managed_cli: "true"` and use a read-only snapshot. Claude uses `--permission-mode auto` in both modes and uses the managed read-only workspace when its gateway is enabled. Hosted acceptance is pending.

## Workflow call contract

<!-- BEGIN GENERATED: workflow-call-contract -->

Generated from `on.workflow_call`.

### Inputs

| Input                        | Type      | Required | Default                | Description                                                                                                                                    |
| ---------------------------- | --------- | -------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_backend`              | `string`  | No       | `"repository-default"` | Backend for this run: 'repository-default', 'claude', 'codex' or 'codebuddy'. Empty means 'repository-default'.                                |
| `prompt`                     | `string`  | Yes      | —                      | Task text for the agent. It travels as an input, never as shell text.                                                                          |
| `repository_default_backend` | `string`  | No       | `""`                   | The calling repository's default backend, normally its AGENT_BACKEND variable. Empty means 'codex'.                                            |
| `agent_config`               | `string`  | No       | `""`                   | Legacy compatibility input. Managed codex and codebuddy use the engine-pinned fixed config, so any non-empty value is rejected.                |
| `install_policy`             | `string`  | No       | `"auto"`               | Managed backend installation policy: 'auto' or 'managed'. Other values are rejected.                                                           |
| `agent_args`                 | `string`  | No       | `"[]"`                 | Legacy compatibility input. Managed codex and codebuddy accept only an empty array; arbitrary arguments are rejected.                          |
| `timeout_seconds`            | `string`  | No       | `""`                   | Run deadline in seconds for the backend contract. Empty keeps the action's timing.                                                             |
| `claude_model`               | `string`  | No       | `""`                   | Claude model ID. Empty keeps the action's default. A model older than 4.6 fails the run, because Claude Code would leave auto permission mode. |
| `claude_gateway_enabled`     | `boolean` | No       | `false`                | Use the managed Claude gateway profile.                                                                                                        |
| `claude_gateway_main_model`  | `string`  | No       | `""`                   | Exact Allin model ID. Required when the managed Claude gateway is enabled.                                                                     |
| `codex_model`                | `string`  | No       | `""`                   | Codex model ID. Empty keeps the action's default.                                                                                              |
| `codex_gateway_enabled`      | `boolean` | No       | `false`                | Use the Action version's managed Codex Responses gateway profile.                                                                              |
| `codebuddy_model`            | `string`  | No       | `""`                   | CodeBuddy model ID. Empty keeps the action's default.                                                                                          |
| `claude_cli_path`            | `string`  | No       | `""`                   | Absolute path to a Claude Code executable on the runner. Empty uses the action's installer.                                                    |
| `codex_cli_path`             | `string`  | No       | `""`                   | Legacy compatibility input. Managed Codex uses the engine-pinned CLI, so any non-empty value is rejected.                                      |
| `codebuddy_cli_path`         | `string`  | No       | `""`                   | Legacy compatibility input. Managed CodeBuddy uses the engine-pinned CLI, so any non-empty value is rejected.                                  |
| `claude_cli_version`         | `string`  | No       | `""`                   | Unsupported for the Claude backend, which pins an executable path instead of a version; a non-empty value fails the run.                       |
| `codex_cli_version`          | `string`  | No       | `""`                   | Legacy compatibility input. Managed Codex uses the engine-pinned version, so any non-empty value is rejected.                                  |
| `codebuddy_cli_version`      | `string`  | No       | `""`                   | Legacy compatibility input. Managed CodeBuddy uses the engine-pinned version, so any non-empty value is rejected.                              |

### Secrets

| Secret                    | Required | Description                                                                                           |
| ------------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `anthropic_api_key`       | No       | Anthropic API key for the Claude backend, the same interface as the action's anthropic_api_key input. |
| `claude_code_oauth_token` | No       | Claude Code OAuth token for the Claude backend, as an alternative to anthropic_api_key.               |
| `claude_main_api_key`     | No       | Upstream API key for the managed Claude gateway's main model.                                         |
| `claude_subagent_api_key` | No       | Upstream API key for the managed Claude gateway's subagent model.                                     |
| `codex_api_key`           | No       | Codex API key for the codex_api_key Action input.                                                     |
| `codex_main_api_key`      | No       | Upstream API key for the managed Codex gateway's main model.                                          |
| `codex_subagent_api_key`  | No       | Upstream API key for the managed Codex gateway's subagent model.                                      |
| `codebuddy_api_key`       | No       | CodeBuddy API key for the codebuddy_api_key Action input.                                             |

### Outputs

| Output        | Description                                                                                                    | Value                                       |
| ------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `backend`     | Backend the run selected: 'claude', 'codex' or 'codebuddy'.                                                    | `${{ jobs.agent-run.outputs.backend }}`     |
| `conclusion`  | Conclusion of the selected backend's step: 'success' or 'failure'.                                             | `${{ jobs.agent-run.outputs.conclusion }}`  |
| `run_status`  | Normalized run status when the backend contract reports one: 'success', 'failure', 'cancelled' or 'timed_out'. | `${{ jobs.agent-run.outputs.run_status }}`  |
| `session_id`  | Session ID for the run, when the backend reports one.                                                          | `${{ jobs.agent-run.outputs.session_id }}`  |
| `branch_name` | Branch the run created, when it created one.                                                                   | `${{ jobs.agent-run.outputs.branch_name }}` |

<!-- END GENERATED: workflow-call-contract -->

The generated input descriptions and defaults are normative. Model inputs are passed as Action `model` values except for gateway-off Claude, which receives `ANTHROPIC_MODEL`. The managed selector rejects arbitrary `agent_config` and `agent_args`, and pin-mode CLI path or version overrides are not accepted for Codex or CodeBuddy.

## Credential routing

The root Action uses the caller job's built-in GitHub token; there is no GitHub token Secret. Model credentials are mapped separately:

| Caller secret(s)                                 | Recipient                     |
| ------------------------------------------------ | ----------------------------- |
| `anthropic_api_key` or `claude_code_oauth_token` | Gateway-off Claude step       |
| `claude_main_api_key`, `claude_subagent_api_key` | Gateway-enabled Claude step   |
| `codex_api_key`                                  | Standard Codex authentication |
| `codex_main_api_key`, `codex_subagent_api_key`   | Gateway-enabled Codex step    |
| `codebuddy_api_key`                              | CodeBuddy step                |

## Results and caller pin

The generated outputs are scalar values supplied by the selected backend. Managed tasks publish a step summary and leave the caller repository and Issue comments untouched.

The template pins reusable workflow commit `52bde97cfd9cc7f0289b334d625d21720ea2d539`. It maps the optional Claude gateway separately from single-platform credentials. It does not enable the Codex gateway; callers can add its separate inputs and secrets. Callers on older revisions need to update their pin and remove any old `github_token` Secret mapping. [Verification status](../README.md#verification-status)
