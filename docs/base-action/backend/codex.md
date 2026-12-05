# Codex backend

The root Action's managed path installs and checks Codex CLI `0.173.0` on Linux x64. The host supplies a temporary home and launch configuration, wraps execution with Bubblewrap, and supervises the CLI process. The separate closed SDK profile uses `@openai/codex-sdk` `0.172.0` and is a candidate path. [Managed host](../../../src/managed-agent.ts) · [Execution contract](../README.md#execution-contract)

## Managed CLI arguments

Codex role models are strict `provider/model` references from [`src/providers/model-catalog.json`](../../../src/providers/model-catalog.json). The Action resolves the pair, selects the native model ID, and passes each argument separately with the prompt on stdin. Managed Issue runs use `workspace-write`; reusable tasks and PR analysis use `read-only`.

The host writes a per-run model catalog and passes it through `model_catalog_json`. The temporary home and `--ignore-user-config` keep the invocation independent of the operator's local Codex settings. The generated examples below show the actual launch options for a single catalog model and for the two-provider gateway.

<!-- BEGIN GENERATED: codex-cli-examples -->

### Issue run with allin-ai/gpt-6.2-sol

```text
codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox workspace-write --model gpt-6.2-sol
  -c 'model_provider="ci_gateway"'
  -c 'model_providers.ci_gateway.name="Managed model provider"'
  -c 'model_providers.ci_gateway.base_url="https://allincode.top/v1"'
  -c 'model_providers.ci_gateway.env_key="CODEX_GATEWAY_TOKEN"'
  -c 'model_providers.ci_gateway.wire_api="responses"'
  -c 'model_providers.ci_gateway.supports_websockets=false'
  -c 'model_providers.ci_gateway.capabilities.remote_compaction="unsupported"'
  -c 'model_catalog_json="/<runtime-dir>/codex-model-catalog.json"'
  -c 'features.multi_agent_v2=false'
  -c 'agents.enabled=true'
  -
```

### Reusable run with allin-ai/gpt-6.2-sol

```text
codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox read-only --model gpt-6.2-sol
  -c 'model_provider="ci_gateway"'
  -c 'model_providers.ci_gateway.name="Managed model provider"'
  -c 'model_providers.ci_gateway.base_url="https://allincode.top/v1"'
  -c 'model_providers.ci_gateway.env_key="CODEX_GATEWAY_TOKEN"'
  -c 'model_providers.ci_gateway.wire_api="responses"'
  -c 'model_providers.ci_gateway.supports_websockets=false'
  -c 'model_providers.ci_gateway.capabilities.remote_compaction="unsupported"'
  -c 'model_catalog_json="/<runtime-dir>/codex-model-catalog.json"'
  -c 'features.multi_agent_v2=false'
  -c 'agents.enabled=true'
  -
```

### Reusable run with the two-provider gateway

```text
codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox read-only --model gpt-6.2-sol
  -c 'model_provider="ci_gateway"'
  -c 'model_providers.ci_gateway.name="Managed model provider"'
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

## Repository review context

Repository mode adds a required `review_context` MCP server to the fixed Codex configuration. The server is limited to the host-owned head, base, and review paths, and its enabled tool list is exactly:

- `list_files`
- `search_text`
- `read_file`
- `list_review_files`
- `read_review_file`

For this profile, the host disables shell and unified execution, apply-patch, web search, hooks, apps, plugins, and native subagents. The repository model catalog removes apply-patch metadata and marks shell and multi-agent support disabled. Codex may retain its core tool-discovery meta-tool, but the server allowlist prevents it from calling any repository tool outside the five names above.

The CLI starts in `/agent/workspace` and Bubblewrap mounts `/agent/workspace`, `/agent/base`, and `/agent/review` read-only. The MCP server receives no GitHub or model credentials, and fails closed if it inherits sensitive environment variables. A pinned-version capability mismatch fails in the tool-policy stage before the model request.

## Managed Codex Responses gateway

The Action derives the route automatically:

- Equal main and subagent references select a single model and connect directly to the provider.
- Different models on one provider use that provider directly when they share an effective role key and the provider needs no custom request header.
- Different models on one provider use the loopback gateway when both role keys are present and different.
- Different providers use the loopback gateway and require both role keys. A session-header provider such as OpenCode always uses the gateway, including in single-model mode.

There is no `CODEX_GATEWAY_ENABLED` variable. For a two-provider run, set `CODEX_MAIN_MODEL` to the main catalog reference, set `CODEX_SUBAGENT_MODEL` to the subagent reference, and provide both role keys.

<!-- BEGIN GENERATED: codex-gateway-routes -->

| Role     | Provider/model                 | Responses base URL                           |
| -------- | ------------------------------ | -------------------------------------------- |
| Main     | `allin-ai/gpt-6.2-sol`         | `https://allincode.top/v1`                   |
| Subagent | `opencode/deepseek-v4.1-flash` | `https://opencode.ai/inference/go/openai/v1` |

<!-- END GENERATED: codex-gateway-routes -->

The host writes the generated model catalog into the isolated runtime directory and binds a temporary loopback port. The gateway accepts only configured model IDs and implemented Responses paths. It rejects unknown paths and upstream redirects, streams SSE back to the CLI, and closes with the run.

<!-- BEGIN GENERATED: codex-gateway-overrides -->

| Config key                                                  | Host-supplied value                         |
| ----------------------------------------------------------- | ------------------------------------------- |
| `model_provider`                                            | `"ci_gateway"`                              |
| `model_providers.ci_gateway.name`                           | `"Managed model provider"`                  |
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

The Codex process receives `CODEX_GATEWAY_TOKEN`. In single or direct dual mode that value is the provider key. In gateway mode it is a per-run loopback credential. The host keeps upstream role keys and logs only the model, target host, and status. OpenCode requests receive the required session header.

The calling repository's enforced allowlist must contain the selected catalog hosts. The current Codex routes use `allincode.top` and `opencode.ai`. Standard managed Codex does not use `api.openai.com` or `CODEX_API_KEY` unless a catalog entry for that provider is added.

## Compatibility and verification

The separate Codex SDK candidate is not used by the root managed path. It keeps its own `CODEX_API_KEY` contract and fixed CLI pin. Do not infer hosted acceptance from SDK unit tests.

A hosted native delegation smoke run verified Codex package installation, real provider authentication, Bubblewrap connectivity to the loopback gateway, `spawn_agent`, one completed child, and both gateway routes: main `allin-ai/gpt-6.2-sol` and subagent `opencode/deepseek-v4.1-flash` each returned 2xx. Hosted automatic PR review and PR mention publication also passed. Changed-file task-branch delivery remains pending. [Verification status](../../README.md#verification-status)
