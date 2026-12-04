# Multi-backend Action architecture

## Current implementation

Repository workflows and the root Action have separate defaults. Ordinary Issue `@agent` comments, PR `@agent` mentions, automatic PR reviews, and reusable prompt tasks use `AGENT_BACKEND`; an empty value means `codex`. Claude, Codex, and CodeBuddy are selectable peers. Legacy Issue event handling and direct Action calls retain the Claude compatibility path. See [workflow routing](workflows/README.md) and [configuration](guides/configuration.md).

| Layer                  | Responsibility                                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub workflow        | Select a backend from the event or call, check the actor and fork, and pass named inputs to one literal Action step. Agent jobs use `ubuntu-24.04-firewall`. |
| Root Action            | Use the built-in job token for GitHub operations, validate the event and workspace, run the selected managed backend, and publish the normalized result.     |
| Managed CLI            | Install a fixed Linux x64 CLI, verify its version, start it under Bubblewrap, and supervise timeout, cancellation, cleanup, and normalized output.           |
| Standalone Base Action | Preserve the Claude compatibility path and the backend SDK contracts. Candidate SDK adapters remain subject to qualification and trusted-host checks.        |

Managed Codex and Claude resolve strict `provider/model` role references from [`src/providers/model-catalog.json`](../src/providers/model-catalog.json). One filled role copies to the other. Equal models use a single-model route unless the provider requires a session header. Same-provider models use the provider directly when they share an effective key and need no custom header. Different providers, different same-provider keys, or session-header providers use a loopback gateway. CodeBuddy remains native and single-model.

The Codex gateway translates model IDs to Responses routes and writes a versioned model catalog for the isolated CLI. The Claude gateway serves Anthropic Messages routes. In both cases the CLI receives only a direct provider token or a per-run loopback token, while the host retains upstream keys. See [Codex gateway](base-action/backend/codex.md#managed-codex-responses-gateway) and [Claude gateway](base-action/backend/claude.md#managed-messages-gateway).

Managed Issue tasks publish a task branch when a successful run changes files. Reusable managed tasks use a read-only snapshot and return scalar status outputs. Managed PR tasks analyze a host-provided diff in an empty read-only workspace; the host validates the result and current head before publishing a reply or `COMMENT` review. The model cannot push, approve, block, or merge.

Windows local verification covers gateway substitutes, managed CLI fixtures, workflow selection, and workflow hardening. GitHub-hosted CodeBuddy and Codex ordinary Issue hello runs additionally verified installation, provider authentication, Bubblewrap isolation, cancellation/timeout handling, diagnostics, and the Codex gateway route. Actual subagent delegation, Claude, PR publication, reusable tasks, and changed-file branch delivery remain pending. [Verification status](README.md#verification-status)

[Historical design and validation records](history/MULTI_CLI_ARCHITECTURE.md)
