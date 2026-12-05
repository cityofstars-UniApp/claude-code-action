# Shared execution library

This directory contains the shared TypeScript runner used directly by the root Action. It is not a standalone GitHub Action.

The root Action owns GitHub event handling, permissions, the fixed CLI installation, the isolated workspace, role-model routing, loopback gateways, timeout, cancellation, diagnostics, and publication. This package owns the normalized contracts, artifact writer, CLI stream reduction, and runner lifecycle.

## Development

Use Bun from the repository root:

```bash
bun test
bun run typecheck
bun run format:check
```

The managed host is Linux x64 only. Unit tests use injected hosts, fake CLIs, and fake upstreams; they do not require provider credentials.
