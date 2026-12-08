# Shared execution library

The root Action imports this package directly. It is no longer a standalone public Action; `base-action/action.yml` has been removed.

## Execution contract

The shared runner owns normalized artifacts, lifecycle, cancellation, cleanup, and backend reduction. The root managed host supplies the fixed CLI, isolated workspace, and credentials. Claude and Codex role routing is resolved by the root Action; CodeBuddy remains native and single-model.

Current declarative flows use read-only scope plans from `config/flows/*.yml`: `comment` supplies a head snapshot and `pr-review` supplies head and diff. The legacy internal repository-context PR profile can additionally mount `/agent/base` and `/agent/review`; it is retained for compatibility and is not current-flow acceptance evidence. Both paths use a fixed internal workspace MCP exposing `Read`, `Glob`, and `Grep`. The shared backend layer must fail closed if it cannot enforce the workspace tool policy. User-provided MCP configuration, settings, schemas, and arguments remain unsupported.

## Backends

See the [backend index](backend/README.md) for provider-specific model and CLI configuration.

## References

- [Diagnostics and artifacts](diagnostics.md)
