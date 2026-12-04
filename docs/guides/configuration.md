# Configuration

GitHub repository variables and secrets supply values to a workflow. The workflow selects a backend and passes named inputs to the root Action. The Action validates them and constructs the CLI invocation. Use the tables below for the fork's workflows and see [Usage](usage.md) for triggers and results.

## Repository variables

Set variables under **Settings → Secrets and variables → Actions → Variables**. The Issue workflow reads its variables directly. The checked-in reusable caller maps its variables into `workflow_call` inputs.

<!-- BEGIN GENERATED: github-variables -->

| GitHub variable                | Workflow file                                                                      | Job / step · field                                         | Use             |
| ------------------------------ | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------- |
| `AGENT_ARGS`                   | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.agent_args`                                  | Value           |
| `AGENT_BACKEND`                | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / select · env.AGENT_BACKEND`                      | Value           |
| `AGENT_BACKEND`                | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / select · env.AGENT_BACKEND`                  | Value           |
| `AGENT_BACKEND`                | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / select · env.AGENT_BACKEND`                      | Value           |
| `AGENT_BACKEND`                | [`.github/workflows/agent-run.yml`](../../.github/workflows/agent-run.yml)         | `agent-run / select · env.REPOSITORY_DEFAULT_BACKEND`      | Value           |
| `AGENT_BACKEND`                | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.repository_default_backend`                  | Value           |
| `AGENT_CONFIG`                 | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.agent_config`                                | Value           |
| `AGENT_INSTALL_POLICY`         | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.install_policy`                              | Value           |
| `AGENT_TIMEOUT_SECONDS`        | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.timeout_seconds`                             | Value           |
| `ANTHROPIC_FEDERATION_RULE_ID` | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / claude · with.anthropic_federation_rule_id`      | Value           |
| `ANTHROPIC_ORGANIZATION_ID`    | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / claude · with.anthropic_organization_id`         | Value           |
| `ANTHROPIC_SERVICE_ACCOUNT_ID` | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / claude · with.anthropic_service_account_id`      | Value           |
| `CLAUDE_CLI_PATH`              | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.claude_cli_path`                             | Value           |
| `CLAUDE_CLI_VERSION`           | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.claude_cli_version`                          | Value           |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / claude-managed · with.claude_gateway_enabled`    | Value           |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / claude-managed · with.claude_main_api_key`       | Credential gate |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / claude-managed · with.claude_subagent_api_key`   | Credential gate |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / claude · with.claude_gateway_enabled`        | Value           |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / claude · with.claude_main_api_key`           | Credential gate |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / claude · with.claude_subagent_api_key`       | Credential gate |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / claude · with.claude_gateway_enabled`            | Value           |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / claude · with.claude_main_api_key`               | Credential gate |
| `CLAUDE_GATEWAY_ENABLED`       | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / claude · with.claude_subagent_api_key`           | Credential gate |
| `CLAUDE_GATEWAY_ENABLED`       | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.claude_gateway_enabled`                      | Value           |
| `CLAUDE_GATEWAY_MAIN_MODEL`    | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / claude-managed · with.claude_gateway_main_model` | Value           |
| `CLAUDE_GATEWAY_MAIN_MODEL`    | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / claude · with.claude_gateway_main_model`     | Value           |
| `CLAUDE_GATEWAY_MAIN_MODEL`    | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / claude · with.claude_gateway_main_model`         | Value           |
| `CLAUDE_GATEWAY_MAIN_MODEL`    | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.claude_gateway_main_model`                   | Value           |
| `CLAUDE_MODEL`                 | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.claude_model`                                | Value           |
| `CODEBUDDY_CLI_PATH`           | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.codebuddy_cli_path`                          | Value           |
| `CODEBUDDY_CLI_VERSION`        | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.codebuddy_cli_version`                       | Value           |
| `CODEBUDDY_MODEL`              | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / codebuddy · with.model`                          | Value           |
| `CODEBUDDY_MODEL`              | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / codebuddy · with.model`                      | Value           |
| `CODEBUDDY_MODEL`              | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / codebuddy · with.model`                          | Value           |
| `CODEBUDDY_MODEL`              | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.codebuddy_model`                             | Value           |
| `CODEX_CLI_PATH`               | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.codex_cli_path`                              | Value           |
| `CODEX_CLI_VERSION`            | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.codex_cli_version`                           | Value           |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / codex · with.codex_gateway_enabled`              | Value           |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / codex · with.codex_main_api_key`                 | Credential gate |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / codex · with.codex_subagent_api_key`             | Credential gate |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / codex · with.codex_gateway_enabled`          | Value           |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / codex · with.codex_main_api_key`             | Credential gate |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / codex · with.codex_subagent_api_key`         | Credential gate |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / codex · with.codex_gateway_enabled`              | Value           |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / codex · with.codex_main_api_key`                 | Credential gate |
| `CODEX_GATEWAY_ENABLED`        | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / codex · with.codex_subagent_api_key`             | Credential gate |
| `CODEX_MODEL`                  | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `claude / codex · with.model`                              | Value           |
| `CODEX_MODEL`                  | [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)               | `pr-mention / codex · with.model`                          | Value           |
| `CODEX_MODEL`                  | [`.github/workflows/claude-review.yml`](../../.github/workflows/claude-review.yml) | `review / codex · with.model`                              | Value           |
| `CODEX_MODEL`                  | [`examples/agent-run.yml`](../../examples/agent-run.yml)                           | `agent · with.codex_model`                                 | Value           |

<!-- END GENERATED: github-variables -->

The table shows where a value is read. A **Credential gate** decides whether the named Action field receives its secret. The current reusable workflow and the pinned caller template are listed separately. The template maps the Claude gateway and leaves Codex on its single-platform interface. [Caller pin](../workflows/agent-run.md#results-and-caller-pin)

- For ordinary Issue comments, an empty `AGENT_BACKEND` selects `codex`. PR comments and automatic PR reviews use Claude. For reusable tasks, an explicit backend takes precedence over the repository default. The selector reads `vars.AGENT_BACKEND` first, then the forwarded `repository_default_backend`, then defaults to `codex`. [Reusable selector](../workflows/agent-run.md#execution-flow)
- When the model is unset, managed Codex and CodeBuddy use their CLI defaults. Gateway mode defaults to off. With the gateway enabled, Codex uses the main model from the versioned profile. Managed Claude requires an explicit Allin AI main model and both upstream keys. A gateway-off reusable Claude task with an empty `CLAUDE_MODEL` uses the Claude default. [Managed Claude inputs](../actions/root-action.md#managed-pr-modes)
- The managed deadline defaults to 1,800 seconds and the install policy defaults to `auto`. The Claude installer runs unless the reusable caller supplies a supported `CLAUDE_CLI_PATH`. The Claude federation fields are covered in [setup](../setup.md#workload-identity-federation).

The example also maps `AGENT_CONFIG`, `AGENT_ARGS`, `CODEX_CLI_PATH`, `CODEBUDDY_CLI_PATH`, and the three `*_CLI_VERSION` variables to compatibility inputs. Leave them unset for ordinary use. Managed runs accept `[]` for the argument list and use fixed config, executables, and versions. The reusable Claude selector accepts `CLAUDE_CLI_PATH` as an absolute path on the runner and requires `CLAUDE_CLI_VERSION` to be empty.

## Repository secrets

Set secrets under **Settings → Secrets and variables → Actions → Secrets**. A reusable caller maps its secrets explicitly under the calling job's `secrets:` block.

| GitHub secret or token                           | Reusable secret and Action input                 | Runtime recipient                                                         |
| ------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------- |
| `CODEX_API_KEY`                                  | `codex_api_key`                                  | Managed Codex with gateway disabled                                       |
| `CODEX_MAIN_API_KEY`                             | `codex_main_api_key`                             | Gateway host, Allin AI route                                              |
| `CODEX_SUBAGENT_API_KEY`                         | `codex_subagent_api_key`                         | Gateway host, OpenCode Go route                                           |
| `CODEBUDDY_API_KEY`                              | `codebuddy_api_key`                              | Managed CodeBuddy                                                         |
| `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` | `anthropic_api_key` or `claude_code_oauth_token` | Reusable Claude step or a direct Claude Action call using that credential |

All root Action entry points use the built-in job `GITHUB_TOKEN`; there is no GitHub credential to configure or map. Use the job's `permissions:` block to grant GitHub access. The bundled Claude Issue and PR workflows still use [Anthropic federation](../setup.md#workload-identity-federation) for model access.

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

1. Pin a gateway-capable reusable workflow revision. Set `agent_backend: codex`, `prompt`, and boolean `codex_gateway_enabled: true` under the calling job's `with:`. Map repository secrets `CODEX_MAIN_API_KEY` and `CODEX_SUBAGENT_API_KEY` to `codex_main_api_key` and `codex_subagent_api_key`. The [checked-in caller template](../../examples/agent-run.yml) does not make these Codex gateway mappings. [Caller pin](../workflows/agent-run.md#results-and-caller-pin)
2. The workflow selects the literal Codex step and passes `managed_cli: "true"`, `codex_gateway_enabled: "true"`, and the two key inputs to the root Action. The Action maps the switch to `INPUT_CODEX_GATEWAY_ENABLED` and gives the keys to the managed host. [Workflow inputs](../workflows/agent-run.md#inputs) · [Action mapping](../actions/root-action.md#inputs-and-runtime-mapping)
3. The host runs `codex exec` with `--model gpt-6.2-sol` and passes the loopback provider, model catalog, and default subagent model `deepseek-v4.1-flash` through `-c` overrides. Codex receives a per-run gateway token. The gateway uses each upstream key on its corresponding route. [Gateway arguments and profile](../base-action/backend/codex.md#managed-codex-responses-gateway)

## Claude compatibility

See [Advanced Claude configuration](claude/advanced-configuration.md) for Claude-specific settings, permissions, and MCP configuration.
