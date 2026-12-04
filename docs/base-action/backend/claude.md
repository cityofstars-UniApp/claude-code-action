# Claude backend

Claude is the direct root and standalone Action default. The compatibility installer pins Claude Code `2.1.332`. A supplied `path_to_claude_code_executable` uses that executable. The distribution uses `@anthropic-ai/claude-agent-sdk` `0.3.333`. The separate closed SDK registry profile records CLI `2.1.333`.

## Configuration and execution

The compatibility path invokes the SDK with the selected CLI, prompt, settings, environment, and parsed `claude_args`. It can authenticate with an API key, OAuth token, workload identity federation, or a supported cloud provider route. Legacy Issue steps use federation. When the gateway is off, the reusable Claude step takes an API key or OAuth token.

The bundled workflows supply `--permission-mode auto` and workflow-specific tool rules. Root Action protections include actor checks and restored trusted project configuration where applicable. Standalone callers supply a trusted working directory and prompt. Read the [root Action input reference](../../actions/root-action.md#inputs-and-runtime-mapping), [setup guide](../../setup.md#workload-identity-federation), and [security guide](../../security.md).

## Managed Claude Messages gateway

Set `claude_gateway_enabled: "true"`, supply the exact Allin AI model ID in `claude_gateway_main_model`, and provide both `claude_main_api_key` and `claude_subagent_api_key`. The host runs a loopback Messages gateway that routes the configured main model to Allin AI and the fixed `deepseek-v4.1-flash` subagent model to OpenCode Go. The host keeps the upstream keys and gives Claude Code a per-run loopback token. The workflow supplies `--permission-mode auto`.

The PR mention and automatic review workflows default to Codex. When the repository selects Claude, both use the managed gateway and run Claude Code in an isolated empty workspace. The host validates and publishes the PR response. Gateway-enabled ordinary Issue comments use the managed task branch path, and gateway-enabled reusable tasks use a read-only workspace. Hosted acceptance is pending. [Managed PR modes](../../actions/root-action.md#managed-pr-modes) · [Verification status](../../README.md#verification-status)
