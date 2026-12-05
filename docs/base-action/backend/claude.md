# Claude backend

Claude has two execution paths. The root Action's managed path installs and checks Claude Code CLI `2.1.332` on Linux x64. The legacy compatibility path uses the Claude Agent SDK and its closed candidate registry. The managed path is used by this repository's Issue and PR workflows. [Managed host](../../../src/managed-agent.ts) · [Action reference](../../actions/root-action.md#inputs-and-runtime-mapping)

## Managed model roles

Managed Claude uses strict `provider/model` references from [`src/providers/model-catalog.json`](../../../src/providers/model-catalog.json). A model must declare the `messages` protocol. The catalog currently contains no verified Allin Claude main-model ID. `opencode/deepseek-v4.1-flash` is the current Messages-capable entry.

Role resolution matches Codex:

- Both roles are required. Equal roles are a single-model run.
- Different models on one provider use that provider directly when they share an effective role key and the provider needs no custom request header.
- Different models on one provider use the loopback gateway when both role keys are different.
- Different providers use the gateway and require both keys. A session-header provider such as OpenCode always uses the gateway, including in single-model mode.
- Both roles empty fails before a model request.

The native main model is passed with `--model`. A dual-model run sets `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` so native subagents use the configured subagent model.

## Managed Messages gateway

For a gateway route, the host starts a loopback Anthropic Messages service. Claude Code receives:

- `ANTHROPIC_BASE_URL` pointing at the loopback listener
- `ANTHROPIC_AUTH_TOKEN` containing a per-run loopback token
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`
- the subagent model variables when the run is dual-model

The host keeps the upstream role keys. The gateway accepts only `POST /v1/messages` and `POST /v1/messages/count_tokens` with the optional `beta=true` query, routes only configured model IDs, forwards streaming responses, rejects redirects, and records only model, target host, and status. OpenCode requests receive an `x-opencode-session` header.

For a direct provider route, the same environment points at the catalog provider URL and uses the main role key. No gateway process starts.

The managed workflow keeps `--permission-mode auto`. The adapter checks the CLI initialization report for the expected main model and `permissionMode=auto`, and fails on an unsupported or fallback mode.

## Compatibility path

A direct Action call can still use the legacy Claude SDK path with `anthropic_api_key`, `claude_code_oauth_token`, or a supported cloud-provider route. It is separate from the managed role-model catalog and gateway. Direct Action callers remain responsible for their trusted working directory, prompt, permissions, and tool policy.

A hosted connectivity run verified Claude CLI `2.1.332` installation, real OpenCode authentication, Messages gateway streaming, `permissionMode=auto`, and `SMOKE_OK`. Native subagent delegation and Claude PR publication remain pending. [Verification status](../../README.md#verification-status)
