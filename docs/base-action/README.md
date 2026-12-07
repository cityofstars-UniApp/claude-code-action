# Shared execution library

The root Action imports this package directly. It is no longer a standalone public Action; `base-action/action.yml` has been removed.

## Execution contract

The shared runner owns normalized artifacts, lifecycle, cancellation, cleanup, and backend reduction. The root managed host supplies the fixed CLI, isolated workspace, and credentials. Claude and Codex role routing is resolved by the root Action; CodeBuddy remains native and single-model.

Repository-mode PR review is the one managed profile that mounts a non-empty read-only context. The host supplies `/agent/workspace` (head and cwd), `/agent/base` (auxiliary base), and `/agent/review` (aggregate diff and patches), plus a fixed internal workspace MCP exposing `Read`, `Glob`, and `Grep`. The shared backend layer must fail closed if it cannot enforce the workspace tool policy. User-provided MCP configuration, settings, schemas, and arguments remain unsupported.

## Backends

See the [backend index](backend/README.md) for provider-specific model and CLI configuration.

## References

- [Diagnostics and artifacts](diagnostics.md)
