# Multi-backend Action architecture

## Current implementation

Repository workflows and the root Action have separate defaults. Ordinary Issue `@agent` comments, PR `@agent` mentions, automatic PR reviews, and reusable prompt tasks use `AGENT_BACKEND`; an empty value means `codex`. Claude, Codex, and CodeBuddy are selectable peers. All Agent entry points use the managed runner. See [workflow routing](workflows/README.md) and [configuration](guides/configuration.md).

| Layer           | Responsibility                                                                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub workflow | Reject every actor or rerun except the triggering owner before runner allocation, check the fork, select a backend from the event or call, and pass named inputs to one literal Action step. Agent jobs use `ubuntu-24.04-firewall`. |
| Root Action     | Use the built-in job token for GitHub operations, validate the event and workspace, run the selected managed backend, and publish the normalized result.                                                                             |
| Managed CLI     | Install a fixed Linux x64 CLI, verify its version, start it under Bubblewrap, and supervise timeout, cancellation, cleanup, and normalized output.                                                                                   |
| Shared library  | Provide contracts, artifact writing, CLI stream reduction, and managed runner lifecycle. It has no standalone public Action entry point.                                                                                             |

Managed Codex and Claude resolve strict `provider/model` role references from [`src/providers/model-catalog.json`](../src/providers/model-catalog.json). One filled role copies to the other. Equal models use a single-model route unless the provider requires a session header. Same-provider models use the provider directly when they share an effective key and need no custom header. Different providers, different same-provider keys, or session-header providers use a loopback gateway. CodeBuddy remains native and single-model.

The Codex gateway translates model IDs to Responses routes and writes a versioned model catalog for the isolated CLI. The Claude gateway serves Anthropic Messages routes. In both cases the CLI receives only a direct provider token or a per-run loopback token, while the host retains upstream keys. See [Codex gateway](base-action/backend/codex.md#managed-codex-responses-gateway) and [Claude gateway](base-action/backend/claude.md#managed-messages-gateway).

Ordinary managed Issue comments run the read-only `comment` flow and publish one validated reply; they do not create, commit, or push a task branch. PR mention and automatic-review paths are read-only. Reusable managed tasks use a read-only snapshot. The legacy task-change implementation remains internal compatibility code and is not selected when a current workflow passes `flow_id`.

Declarative GitHub workflows select `flow_id: comment` or `flow_id: pr-review`. Each checked-in flow configuration declares read-only scope, prompt, registered native agents and skills, structured output, and publisher. The host materializes only selected head, base, and diff directories under Bubblewrap, starts a host-owned result MCP, and publishes only after full-result validation and freshness checks. The CLI receives no GitHub token.

Compilation resolves the output/publisher pair through one closed registration that owns the authoritative Result contract, validation schema, plan capabilities, and typed publication adapter. Unknown or incompatible capabilities fail before model execution or any GitHub write.

The host validates structured result items as they are submitted, keeps the draft in memory across at most one verified session resume, and performs one final publication write. Native subagents may not mutate the result draft. Target repository agent and MCP runtime configuration is removed before host-owned resources are installed, while project memory files remain in the snapshots and are loaded normally by the selected backend. This trust boundary matches the solo-maintained, owner-triggered deployment model and must be revisited before untrusted multi-contributor execution is supported.

Deterministic local and Linux verification covers flow schema and compilation, resource rendering, CLI argument construction, read-only scope and mount plans, Result MCP draft and broker behavior, workflow selection, generated documentation, and Bubblewrap multi-mount behavior. Hosted acceptance for the current declarative flows and Result MCP is pending in Issue #6; older branch, diff, and repository-context runs are component evidence only.

[Historical design and validation records](history/MULTI_CLI_ARCHITECTURE.md)
