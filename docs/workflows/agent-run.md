# Reusable agent run

[Workflow YAML](../../.github/workflows/agent-run.yml) · [Caller template](../../examples/agent-run.yml)

## Trigger and permissions

The workflow runs through `workflow_call`. The caller owns its events, for example the manual dispatch in the template. The job runs on `ubuntu-24.04-firewall` with `contents: read` and `pull-requests: read`. The calling repository supplies the enforced egress policy. [Security](../security.md#workflow-and-runner-protections)

## Execution flow

1. Check any associated PR for a same-repository head and require the actor to have write, maintain, or admin access. An unresolved check stops the run before checkout.
2. Require a nonempty `prompt`. Choose the explicit `agent_backend` unless it is empty or `repository-default`. Then use the caller's `vars.AGENT_BACKEND`, followed by the `repository_default_backend` input and finally `codex`. A selected backend must be `claude`, `codex`, or `codebuddy`.
3. Check out the calling repository at depth 1 with credential persistence disabled.
4. Run the selected literal backend step. All three steps pin the root Action at `b6a18e31e51226308052224161a4fe25dca4e21a`. Codex and CodeBuddy set `managed_cli: "true"` and run against a read-only snapshot. Claude uses its compatibility path with `--permission-mode auto`.

## Inputs

See the [root Action reference](../actions/root-action.md#inputs-and-runtime-mapping) for the next layer of input mappings.

| `workflow_call` input                                                        | Default and mapping                                                                                                                                                       |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`                                                                     | Required. Passed as Action `prompt`.                                                                                                                                      |
| `agent_backend`, `repository_default_backend`                                | `repository-default` and empty respectively. Select the literal Action backend as described above.                                                                        |
| `claude_model`, `codex_model`, `codebuddy_model`                             | Empty. Claude receives `ANTHROPIC_MODEL`, while managed steps receive Action `model`. The selector rejects Claude models that would fall back from auto mode.             |
| `codex_gateway_enabled`                                                      | Boolean `false`. The Codex step converts it to a string for the Action and passes the two gateway keys when enabled.                                                      |
| `install_policy`, `timeout_seconds`                                          | `auto` and empty respectively. The selector accepts `auto` or `managed`. The managed Action receives both inputs and uses its default deadline when the timeout is empty. |
| `claude_cli_path`                                                            | Empty uses the installer. A supplied path must be absolute on the runner and becomes `path_to_claude_code_executable`.                                                    |
| `codex_cli_path`, `codebuddy_cli_path`, and the three `*_cli_version` inputs | Leave paths and version overrides empty for the selected managed backend. The selector also requires `claude_cli_version` to be empty when Claude is selected.            |
| `agent_config`, `agent_args`                                                 | Empty and `[]` respectively. The managed selector requires empty config and empty args or `[]`.                                                                           |

## Secrets

| Caller secret                                    | Recipient                                           |
| ------------------------------------------------ | --------------------------------------------------- |
| `anthropic_api_key` or `claude_code_oauth_token` | Claude step                                         |
| `codex_api_key`                                  | Standard Codex authentication                       |
| `codex_main_api_key`, `codex_subagent_api_key`   | Gateway-enabled Codex step                          |
| `codebuddy_api_key`                              | CodeBuddy step                                      |
| `github_token`                                   | Selected Action step. The job token is the default. |

## Results and caller pin

The workflow exposes scalar outputs `backend`, `conclusion`, `run_status`, `session_id`, and `branch_name`. The selected backend supplies the applicable values. Managed tasks publish a step summary and leave the caller repository and Issue comments untouched.

The template pins reusable workflow commit `964f0a1715d914a0b2c7b1ac9af9eb560e52f05b`. That version accepts the template's single-platform mappings. Gateway inputs and secrets apply to a gateway-capable workflow revision. [Verification status](../README.md#verification-status)
