# Backends

| Backend                   | Managed routing                                                                 | Additional internal code                       |
| ------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------- |
| [Codex](codex.md)         | Catalog role models, direct single/dual provider, or loopback Responses gateway | Closed SDK candidate; not a public Action path |
| [CodeBuddy](codebuddy.md) | Native single-model CLI                                                         | Closed SDK candidate; not a public Action path |

The built-in Fake backend is reserved for local and integration tests. Repository workflow selectors offer Codex and CodeBuddy.

Codex role models are strict `provider/model` references from [`src/providers/model-catalog.json`](../../../src/providers/model-catalog.json). Both roles are required. Equal models use a single-model route unless the provider requires a session header. Same-provider models use the provider directly when they share an effective key and need no custom header. Different providers, different same-provider keys, or session-header providers use a loopback gateway. CodeBuddy remains native and single-model.

## Current declarative flow access

| Backend   | File access                                                          | Publication MCP |
| --------- | -------------------------------------------------------------------- | --------------- |
| Codex     | Host-owned `workspace` MCP with `Glob`, `Read`, and `Grep`           | `result` MCP    |
| CodeBuddy | Native `Glob`, `Read`, and `Grep`; no workspace MCP in current flows | `result` MCP    |

All three current flows use the host-owned Result MCP for validated publication. Codex also requires the workspace MCP; CodeBuddy keeps native file tools inside the Bubblewrap scope mounts.

## Legacy repository policy

| Backend   | Repository-mode allowlist                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex     | Three `mcp__workspace__*` tools; shell and unified execution follow explicit `shell.exec`, `apply_patch` follows `write`, and native subagents inherit workspace tools in `pr-review`. Web, hooks, apps, plugins, and memory tools are disabled. |
| CodeBuddy | Three `mcp__workspace__*` tools with `dontAsk` via the fixed `ToolSearch`/`DeferExecuteTool` wrappers; filesystem and execution built-ins are excluded.                                                                                          |

The table above describes only the legacy internal repository-context mode retained for pre-flow compatibility; it is not current-flow acceptance evidence and is not used to select current review scope. The policy is host-fixed and does not create a public MCP/settings interface. Legacy repository mode must fail before the model request if the pinned backend cannot enforce the allowlist or child policy. See [Declarative flows](../../actions/root-action.md#declarative-flows).

[Shared runner and managed layout](../README.md) · [Verification status](../../README.md#verification-status)
