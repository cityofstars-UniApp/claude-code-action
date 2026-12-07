# Claude backend

Managed Claude uses the root Action's fixed CLI and role model pair. The host resolves `CLAUDE_MAIN_MODEL` and `CLAUDE_SUBAGENT_MODEL` from the reviewed catalog, then starts a loopback Anthropic Messages gateway when the providers or role keys require it.

The CLI receives only the selected direct provider token or a per-run loopback token. Upstream role keys remain in the host. Normal managed runs use `--permission-mode auto`; repository review mode uses `--permission-mode dontAsk`. Both use strict MCP configuration and no session persistence.

## Repository review context

Repository-mode PR review passes one inline MCP configuration containing only the host-owned `workspace` server. Claude receives an empty built-in tool set (`--tools ""`) and only these tools:

- `mcp__workspace__Read`
- `mcp__workspace__Glob`
- `mcp__workspace__Grep`

The workspace server accepts absolute paths only within the mounted head, base, and review roots. It rejects path escape, symlinks, `.git`, binary reads, oversized files, and budget violations. `Grep` uses structured arguments rather than a shell command.

Workspace `Read` is a UTF-8 text-only subset with `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is tracked by Issue #71.

The host disallows `Agent`, `Task`, `EndConversation`, and `ToolSearch`, keeps trusted project memory enabled for the head snapshot, and validates the init event's `dontAsk` permission mode and model. Any permission or model mismatch fails the run. The server itself has no GitHub or model credentials and fails closed if sensitive environment variables are inherited.

Legacy direct-provider Claude Action inputs are not part of this repository's public interface.
