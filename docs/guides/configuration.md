# Configuration

GitHub repository variables and secrets supply values to a workflow. The workflow selects a backend and passes named inputs to the root Action. The Action validates them and constructs the CLI invocation. Use the tables below for the fork's workflows and see [Usage](usage.md) for triggers and results.

## Repository variables

Set variables under **Settings → Secrets and variables → Actions → Variables**. The Issue workflow reads its variables directly. The checked-in reusable caller maps its variables into `workflow_call` inputs.

| GitHub variable                                                                             | Ordinary Issue comment                                                                               | Checked-in reusable caller                                                                       | Empty value                                                             |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `AGENT_BACKEND`                                                                             | Selects `claude`, `codex`, or `codebuddy`                                                            | Passes `repository_default_backend`. A per-run backend choice takes precedence                   | `codex`                                                                 |
| `CODEX_MODEL`                                                                               | Passes Action `model` in the Codex step                                                              | Passes `codex_model`                                                                             | CLI default, or the profile's main model in gateway mode                |
| `CODEBUDDY_MODEL`                                                                           | Passes Action `model` in the CodeBuddy step                                                          | Passes `codebuddy_model`                                                                         | CLI default                                                             |
| `CLAUDE_MODEL`                                                                              | The workflow supplies its own model in `claude_args`                                                 | Passes `claude_model`                                                                            | Claude defaults for reusable tasks                                      |
| `CODEX_GATEWAY_ENABLED`                                                                     | Set to `true` to enable the gateway for Codex                                                        | The caller template has no gateway mapping. A gateway-capable revision accepts the boolean input | `false`                                                                 |
| `AGENT_TIMEOUT_SECONDS`                                                                     | Uses the managed Action deadline default                                                             | Passes `timeout_seconds`                                                                         | 1,800 seconds for managed tasks                                         |
| `AGENT_INSTALL_POLICY`                                                                      | Uses Action `install_policy` default                                                                 | Passes `install_policy`                                                                          | `auto`                                                                  |
| `CLAUDE_CLI_PATH`                                                                           | Uses the Action's Claude installation path                                                           | Passes `claude_cli_path`                                                                         | Uses the Action's installer                                             |
| `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID` | Passed as Workload Identity Federation inputs to Claude. Automatic PR review uses the same variables | The reusable Claude step accepts static API or OAuth credentials                                 | See [Claude federation setup](../setup.md#workload-identity-federation) |

The example also maps `AGENT_CONFIG`, `AGENT_ARGS`, `CODEX_CLI_PATH`, `CODEBUDDY_CLI_PATH`, and the three `*_CLI_VERSION` variables to compatibility inputs. Leave them unset for ordinary use. Managed runs accept `[]` for the argument list and use fixed config, executables, and versions. The reusable Claude selector accepts `CLAUDE_CLI_PATH` as an absolute path on the runner and requires `CLAUDE_CLI_VERSION` to be empty.

## Repository secrets

Set secrets under **Settings → Secrets and variables → Actions → Secrets**. A reusable caller maps its secrets explicitly under the calling job's `secrets:` block.

| GitHub secret or token                           | Reusable secret and Action input                           | Runtime recipient                                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `CODEX_API_KEY`                                  | `codex_api_key`                                            | Managed Codex with gateway disabled                                                                     |
| `CODEX_MAIN_API_KEY`                             | `codex_main_api_key`                                       | Gateway host, Allin AI route                                                                            |
| `CODEX_SUBAGENT_API_KEY`                         | `codex_subagent_api_key`                                   | Gateway host, OpenCode Go route                                                                         |
| `CODEBUDDY_API_KEY`                              | `codebuddy_api_key`                                        | Managed CodeBuddy                                                                                       |
| `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` | `anthropic_api_key` or `claude_code_oauth_token`           | Reusable Claude step or a direct Claude Action call using that credential                               |
| Job `GITHUB_TOKEN`                               | Optional reusable `github_token` and Action `github_token` | Root Action for GitHub operations. The reusable workflow uses its job token when the mapping is omitted |

The repository's managed Issue steps pass the built-in job token. The bundled Claude Issue and PR workflows use Anthropic federation and allow the root Action to obtain its GitHub App token. [Claude setup](../setup.md#using-a-custom-github-app)

## Workflow and Action references

- [Issue and PR workflow settings](../workflows/claude.md#settings-and-action-calls)
- [Reusable workflow inputs](../workflows/agent-run.md#inputs) and [secrets](../workflows/agent-run.md#secrets)
- [Root Action inputs and runtime mapping](../actions/root-action.md#inputs-and-runtime-mapping)
- [Backend CLI arguments and credentials](../base-action/backend/README.md)

## Configuration traces

### Trace an Issue model override

1. Set `AGENT_BACKEND=codex` and `CODEX_MODEL=<model-id>` in the repository's Actions variables. The gateway defaults to off.
2. The Issue workflow selects managed Codex and passes `vars.CODEX_MODEL` as Action input `model`. [Issue workflow settings](../workflows/claude.md#settings-and-action-calls)
3. The root Action passes `INPUT_MODEL` to its entry point. The managed host adds `--model <model-id>` to `codex exec`. [Action mapping](../actions/root-action.md#inputs-and-runtime-mapping) · [Codex arguments](../base-action/backend/codex.md#managed-cli-arguments)

### Trace a reusable gateway task

1. Pin a gateway-capable reusable workflow revision. Set `agent_backend: codex`, `prompt`, and boolean `codex_gateway_enabled: true` under the calling job's `with:`. Map repository secrets `CODEX_MAIN_API_KEY` and `CODEX_SUBAGENT_API_KEY` to `codex_main_api_key` and `codex_subagent_api_key`. The [checked-in caller template](../../examples/agent-run.yml) uses the single-platform interface. [Caller pin](../workflows/agent-run.md#results-and-caller-pin)
2. The workflow selects the literal Codex step and passes `managed_cli: "true"`, `codex_gateway_enabled: "true"`, and the two key inputs to the root Action. The Action maps the switch to `INPUT_CODEX_GATEWAY_ENABLED` and gives the keys to the managed host. [Workflow inputs](../workflows/agent-run.md#inputs) · [Action mapping](../actions/root-action.md#inputs-and-runtime-mapping)
3. The host runs `codex exec` with `--model gpt-6.2-sol` and passes the loopback provider, model catalog, and default subagent model `deepseek-v4.1-flash` through `-c` overrides. Codex receives a per-run gateway token. The gateway uses each upstream key on its corresponding route. [Gateway arguments and profile](../base-action/backend/codex.md#managed-codex-responses-gateway)

## Claude compatibility

See [Advanced Claude configuration](claude/advanced-configuration.md) for Claude-specific settings, permissions, and MCP configuration.
