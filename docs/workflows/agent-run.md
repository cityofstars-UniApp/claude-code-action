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

| Job                      | Runner                  | Needs | Declared permissions                          | Condition / reusable call                                                       |
| ------------------------ | ----------------------- | ----- | --------------------------------------------- | ------------------------------------------------------------------------------- |
| `agent-run`<br>Agent run | `ubuntu-24.04-firewall` | —     | `contents`: `read`<br>`pull-requests`: `read` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor` |

**Action calls**

| Job / step                                             | Action reference                                                                 | Declared condition                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `agent-run` / Checkout the calling repository          | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`                      | —                                                      |
| `agent-run` / `claude`<br>Run the Claude backend       | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.backend == 'claude'`             |
| `agent-run` / `codex`<br>Run the Codex backend         | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.backend == 'codex'`              |
| `agent-run` / `codebuddy`<br>Run the CodeBuddy backend | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.backend == 'codebuddy'`          |
| `agent-run` / Upload agent diagnostics                 | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

The caller owns the event that reaches `workflow_call`, but the job only continues for GitHub actor ID `147187107` (`Cityofstarso-O`) when the triggering actor matches the initial actor. Other users, bots, GitHub Apps, reruns by another actor, and associated PRs with a fork head stop before checkout. The job remains read-only and runs on `ubuntu-24.04-firewall`. The calling repository supplies the enforced egress policy. [Security](../security.md#access-control)

## Execution flow

1. Require a nonempty caller-provided `prompt` for the legacy reusable interface.
2. Choose an explicit `agent_backend` unless it is empty or `repository-default`. Resolve the repository default from `vars.AGENT_BACKEND`, then `repository_default_backend`, then `codex`. A selected backend must be `claude`, `codex`, or `codebuddy`.
3. Read only the selected backend's model settings. Codex and Claude require both main and subagent provider/model roles.
4. Check out the calling repository at depth 1 with credential persistence disabled.
5. Run the selected literal backend step from a read-only snapshot. All three Action steps pin the same full commit.

Reusable v2 activation is intentionally deferred until a post-PR #112 pin-uplift PR can update the reusable workflow, its internal Action steps, and the caller pin together. Until then, `examples/agent-run.yml` remains on the last valid legacy pair and is not evidence that the reusable path uses the v2 `comment`/`pr-review` graphs.

This reusable task contract is not a PR review entry point. It does not expose the removed `managed_pr`/`managed_pr_context` inputs, the workspace tools server, or snapshot budget controls; current declarative context is selected by the Issue/PR and automatic-review `flow_id` configurations.

The host derives direct or gateway routing from the model catalog and role credentials. A same-provider pair with a shared effective key uses the provider directly when the provider requires no custom per-request header. Different providers, different same-provider keys, or session-header providers use the loopback gateway. CodeBuddy remains native and single-model.

## Workflow call contract

<!-- BEGIN GENERATED: workflow-call-contract -->

Generated from `on.workflow_call`.

### Inputs

| Input                            | Type     | Required | Default                | Description                                                                                                     |
| -------------------------------- | -------- | -------- | ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| `agent_backend`                  | `string` | No       | `"repository-default"` | Backend for this run: 'repository-default', 'claude', 'codex' or 'codebuddy'. Empty means 'repository-default'. |
| `prompt`                         | `string` | Yes      | —                      | Task text for the agent. It travels as an input, never as shell text.                                           |
| `repository_default_backend`     | `string` | No       | `""`                   | The calling repository's default backend, normally its AGENT_BACKEND variable. Empty means 'codex'.             |
| `timeout_seconds`                | `string` | No       | `""`                   | Run deadline in seconds for the backend contract. Empty keeps the action's timing.                              |
| `claude_main_model`              | `string` | No       | `""`                   | Provider/model reference for the Claude main agent, for example allin-ai/model-id.                              |
| `claude_subagent_model`          | `string` | No       | `""`                   | Provider/model reference for Claude subagents. Required.                                                        |
| `codex_main_model`               | `string` | No       | `""`                   | Provider/model reference for the Codex main agent, for example allin-ai/gpt-6.2-sol.                            |
| `codex_subagent_model`           | `string` | No       | `""`                   | Provider/model reference for Codex subagents. Required.                                                         |
| `codebuddy_model`                | `string` | No       | `""`                   | Native CodeBuddy model ID. Empty keeps the action's default.                                                    |
| `codebuddy_internet_environment` | `string` | No       | `"internal"`           | CodeBuddy network environment. Domestic CodeBuddy uses internal.                                                |
| `diagnostic_mode`                | `string` | No       | `"summary"`            | Managed diagnostic capture: summary or full.                                                                    |

### Secrets

| Secret                    | Required | Description                                               |
| ------------------------- | -------- | --------------------------------------------------------- |
| `claude_main_api_key`     | No       | API key for the selected Claude main model provider.      |
| `claude_subagent_api_key` | No       | API key for the selected Claude subagent model provider.  |
| `codex_main_api_key`      | No       | API key for the selected Codex main model provider.       |
| `codex_subagent_api_key`  | No       | API key for the selected Codex subagent model provider.   |
| `codebuddy_api_key`       | No       | CodeBuddy API key for the codebuddy_api_key Action input. |

### Outputs

| Output        | Description                                                                                                                    | Value                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `backend`     | Backend the run selected: 'claude', 'codex' or 'codebuddy'.                                                                    | `${{ jobs.agent-run.outputs.backend }}`     |
| `conclusion`  | Conclusion of the selected backend's step: 'success' or 'failure'.                                                             | `${{ jobs.agent-run.outputs.conclusion }}`  |
| `run_status`  | Normalized run status when the backend contract reports one: 'success', 'failure', 'cancelled' or 'timed_out'.                 | `${{ jobs.agent-run.outputs.run_status }}`  |
| `session_id`  | Session ID for the run, when the backend reports one.                                                                          | `${{ jobs.agent-run.outputs.session_id }}`  |
| `branch_name` | Branch the run created, when it created one. Legacy root Action compatibility output; read-only reusable tasks leave it empty. | `${{ jobs.agent-run.outputs.branch_name }}` |

<!-- END GENERATED: workflow-call-contract -->

The generated input descriptions and defaults are normative. Codex and Claude model inputs are `provider/model` references, not arbitrary CLI model strings. The managed selector rejects arbitrary `agent_config` and `agent_args`. The legacy repository-context mode does not add a reusable workflow input or public MCP/settings surface.

## Credential routing

The root Action uses the caller job's built-in GitHub token. There is no GitHub token secret.

| Caller secret             | Recipient                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------- |
| `claude_main_api_key`     | The selected Claude main-model provider.                                                |
| `claude_subagent_api_key` | The selected Claude subagent provider. Empty reuses the main key for the same provider. |
| `codex_main_api_key`      | The selected Codex main-model provider.                                                 |
| `codex_subagent_api_key`  | The selected Codex subagent provider. Empty reuses the main key for the same provider.  |
| `codebuddy_api_key`       | Native CodeBuddy authentication.                                                        |

When the host starts a gateway, provider keys remain in the host process. The CLI receives only a temporary loopback token and a per-run credential generated by the Action.

## Results and caller pin

The workflow returns scalar backend and run status outputs. Managed tasks publish a step summary and leave the caller repository and Issue comments untouched. The generated `branch_name` output remains for root Action compatibility; a reusable read-only task does not create a branch.

The caller template currently pins the reviewed legacy reusable workflow commit `cb87d67788bfdca3adb9b3558772abff2b589f1c`; that pinned workflow imports Action runtime `72b9760b632243a805129a132894abf62246d1dc`. This pair is intentionally retained until the post-PR #112 pin-uplift PR updates the reusable workflow, its internal Action steps, and the caller together. The generated Action-call table below likewise describes that pinned legacy object. [Verification status](../README.md#verification-status)
