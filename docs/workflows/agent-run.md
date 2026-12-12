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

| Job                                   | Runner                  | Needs | Declared permissions                                                | Condition / reusable call                                                                                                                                                                                                                       |
| ------------------------------------- | ----------------------- | ----- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-run`<br>Event-routed Agent run | `ubuntu-24.04-firewall` | —     | `contents`: `read`<br>`issues`: `write`<br>`pull-requests`: `write` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && ( (github.event_name == 'pull_request' && github.event.action == 'opened') \|\| (github.event_name == 'issue_comment' && github.event.action == 'created') )` |

**Action calls**

| Job / step                                             | Action reference                                                                 | Declared condition                                                                          |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `agent-run` / Checkout the calling repository          | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`                      | —                                                                                           |
| `agent-run` / `claude`<br>Run the Claude backend       | `cityofstars-UniApp/claude-code-action@2446890604425b151fe1c112f77602dd54af2735` | `steps.route.outputs.run == 'true' && steps.select.outputs.backend == 'claude'`             |
| `agent-run` / `codex`<br>Run the Codex backend         | `cityofstars-UniApp/claude-code-action@2446890604425b151fe1c112f77602dd54af2735` | `steps.route.outputs.run == 'true' && steps.select.outputs.backend == 'codex'`              |
| `agent-run` / `codebuddy`<br>Run the CodeBuddy backend | `cityofstars-UniApp/claude-code-action@2446890604425b151fe1c112f77602dd54af2735` | `steps.route.outputs.run == 'true' && steps.select.outputs.backend == 'codebuddy'`          |
| `agent-run` / Upload agent diagnostics                 | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.route.outputs.run == 'true' && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

The caller owns the event that reaches `workflow_call`, but the job only continues for GitHub actor ID `147187107` (`Cityofstarso-O`) when the triggering actor matches the initial actor. Other users, bots, GitHub Apps, reruns by another actor, and associated PRs with a fork head stop before checkout. Supported routed events are `pull_request.opened`, which selects `pr-review`, and `issue_comment.created` whose first non-whitespace token is `@agent`, which selects `comment` or, for `@agent review-pr` on a PR, `pr-review`. Review bodies, inline review comments, edited comments, and non-leading mentions do not route.

The event job declares `contents: read`, `issues: write`, and `pull-requests: write` so it can publish the host-validated comment or formal PR review selected by the event. The caller must grant the same or broader permissions; a reusable workflow cannot elevate them. The job runs on `ubuntu-24.04-firewall`, and the calling repository supplies the enforced egress policy. [Security](../security.md#access-control)

## Execution flow

1. Derive `comment` or `pr-review` from the caller's GitHub event. When `flow_id` is supplied, require it to match that derived flow.
2. Require a nonempty `publication_concurrency_key` only for `pr-review`; ordinary comments do not need the key.
3. Choose an explicit `agent_backend` unless it is empty or `repository-default`. Resolve the repository default from `vars.AGENT_BACKEND`, then `repository_default_backend`, then `codex`. A selected backend must be `claude`, `codex`, or `codebuddy`.
4. Read only the selected backend's model settings. Codex and Claude require both main and subagent provider/model roles.
5. Check out the calling repository at depth 1 with credential persistence disabled.
6. Run the selected literal backend step from a read-only snapshot. All three Action steps pin the same reviewed v2 runtime and receive the event-derived `flow_id` plus the caller-owned publication key.

The reusable v2 interface and current internal Action steps pin the reviewed pin-uplift runtime `2446890604425b151fe1c112f77602dd54af2735`. The checked-in `examples/agent-run.yml` and `.github/workflows/agent-reusable-acceptance.yml` pin the reviewed bridge workflow object at that SHA while validating the event-routed interface. Because a reusable workflow cannot call a commit that contains its own final pin changes, the final post-merge step must move both caller pins together to the pin PR's merge SHA. Until that step lands, do not treat the reusable caller as carrying the final internal Action pin.

The optional `prompt` input remains in the `workflow_call` interface only for legacy compatibility. Event-routed v2 runs derive the target and prompt from the GitHub event and do not forward a caller prompt override.

The reusable contract does not expose `managed_pr` or `managed_pr_context`; both inputs have been removed. It also does not expose arbitrary workflow YAML, custom MCP/settings/schema paths, or snapshot budget controls. Current declarative context is selected by the Issue/PR event and the registered `comment` or `pr-review` flow.

## Publication concurrency

For `pr-review`, the caller must derive one stable `publication_concurrency_key` from the repository, PR number, trigger identity, and exact head SHA, then use that value both as the caller job's `concurrency.group` and as the reusable input. The job must set `cancel-in-progress: false`. The key is not required for the `comment` flow.

GitHub Actions does not expose whether the caller actually configured that concurrency group. The runtime therefore treats the reviewed workflow plus the matching host-provided key as the concurrency contract and fails closed when the key is absent or mismatched.

The host derives direct or gateway routing from the model catalog and role credentials. A same-provider pair with a shared effective key uses the provider directly when the provider requires no custom per-request header. Different providers, different same-provider keys, or session-header providers use the loopback gateway. CodeBuddy remains native and single-model.

## Workflow call contract

<!-- BEGIN GENERATED: workflow-call-contract -->

Generated from `on.workflow_call`.

### Inputs

| Input                            | Type     | Required | Default                | Description                                                                                                     |
| -------------------------------- | -------- | -------- | ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| `agent_backend`                  | `string` | No       | `"repository-default"` | Backend for this run: 'repository-default', 'claude', 'codex' or 'codebuddy'. Empty means 'repository-default'. |
| `prompt`                         | `string` | No       | `""`                   | Legacy interface compatibility only; event-routed runs derive their prompt from the GitHub event.               |
| `flow_id`                        | `string` | No       | `""`                   | Optional requested flow. When supplied, it must match the flow derived from the GitHub event.                   |
| `publication_concurrency_key`    | `string` | No       | `""`                   | Host-derived key required for PR review publication; the caller job must use the same concurrency group.        |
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

The workflow returns scalar backend and run status outputs. A routed `comment` run publishes one host-validated reply to the originating Issue or PR conversation. A routed `pr-review` run publishes one idempotent formal `COMMENT` review for the current head. The generated `branch_name` output remains for root Action compatibility; the current reusable flows do not create a branch.

`examples/agent-run.yml` and the event-routed acceptance caller pin `cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@2446890604425b151fe1c112f77602dd54af2735`. The current reusable workflow pins its internal Action steps to `cityofstars-UniApp/claude-code-action@2446890604425b151fe1c112f77602dd54af2735`. A final caller-only pin PR follows the pin PR merge: it updates those two reusable caller pins and their tests to the pin PR's merge SHA, while keeping the internal Action pin at `2446890604425b151fe1c112f77602dd54af2735`. [Verification status](../README.md#verification-status)
