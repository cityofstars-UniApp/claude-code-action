# CodeBuddy backend

The root Action's managed path installs and checks CodeBuddy CLI `2.188.1` on Linux x64. Its execution environment includes `CODEBUDDY_API_KEY` from Action input `codebuddy_api_key` and uses the international API host `www.codebuddy.ai`. The Action owns a temporary home and wraps the process with Bubblewrap. The separate closed SDK profile uses `@tencent-ai/agent-sdk` `0.3.308` with its bundled CLI `2.188.0`. [Managed host](../../../src/managed-agent.ts) · [Execution contract](../README.md#execution-contract)

## Managed CLI arguments

```text
codebuddy --print --verbose --output-format stream-json --input-format stream-json
  --no-session-persistence --strict-mcp-config --setting-sources user
  --permission-mode MODE --tools TOOLS --allowedTools TOOLS [--model MODEL]
```

The host sends a JSON user message on stdin and reduces the streamed responses. A managed Issue uses `acceptEdits` with `Read,Glob,Grep,Edit,Write,Bash`. An explicit task uses `default` with `Read,Glob,Grep` and a read-only snapshot. The input `model` adds `--model` when supplied. The host handles process cleanup and terminal status. [CLI argument builder](../../../base-action/src/backends/cli-stream.ts) · [Verification status](../../README.md#verification-status)
