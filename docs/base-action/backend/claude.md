# Claude backend

Managed Claude uses the root Action's fixed CLI and role model pair. The host resolves `CLAUDE_MAIN_MODEL` and `CLAUDE_SUBAGENT_MODEL` from the reviewed catalog, then starts a loopback Anthropic Messages gateway when the providers or role keys require it.

The CLI receives only the selected direct provider token or a per-run loopback token. Upstream role keys remain in the host. Normal managed runs use `--permission-mode auto`; repository review mode uses `--permission-mode dontAsk`. Both use strict MCP configuration and no session persistence.

## Repository review context

Repository-mode PR review passes one inline MCP configuration containing only the host-owned `review_context` server. Claude receives an empty built-in tool set (`--tools ""`) and only these tools:

- `mcp__review_context__list_files`
- `mcp__review_context__search_text`
- `mcp__review_context__read_file`
- `mcp__review_context__list_review_files`
- `mcp__review_context__read_review_file`

The host disallows `Agent`, `Task`, `EndConversation`, and `ToolSearch`, disables project memory loading with `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, and validates the init event's `dontAsk` permission mode and model. Any permission or model mismatch fails the run. The server itself has no GitHub or model credentials and fails closed if sensitive environment variables are inherited.

Legacy direct-provider Claude Action inputs are not part of this repository's public interface.
