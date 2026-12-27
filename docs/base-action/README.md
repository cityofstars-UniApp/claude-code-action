# Shared execution library

The root Action imports this package directly. It is no longer a standalone public Action; `base-action/action.yml` has been removed.

## Execution contract

The [compiled flow reference](../workflows/prompt-assembly/README.md) distinguishes read-only analysis from `implement` and `implement-pr`. Both implementation flows use an authorized writable Git checkout and Host-owned publication.

The shared runner owns normalized artifacts, lifecycle, cancellation, cleanup, and backend reduction. The root managed host supplies the fixed CLI, isolated workspace, and credentials. Codex role routing is resolved by the root Action; CodeBuddy remains native and single-model.

The two read-only entry points use scope plans from `config/flows/*.yml`: `comment` supplies a head snapshot and `pr-review` supplies one head/diff snapshot shared by all review nodes. Codex accesses those scopes through host-owned `workspace` and `result` MCP servers. CodeBuddy uses native `Glob`, `Read`, and `Grep` tools plus the required host-owned `result` MCP server; they do not use the workspace MCP server in current flows. The shared backend layer must fail closed if it cannot enforce the selected tool policy. User-provided MCP configuration, settings, schemas, and arguments remain unsupported.

## Backends

See the [backend index](backend/README.md) for provider-specific model and CLI configuration.

## References

- [Diagnostics and artifacts](diagnostics.md)
