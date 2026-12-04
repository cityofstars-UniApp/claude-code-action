# Codex backend

The root Action's managed path installs and checks Codex CLI `0.173.0` on Linux x64. The host supplies a temporary home and launch configuration, wraps execution with Bubblewrap, and supervises the CLI process. The separate closed SDK profile uses `@openai/codex-sdk` `0.172.0` and requires an explicit CLI at `0.172.0`. [Managed host](../../../src/managed-agent.ts) · [Execution contract](../README.md#execution-contract)

## Managed CLI arguments

The host passes each argument separately and sends plain task text on stdin. It selects `workspace-write` for a managed Issue and `read-only` for an explicit task. The model comes from the Action input or the gateway profile. The temporary home and `--ignore-user-config` keep the invocation independent of the operator's local Codex settings. The standard route uses `CODEX_API_KEY` and `api.openai.com`. [CLI argument builder](../../../base-action/src/backends/cli-stream.ts)

The examples show arguments in launch order. `<model-id>` represents an operator-supplied model. `<port>` and `<runtime-dir>` represent values chosen by the host for each gateway run.

<!-- BEGIN GENERATED: codex-cli-examples -->

### Issue run with a model override

```text
codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox workspace-write --model <model-id> -
```

### Reusable run with the CLI default model

```text
codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox read-only -
```

### Reusable run with the gateway enabled

```text
codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox read-only --model gpt-6.2-sol
  -c 'model_provider="ci_gateway"'
  -c 'model_providers.ci_gateway.name="CI Responses Gateway"'
  -c 'model_providers.ci_gateway.base_url="http://127.0.0.1:<port>/v1"'
  -c 'model_providers.ci_gateway.env_key="CODEX_GATEWAY_TOKEN"'
  -c 'model_providers.ci_gateway.wire_api="responses"'
  -c 'model_providers.ci_gateway.supports_websockets=false'
  -c 'model_providers.ci_gateway.capabilities.remote_compaction="unsupported"'
  -c 'model_catalog_json="/<runtime-dir>/codex-model-catalog.json"'
  -c 'features.multi_agent_v2=false'
  -c 'agents.enabled=true'
  -c 'agents.default_subagent_model="deepseek-v4.1-flash"'
  -c 'agents.default_subagent_reasoning_effort="high"'
  -
```

<!-- END GENERATED: codex-cli-examples -->

## Managed Codex Responses gateway

Gateway mode defaults to off. For Issue comments, set repository variable `CODEX_GATEWAY_ENABLED` to `true`. For a gateway-capable reusable revision, pass `codex_gateway_enabled: true` under the calling job's `with:` block. Both routes select managed Codex. The root Action receives `codex_gateway_enabled: "true"` and the two upstream key inputs.

<!-- BEGIN GENERATED: codex-gateway-routes -->

| Role     | Responses base URL                           | Catalog model         |
| -------- | -------------------------------------------- | --------------------- |
| Main     | `https://allincode.top/v1`                   | `gpt-6.2-sol`         |
| Subagent | `https://opencode.ai/inference/go/openai/v1` | `deepseek-v4.1-flash` |

<!-- END GENERATED: codex-gateway-routes -->

The host writes the model catalog from the versioned profile inside the isolated runtime directory and binds a temporary loopback port. An explicit `model` must match the main model in the route table. [Versioned gateway profile](../../../src/codex/gateway-profile.json)

The host supplies these Codex `-c` overrides. The generated catalog and config select classic V1 delegation. The versioned profile contains both models' metadata, and the host supplies the configured main model as the default.

<!-- BEGIN GENERATED: codex-gateway-overrides -->

| Config key                                                  | Host-supplied value                         |
| ----------------------------------------------------------- | ------------------------------------------- |
| `model_provider`                                            | `"ci_gateway"`                              |
| `model_providers.ci_gateway.name`                           | `"CI Responses Gateway"`                    |
| `model_providers.ci_gateway.base_url`                       | `"http://127.0.0.1:<port>/v1"`              |
| `model_providers.ci_gateway.env_key`                        | `"CODEX_GATEWAY_TOKEN"`                     |
| `model_providers.ci_gateway.wire_api`                       | `"responses"`                               |
| `model_providers.ci_gateway.supports_websockets`            | `false`                                     |
| `model_providers.ci_gateway.capabilities.remote_compaction` | `"unsupported"`                             |
| `model_catalog_json`                                        | `"/<runtime-dir>/codex-model-catalog.json"` |
| `features.multi_agent_v2`                                   | `false`                                     |
| `agents.enabled`                                            | `true`                                      |
| `agents.default_subagent_model`                             | `"deepseek-v4.1-flash"`                     |
| `agents.default_subagent_reasoning_effort`                  | `"high"`                                    |

<!-- END GENERATED: codex-gateway-overrides -->

The host keeps `CODEX_MAIN_API_KEY` and `CODEX_SUBAGENT_API_KEY` and uses them on their respective HTTPS requests. Codex receives `CODEX_GATEWAY_TOKEN` for the loopback connection. The gateway maps the Codex session header to `x-opencode-session` for OpenCode Go. The calling repository's enforced allowlist needs `allincode.top` and `opencode.ai` when using these routes. Standard managed Codex uses `CODEX_API_KEY` and `api.openai.com`.

The gateway accepts the local run token and routes Responses requests by model ID. It relays SSE, rejects unknown paths and models and upstream redirects, and closes with the managed run. The runner-to-gateway connection and real provider delegation are part of pending hosted acceptance. [Gateway implementation](../../../src/codex/responses-gateway.ts) · [Verification status](../../README.md#verification-status)
