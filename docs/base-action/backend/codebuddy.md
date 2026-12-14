# CodeBuddy backend

The root Action's managed path installs and checks CodeBuddy CLI `2.188.1` on Linux x64. Its execution environment includes `CODEBUDDY_API_KEY` from Action input `codebuddy_api_key`; `CODEBUDDY_INTERNET_ENVIRONMENT=internal` selects the domestic endpoint, while other values use the international endpoint. CodeBuddy is the only backend that installs its platform optional dependencies, because those packages provide the CLI tool/terminal runtime. The Action owns a temporary home, trusts the hosted runner CA through the system bundle, and wraps the process with Bubblewrap. The separate closed SDK profile uses `@tencent-ai/agent-sdk` `0.3.308` with its bundled CLI `2.188.0`. [Managed host](../../../src/managed-agent.ts) · [Execution contract](../README.md#execution-contract)

## Runtime environment

The generated table is the documentation source for the managed CodeBuddy process environment and model argument.

<!-- BEGIN GENERATED: codebuddy-runtime-environment -->

| Runtime setting                  | Action and repository source                                                                                                     | Managed CLI behavior                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `CODEBUDDY_API_KEY`              | Secret `CODEBUDDY_API_KEY` mapped to Action input `codebuddy_api_key`                                                            | Injected only into the selected CodeBuddy managed process. The value is never rendered in documentation or logs.      |
| `CODEBUDDY_INTERNET_ENVIRONMENT` | Repository variable `CODEBUDDY_INTERNET_ENVIRONMENT` mapped to Action input `codebuddy_internet_environment`; default `internal` | Injected only into the CodeBuddy CLI environment. The CLI has no documented argument for this setting.                |
| `NODE_USE_SYSTEM_CA`             | Host fixed setting                                                                                                               | Allows Node runtimes that support system certificates to trust the hosted runner CA store.                            |
| `NODE_EXTRA_CA_CERTS`            | Host fixed setting: `/etc/ssl/certs/ca-certificates.crt`                                                                         | Explicit CA bundle available read-only inside Bubblewrap for bundled Node runtimes. TLS verification remains enabled. |
| CLI model                        | Action input `model` (ordinary workflows map `CODEBUDDY_MODEL`; the reusable workflow exposes `codebuddy_model`)                 | A non-empty value adds `--model <value>`; an empty value leaves the CodeBuddy CLI default model unchanged.            |

<!-- END GENERATED: codebuddy-runtime-environment -->

## Managed CLI arguments

```text
codebuddy --print --verbose --output-format stream-json --input-format stream-json
  [--no-session-persistence] --strict-mcp-config --setting-sources user
  --settings '{"sandbox":{"enabled":false}}'
  --permission-mode MODE --tools TOOLS --allowedTools TOOLS [--model MODEL]
```

The host sends a JSON user message on stdin and reduces the streamed responses. Current declarative `comment` and `pr-review` flows use read-only scopes, `dontAsk`, native `Glob`/`Read`/`Grep`, and the required result MCP; they do not configure the workspace MCP. Current flows retain a verified session for at most one Result MCP resume turn, so `--no-session-persistence` is omitted. Non-flow runs use `--no-session-persistence`. CodeBuddy may still emit `control_request(can_use_tool)` in headless stream mode; the host answers each request and allows only a tool named in the fixed allowlist for that profile. The outer Bubblewrap policy remains the write and filesystem boundary. The input `model` adds `--model` when supplied. The host handles process cleanup and terminal status. [CLI argument builder](../../../base-action/src/backends/cli-stream.ts) · [Verification status](../../README.md#verification-status)

## Tools and legacy repository context

Current declarative flows use native `Glob`, `Read`, and `Grep` tools plus the required result MCP:

- `mcp__result__submit_result`
- `mcp__result__update_result`

The legacy repository-context mode instead uses `dontAsk` with strict inline MCP configuration and only these workspace tools:

- `mcp__workspace__Read`
- `mcp__workspace__Glob`
- `mcp__workspace__Grep`

CodeBuddy reaches MCP tools through its fixed `ToolSearch` and `DeferExecuteTool` dispatch wrappers. In the legacy repository-context mode, the built-in tool filter exposes only those wrappers, while filesystem, shell, write, web, task, and agent tools are excluded. Current flows use only the native and MCP tools compiled from their checked-in YAML. The inline settings permission list for the legacy mode contains only the three workspace tools and the two wrappers. Its enforced execution boundary is the CLI's fixed tool filter plus its deferred-tool registry, which contains only the workspace tools; forcing `DeferExecuteTool` to target `Bash` fails as unavailable. The legacy mode also disallows `Agent` and `Task`, keeps trusted project memory enabled for the head snapshot, and denies any observed control request outside the approved set.

Workspace `Read` is a UTF-8 text-only subset with `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is tracked by Issue #71.

The workspace server is started through a host-owned launcher. The launcher itself inherits the backend process environment, but it starts a new MCP server process with a minimal replacement environment rather than forwarding that environment. The server therefore receives no GitHub or model credentials and still fails closed if a sensitive variable reaches it. If the pinned CLI cannot preserve this policy, current flow or legacy repository mode fails before the model request rather than falling back to the normal read/write tool set.

## Verification

A GitHub-hosted explicit `@agent review-pr` run [49155894125](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49155894125) selected CodeBuddy, skipped the Codex and Claude steps, exercised the full v2 multi-Reviewer graph with `deepseek-v4.1-flash`, and published [review 6321992598](https://github.com/cityofstars-UniApp/claude-code-action/pull/129#pullrequestreview-6321992598) at head `0ebc24a5f3b9641149745ab3b673289b6eeaf4fa`. The artifact `agent-diagnostics-codebuddy-49155894125-1` records all selected stages as successful, publication status `published`, and no credential-pattern matches. The separate real-model WSL harness is recorded in [Hosted acceptance: Issue #101](../../guides/hosted-acceptance-issue-101.md).
