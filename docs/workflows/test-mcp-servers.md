# Test MCP Servers (`test-mcp-servers.yml`)

[Workflow YAML](../../.github/workflows/test-mcp-servers.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Verify MCP server loading through both the checked-in `.mcp.json` and the `--mcp-config` argument.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event               | Activity types | Filters                    |
| ------------------- | -------------- | -------------------------- |
| `pull_request`      | —              | All/default activity       |
| `workflow_dispatch` | —              | Manual dispatch            |
| `workflow_call`     | —              | Reusable workflow contract |

<!-- END GENERATED: workflow-triggers -->

The job conditions allow manual and reusable runs and skip pull requests from forks.

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** `contents`: `read`<br>`id-token`: `write`

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                    | Runner                  | Needs | Declared permissions | Condition / reusable call                                                                                         |
| ---------------------- | ----------------------- | ----- | -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `test-mcp-integration` | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |
| `test-mcp-config-flag` | `ubuntu-24.04-firewall` | —     | Not declared         | if: `github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name == github.repository` |

**Action calls**

| Job / step                                                                              | Action reference                                             | Declared condition |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------ |
| `test-mcp-integration` / Checkout repository                                            | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`  | —                  |
| `test-mcp-integration` / Setup Bun                                                      | `oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6` | —                  |
| `test-mcp-integration` / `claude-test`<br>Run Claude Code with MCP test                 | `./base-action`                                              | —                  |
| `test-mcp-config-flag` / Checkout repository                                            | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`  | —                  |
| `test-mcp-config-flag` / Setup Bun                                                      | `oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6` | —                  |
| `test-mcp-config-flag` / `claude-config-test`<br>Run Claude Code with --mcp-config flag | `./base-action`                                              | —                  |

<!-- END GENERATED: workflow-jobs -->

Both jobs install root dependencies and dependencies in `base-action/test/mcp-test`. `test-mcp-integration` loads the test directory's `.mcp.json`; `test-mcp-config-flag` passes an inline stdio server configuration to `--mcp-config`.

## Permissions and authentication

The generated declarations are complete. Authentication uses the GitHub OIDC federation variables, and `ANTHROPIC_MODEL` is pinned to `claude-opus-5`.

## Process and result

Both runs use `--permission-mode auto` and allow only `mcp__test-server__test_tool`. The jobs parse the execution JSON and require the `test-server` registration, a tool-use event, and the expected `Test tool response`. Any missing event or failed tool call fails the job.
