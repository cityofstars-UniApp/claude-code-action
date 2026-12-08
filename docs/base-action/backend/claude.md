# Claude backend

Managed Claude uses the root Action's fixed CLI and role model pair. The host resolves `CLAUDE_MAIN_MODEL` and `CLAUDE_SUBAGENT_MODEL` from the reviewed catalog, then starts a loopback Anthropic Messages gateway when the providers or role keys require it.

The CLI receives only the selected direct provider token or a per-run loopback token. Upstream role keys remain in the host. Legacy non-flow managed runs use `--permission-mode auto` and `--no-session-persistence`; current declarative flows and the legacy repository review mode use `--permission-mode dontAsk`. Both use strict MCP configuration. Declarative flows retain a verified session so the host can perform at most one Result MCP resume turn; the legacy repository mode remains non-persistent.

## Workspace tools and legacy repository context

Current declarative flows pass one inline MCP configuration containing the host-owned `workspace` and `result` servers. The legacy repository-context mode configures only the `workspace` server. The workspace tools are:

- `mcp__workspace__Read`
- `mcp__workspace__Glob`
- `mcp__workspace__Grep`

Current flow allowlists also include `mcp__result__submit_result` and `mcp__result__update_result`. The result server validates one in-memory draft and exposes no GitHub write credential to Claude.

The workspace server accepts absolute paths only within the mounted head, base, and review roots. It rejects path escape, symlinks, `.git`, binary reads, oversized files, and budget violations. `Grep` uses structured arguments rather than a shell command.

Workspace `Read` is a UTF-8 text-only subset with `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is tracked by Issue #71.

In the legacy repository-context mode, the host disallows `Agent`, `Task`, `EndConversation`, and `ToolSearch`. Current flow tools follow the selected YAML allowlist. Both profiles keep trusted project memory enabled for the head snapshot and validate the init event's `dontAsk` permission mode and model. Any permission or model mismatch fails the run. The server itself has no GitHub or model credentials and fails closed if sensitive environment variables are inherited.

Legacy direct-provider Claude Action inputs are not part of this repository's public interface.
