# Backends

| Backend                   | Managed routing                                                                 | Additional internal code                       |
| ------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------- |
| [Claude](claude.md)       | Catalog role models, direct single/dual provider, or loopback Messages gateway  | Closed SDK candidate; not a public Action path |
| [Codex](codex.md)         | Catalog role models, direct single/dual provider, or loopback Responses gateway | Closed SDK candidate; not a public Action path |
| [CodeBuddy](codebuddy.md) | Native single-model CLI                                                         | Closed SDK candidate; not a public Action path |

Codex and Claude role models are strict `provider/model` references from [`src/providers/model-catalog.json`](../../../src/providers/model-catalog.json). Both roles are required. Equal models use a single-model route unless the provider requires a session header. Same-provider models use the provider directly when they share an effective key and need no custom header. Different providers, different same-provider keys, or session-header providers use a loopback gateway. CodeBuddy remains native and single-model.

## Workspace tools and legacy repository policy

| Backend   | Repository-mode allowlist                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex     | Three `mcp__workspace__*` tools; shell and unified execution follow explicit `shell.exec`, `apply_patch` follows `write`, and native subagents inherit workspace tools in `pr-review`. Web, hooks, apps, plugins, and memory tools are disabled. |
| Claude    | Three `mcp__workspace__*` tools in repository mode with `dontAsk`; built-in tools empty; `Agent`, `Task`, `ToolSearch`, and conversation tools disallowed.                                                                                       |
| CodeBuddy | Three `mcp__workspace__*` tools with `dontAsk` via the fixed `ToolSearch`/`DeferExecuteTool` wrappers; filesystem and execution built-ins are excluded.                                                                                          |

Current declarative flows use the same host-fixed allowlist for their configured read-only scopes. The table also describes the legacy internal repository-context mode retained for pre-flow compatibility; it is not current-flow acceptance evidence. Neither path creates a public MCP/settings interface, and the host must fail before the model request if the pinned backend cannot enforce the allowlist or child policy. See [Declarative flows](../../actions/root-action.md#declarative-flows).

[Shared runner and managed layout](../README.md) · [Verification status](../../README.md#verification-status)
