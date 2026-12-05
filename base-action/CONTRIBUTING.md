# Contributing to the shared execution library

`base-action/` is the internal TypeScript runtime imported directly by the root Action. It is not a standalone GitHub Action and has no separate composite entry point. Changes here can affect all managed backends.

## Local checks

From the repository root:

```bash
bun test base-action/test
bun run typecheck
bun run format:check
bun run docs:check
```

For changes visible to the root Action, also run the relevant [root checks](../CONTRIBUTING.md#work-locally) and workflow hardening.

The shared runtime owns contracts, artifact writing, CLI stream reduction, managed lifecycle, cleanup, and diagnostics. Provider-specific managed behavior lives in `src/managed-agent.ts` and `src/providers/`; do not add a standalone Action or a direct-provider compatibility path here.
