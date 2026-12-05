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

Managed Issue tasks publish a task branch when a successful run changes files. Reusable managed tasks use a read-only snapshot and return scalar status outputs.

Managed PR tasks have two host-selected context modes. `diff`, the default, analyzes a bounded host-provided diff in an empty read-only workspace. `repository` materializes exact base/head commits without `.git`; the head snapshot is `/agent/workspace` and the agent cwd, the base snapshot is auxiliary evidence at `/agent/base`, and `/agent/review` contains the complete aggregate base-to-head diff and per-file patches. The model reaches this context only through a host-fixed internal MCP server with list/search/read tools. There is no shell, write, test, build, network, GitHub-write, or Git-mutation access.

In both modes, the host validates the result and current repository/base/head/open state before publishing a reply or `COMMENT` review. The model cannot push, approve, block, or merge. Stale, invalid, timed-out, or cancelled results are not published.

Windows local verification covers gateway substitutes, managed CLI fixtures, workflow selection, snapshot/tool-policy fixtures, and workflow hardening. GitHub-hosted runs additionally verified CodeBuddy/Codex Issue execution, Codex native main-to-subagent delegation, Claude Messages connectivity, Codex PR diff-mode review and mention publication, and stale-head rejection. Codex repository-context automatic review passed hosted cross-file and small-PR acceptance. Claude and CodeBuddy repository-context acceptance remain blocked because their current model configurations emit DSML tool-call text rather than native tool calls. Claude PR paths, reusable tasks, and changed-file branch delivery also remain pending. Local fixtures and skipped jobs are not hosted acceptance. [Verification status](README.md#verification-status)

[Historical design and validation records](history/MULTI_CLI_ARCHITECTURE.md)
