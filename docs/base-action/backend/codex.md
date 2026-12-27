# Codex backend

The root Action's managed path installs and checks Codex CLI `0.173.0` on Linux x64. The host supplies a temporary home and launch configuration, wraps execution with Bubblewrap, and supervises the CLI process. The separate closed SDK profile uses `@openai/codex-sdk` `0.172.0` and is a candidate path. [Managed host](../../../src/managed-agent.ts) · [Execution contract](../README.md#execution-contract)

## Stream errors and turn completion

A top-level Codex stream error can be followed by more items and a valid completion. The reducer emits `CODEX_STREAM_ERROR_RECOVERED` on recovery. An explicit turn failure or an unresolved stream error at EOF fails the turn. [Stream reduction](../../design/codex-gateway-resilience.md) stays within the same turn. [Result MCP correction](../../design/workflow/resume-prompts.md) reuses the session for a new turn after a successful CLI exit and an eligible Host check.

## Managed CLI arguments

Codex role models are strict `provider/model` references from [`src/providers/model-catalog.json`](../../../src/providers/model-catalog.json). The Action resolves the pair, selects the native model ID, and passes each argument separately with the prompt on stdin. Current declarative `comment` and `pr-review` flows use `read-only` scopes.

Writable declarative flows with a Host-mounted Git checkout use Codex's `workspace-write` sandbox on launch and resume. Both turns pass `--add-dir /agent/workspace/.git` so Codex can stage and commit changes in that checkout, and explicitly disable shell network access with `sandbox_workspace_write.network_access=false`. Bubblewrap constrains both turns to the Host's mounts. Read-only flows use `--sandbox read-only` and the corresponding resume override. Legacy CLI and SDK runs retain their existing Codex sandbox policy.

The host writes a per-run model catalog and passes it through `model_catalog_json`. The temporary home and `--ignore-user-config` keep the invocation independent of the operator's local Codex settings. The generated examples below show the actual launch options for a single catalog model and for the two-provider gateway.

<!-- BEGIN GENERATED: codex-cli-examples -->

### Read-only comment flow with allin-ai/gpt-6.2-sol

```text
codex --ask-for-approval never exec --json --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox read-only --model gpt-6.2-sol
  -c 'model_provider="ci_gateway"'
  -c 'model_providers.ci_gateway.name="Managed model provider"'
  -c 'model_providers.ci_gateway.base_url="http://127.0.0.1:<port>/nodes/<execution-id>/v1"'
  -c 'model_providers.ci_gateway.env_key="CODEX_GATEWAY_TOKEN"'
  -c 'model_providers.ci_gateway.wire_api="responses"'
  -c 'model_providers.ci_gateway.supports_websockets=false'
  -c 'model_providers.ci_gateway.capabilities.remote_compaction="unsupported"'
  -c 'model_catalog_json="/<runtime-dir>/codex-model-catalog.json"'
  -c 'features.multi_agent_v2=false'
  -c 'agents.enabled=true'
  -c 'web_search="disabled"'
  -c 'tools.web_search=false'
  -c 'tools.update_plan.enabled=false'
  -c 'tools.experimental_request_user_input.enabled=false'
  -c 'features.view_image=false'
  -c 'features.sleep_tool=false'
  -c 'features.codex_hooks=false'
  -c 'features.apps=false'
  -c 'features.plugins=false'
  -c 'features.memory_tool=false'
  -c 'features.standalone_web_search=false'
  -c 'features.shell_tool=false'
  -c 'features.unified_exec=false'
  -c 'features.collab=false'
  -c 'features.multi_agent_v2=false'
  -c 'agents.enabled=false'
  -c 'mcp_servers.workspace.command="/<runtime-dir>/bin/bun"'
  -c 'mcp_servers.workspace.args=["--no-env-file","--config=/<runtime-dir>/workspace-tools-bunfig.toml","--tsconfig-override=/<runtime-dir>/workspace-tools-tsconfig.json","/<runtime-dir>/workspace-tools-launcher.ts","/<runtime-dir>/workspace-tools-server.ts","/<runtime-dir>/workspace-tools-bunfig.toml","/<runtime-dir>/workspace-tools-tsconfig.json","/agent/workspace","","","","/<managed-home>/workspace-tools-state.json","/<runtime-dir>/vendor/x86_64-unknown-linux-musl/codex-path/rg"]'
  -c 'mcp_servers.workspace.cwd="/agent/workspace"'
  -c 'mcp_servers.workspace.enabled=true'
  -c 'mcp_servers.workspace.required=true'
  -c 'mcp_servers.workspace.startup_readiness="connection"'
  -c 'mcp_servers.workspace.startup_timeout_sec=10'
  -c 'mcp_servers.workspace.tool_timeout_sec=20'
  -c 'mcp_servers.workspace.default_tools_approval_mode="approve"'
  -c 'mcp_servers.workspace.enabled_tools=["Glob","Read","Grep"]'
  -c 'mcp_servers.workspace.env_vars=[]'
  -c 'mcp_servers.result.command="/<runtime-dir>/bin/bun"'
  -c 'mcp_servers.result.args=["--no-env-file","--config=/<runtime-dir>/result-stdio-bunfig.toml","--tsconfig-override=/<runtime-dir>/result-stdio-tsconfig.json","/<runtime-dir>/result-stdio-launcher.ts","/<runtime-dir>/result-stdio-main.ts","/<runtime-dir>/result-stdio-bunfig.toml","/<runtime-dir>/result-stdio-tsconfig.json","/agent/ipc/result.sock"]'
  -c 'mcp_servers.result.cwd="/agent/workspace"'
  -c 'mcp_servers.result.enabled=true'
  -c 'mcp_servers.result.required=true'
  -c 'mcp_servers.result.startup_readiness="connection"'
  -c 'mcp_servers.result.startup_timeout_sec=10'
  -c 'mcp_servers.result.tool_timeout_sec=20'
  -c 'mcp_servers.result.default_tools_approval_mode="approve"'
  -c 'mcp_servers.result.enabled_tools=["submit_result","update_result"]'
  -c 'mcp_servers.result.env_vars=[]'
  -
```

