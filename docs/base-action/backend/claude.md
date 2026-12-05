# Claude backend

Managed Claude uses the root Action's fixed CLI and role model pair. The host resolves `CLAUDE_MAIN_MODEL` and `CLAUDE_SUBAGENT_MODEL` from the reviewed catalog, then starts a loopback Anthropic Messages gateway when the providers or role keys require it.

The CLI receives only the selected direct provider token or a per-run loopback token. Upstream role keys remain in the host. The managed CLI uses `--permission-mode auto`, strict empty MCP configuration, no session persistence, and the configured model pair.

Legacy direct-provider Claude Action inputs are not part of this repository's public interface.
