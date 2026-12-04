# Contributing to the standalone Base Action

Develop this package inside the same repository and `codex` worktree as the root Action. It has its own manifest, lockfile, and installed dependencies. The root Action also imports shared TypeScript from this directory, so changes to that code can affect both entry points.

## Local checks

From the repository root:

```bash
bun install --frozen-lockfile
bun install --cwd base-action --frozen-lockfile --ignore-scripts --omit optional
bun test --cwd base-action
bun run --cwd base-action typecheck
bun run --cwd base-action format:check
bun test base-action/test/readme.test.ts
```

For changes visible to the root Action, also run the relevant [root checks](../CONTRIBUTING.md#work-locally). Keep the standalone [input and output reference](README.md#inputs) aligned with this package's [Action metadata](action.yml).

The explicit [SDK qualification harness](README.md#local-offline-verification) is separate from tests that mock modules. It uses real SDKs with fake CLIs and is not hosted acceptance. The old `test-local.sh` and `test-mcp-local.sh` scripts run live Claude compatibility checks; they are not prerequisites for local development. See [package implementation notes](CLAUDE.md) for the contract and SDK constraints.