### Reusable run with allin-ai/gpt-6.2-sol

```text
codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox read-only --model gpt-6.2-sol
  -c 'model_provider="ci_gateway"'
  -c 'model_providers.ci_gateway.name="Managed model provider"'
  -c 'model_providers.ci_gateway.base_url="http://127.0.0.1:<port>/nodes/<execution-id>/v1"'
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
  -c 'model_providers.ci_gateway.base_url="http://127.0.0.1:<port>/nodes/<execution-id>/v1"'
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

## Workspace tools and legacy repository context

Current read-only Codex flows add required `workspace` and `result` MCP servers to the fixed Codex configuration. The v2 `pr-review` Router, specialists, and Judge also use the workspace server; when the Judge receives the internal read-only Context mount, `/agent/context` is added to the allowed workspace roots and passed as the conditional fourth workspace MCP path. The workspace tool list is exactly:

- `Read`
- `Glob`
- `Grep`

`Read` and `Glob` accept absolute paths confined to the mounted roots. `Read` exposes only `file_path`, `offset`, `limit`, and `allow_large`, and accepts UTF-8 text files only; PDF, image, and notebook support is tracked by Issue #71. `Grep` exposes the structured `pattern`, `path`, `glob`, `output_mode`, context, line-number, case, only-matching, type, pagination, and multiline fields and invokes ripgrep from a constructed argv without a shell. The host uses the validated `codex-path/rg` executable from the pinned Codex package instead of looking up a runner-provided command. User glob filters are applied before final non-overridable exclusions for `.git` and `.agent-ipc`; `head_limit: 0` removes user pagination but not the host process, response, or aggregate output caps. The server can access `/agent/workspace`, `/agent/base`, `/agent/review`, and the conditional `/agent/context` root; roots that are not mounted are omitted. It rejects paths outside those roots, symlinks, `.git`, `.agent-ipc`, binary reads, oversized files, and budget violations.

The workspace MCP and the result MCP are separate required servers. A native Codex subagent in legacy single-stage `pr-review` inherits the workspace `Read`/`Glob`/`Grep` server; its generated agent config disables the result MCP so the subagent returns findings to the main agent. Current v2 `pr-review` nodes do not use native subagents or share Result MCP sockets. The host keeps shell unavailable unless the compiled flow explicitly declares `shell.exec`. `comment` and `pr-review` therefore launch read-only with `features.shell_tool=false` and `features.unified_exec=false`, and no native `exec_command` tool is exposed. The repository model catalog also marks shell disabled for those flows.

`write` maps to the native `apply_patch` tool, not to shell. The model catalog removes apply-patch metadata unless the compiled flow declares `write`, and can retain it while shell remains disabled. Web search, hooks, apps, plugins, and memory tools remain disabled for these managed flows.

The CLI starts in `/agent/workspace`. The MCP server receives no GitHub or model credentials and fails closed if it inherits sensitive environment variables. A pinned-version capability mismatch fails in the tool-policy stage before the model request.

## Managed Codex Responses gateway

The Action derives the route automatically:

- Equal main and subagent references select one model and one effective key.
- Different models on one provider may use separate keys or share an effective key.
- Different providers require both role keys. OpenCode routes receive the required session header.

There is no `CODEX_GATEWAY_ENABLED` variable. For a two-provider run, set `CODEX_MAIN_MODEL` to the main catalog reference, set `CODEX_SUBAGENT_MODEL` to the subagent reference, and provide both role keys.

<!-- BEGIN GENERATED: codex-gateway-routes -->

| Role     | Provider/model                 | Responses base URL                           |
| -------- | ------------------------------ | -------------------------------------------- |
| Main     | `allin-ai/gpt-6.2-sol`         | `https://allincode.top/v1`                   |
| Subagent | `opencode/deepseek-v4.1-flash` | `https://opencode.ai/inference/go/openai/v1` |

