# Claude backend

Claude is the direct root and standalone Action default. The built-in PR workflows select its compatibility path. The compatibility installer pins Claude Code `2.1.332`. A supplied `path_to_claude_code_executable` uses that executable. The distribution uses `@anthropic-ai/claude-agent-sdk` `0.3.333`. The separate closed SDK registry profile records CLI `2.1.333`.

## Configuration and execution

The compatibility path invokes the SDK with the selected CLI, prompt, settings, environment, and parsed `claude_args`. It can authenticate with an API key, OAuth token, workload identity federation, or a supported cloud provider route. The repository Issue and PR steps use federation. The reusable step takes an API key or OAuth token.

The bundled workflows supply `--permission-mode auto` and workflow-specific tool rules. Root Action protections include actor checks and restored trusted project configuration where applicable. Standalone callers supply a trusted working directory and prompt. Read the [root Action input reference](../../actions/root-action.md#inputs-and-runtime-mapping), [setup guide](../../setup.md#workload-identity-federation), and [security guide](../../security.md).
