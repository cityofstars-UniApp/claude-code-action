# Test MCP Servers (`test-mcp-servers.yml`)

[Workflow YAML](../../.github/workflows/test-mcp-servers.yml) | [Base Action reference](../actions/base-action.md)

## Purpose

Verify MCP server loading through both the checked-in `.mcp.json` and the `--mcp-config` argument.

## Trigger and filters

Runs on pull requests, manual dispatch, and `workflow_call`. Both jobs run only for a non-PR event or a PR whose head repository is this repository; fork PRs skip them.

## Runner and jobs

Two parallel jobs use `ubuntu-24.04-firewall`. After a SHA-pinned checkout, both install Bun with the pinned setup action, install root dependencies, and install dependencies in `base-action/test/mcp-test`. `test-mcp-integration` loads the test directory's `.mcp.json`; `test-mcp-config-flag` passes an inline stdio server configuration to `--mcp-config`.

## Permissions and authentication

The workflow grants `contents: read` and `id-token: write`. Authentication uses the GitHub OIDC federation variables, and `ANTHROPIC_MODEL` is pinned to `claude-opus-5`.

## Process and result

Both runs use `--permission-mode auto` and allow only `mcp__test-server__test_tool`. The jobs parse the execution JSON and require the `test-server` registration, a tool-use event, and the expected `Test tool response`. Any missing event or failed tool call fails the job.

## Governance

- **Source of truth:** the linked YAML and [Base Action reference](../actions/base-action.md).
- **Security boundary:** keep MCP execution on the firewall runner and allow only the specific test tool needed by the test.
- **Change review:** the test server and dependency installs add network and process execution; keep their hosts in the allow list and avoid importing untrusted MCP configuration.