<!-- END GENERATED: codex-gateway-routes -->

The host writes the generated model catalog into the isolated runtime directory and binds one temporary loopback port per invocation. Each CLI execution registers a fresh path on that listener. Cleanup revokes that path and cancels its requests. Resume and retry executions retain the listener, token, and upstream pacing state until invocation shutdown.

<!-- BEGIN GENERATED: codex-gateway-overrides -->

| Config key                                                  | Host-supplied value                                 |
| ----------------------------------------------------------- | --------------------------------------------------- |
| `model_provider`                                            | `"ci_gateway"`                                      |
| `model_providers.ci_gateway.name`                           | `"Managed model provider"`                          |
| `model_providers.ci_gateway.base_url`                       | `"http://127.0.0.1:<port>/nodes/<execution-id>/v1"` |
| `model_providers.ci_gateway.env_key`                        | `"CODEX_GATEWAY_TOKEN"`                             |
| `model_providers.ci_gateway.wire_api`                       | `"responses"`                                       |
| `model_providers.ci_gateway.supports_websockets`            | `false`                                             |
| `model_providers.ci_gateway.capabilities.remote_compaction` | `"unsupported"`                                     |
| `model_catalog_json`                                        | `"/<runtime-dir>/codex-model-catalog.json"`         |
| `features.multi_agent_v2`                                   | `false`                                             |
| `agents.enabled`                                            | `true`                                              |
| `agents.default_subagent_model`                             | `"deepseek-v4.1-flash"`                             |
| `agents.default_subagent_reasoning_effort`                  | `"high"`                                            |

<!-- END GENERATED: codex-gateway-overrides -->

The gateway rejects a full single-route queue before buffering the body. A 16 MiB per-request limit and a shared 64 MiB payload buffer budget bound storage for uploads, queued calls, and retries across both single- and multi-route executions. Local buffer exhaustion returns HTTP 503.

The Codex process receives the run-scoped `CODEX_GATEWAY_TOKEN`. The host retains upstream keys. Models sharing a provider, upstream origin, and Responses path share a FIFO queue, pacing limits, and HTTP 429 cooldown. The gateway retries qualifying failures before a response is committed and holds each successful stream permit through completion or cancellation. See [Gateway pacing and retry design](../../design/codex-gateway-resilience.md) for policy values and lifecycle details.

The calling repository's enforced allowlist must contain the selected catalog hosts. The current Codex routes use `allincode.top` and `opencode.ai`. Standard managed Codex does not use `api.openai.com` or `CODEX_API_KEY` unless a catalog entry for that provider is added.

## Compatibility and verification

The separate Codex SDK candidate is not used by the root managed path. It keeps its own `CODEX_API_KEY` contract and fixed CLI pin. Do not infer hosted acceptance from SDK unit tests.

A hosted native delegation smoke run verified Codex package installation, real provider authentication, Bubblewrap connectivity to the loopback gateway, `spawn_agent`, one completed child, and both gateway routes: main `allin-ai/gpt-6.2-sol` and subagent `opencode/deepseek-v4.1-flash` each returned 2xx. [Hosted acceptance: Issue #101](../../guides/hosted-acceptance-issue-101.md) adds the current Codex-hosted declarative review paths, hosted idempotency and stale-head evidence, diagnostics/redaction, CodeBuddy hosted explicit-review evidence, and real CodeBuddy WSL execution. [Verification status](../../README.md#verification-status)
