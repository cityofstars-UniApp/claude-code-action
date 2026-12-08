# Claude backend

Managed Claude uses the root Action's fixed CLI and role model pair. The host resolves `CLAUDE_MAIN_MODEL` and `CLAUDE_SUBAGENT_MODEL` from the reviewed catalog, then starts a loopback Anthropic Messages gateway when the providers or role keys require it.

The CLI receives only the selected direct provider token or a per-run loopback token. Upstream role keys remain in the host. Legacy non-flow managed runs use `--permission-mode auto` and `--no-session-persistence`; current declarative flows and the legacy repository review mode use `--permission-mode dontAsk`. Both use strict MCP configuration. Declarative flows retain a verified session so the host can perform at most one Result MCP resume turn; the legacy repository mode remains non-persistent.

## Tools and legacy repository context

Current declarative flows use native Claude `Read`, `Glob`, and `Grep` tools and configure the host-owned `result` MCP server. They do not configure the workspace MCP server. The result server exposes:

- `mcp__result__submit_result`
- `mcp__result__update_result`

The result server validates one in-memory draft and exposes no GitHub write credential to Claude. Current flow tools follow the selected YAML allowlist.

The legacy repository-context mode instead configures only the host-owned `workspace` server with `mcp__workspace__Read`, `mcp__workspace__Glob`, and `mcp__workspace__Grep`. It keeps Claude's built-in tools empty for that mode. The workspace server accepts absolute paths only within the mounted head, base, and review roots; it rejects path escape, symlinks, `.git`, binary reads, oversized files, and budget violations.

Legacy workspace MCP `Read` is a UTF-8 text-only subset with `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is tracked by Issue #71.

In the legacy repository-context mode, the host disallows `Agent`, `Task`, `EndConversation`, and `ToolSearch`. Both profiles keep trusted project memory enabled for the head snapshot and validate the init event's `dontAsk` permission mode and model. Any permission or model mismatch fails the run. The workspace or result server has no GitHub write credential and fails closed if sensitive environment variables are inherited.

Legacy direct-provider Claude Action inputs are not part of this repository's public interface.
