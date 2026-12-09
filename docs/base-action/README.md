# Shared execution library

The root Action imports this package directly. It is no longer a standalone public Action; `base-action/action.yml` has been removed.

## Execution contract

The shared runner owns normalized artifacts, lifecycle, cancellation, cleanup, and backend reduction. The root managed host supplies the fixed CLI, isolated workspace, and credentials. Claude and Codex role routing is resolved by the root Action; CodeBuddy remains native and single-model.

Current declarative entry-point flows use read-only scope plans from `config/flows/*.yml`: `comment` supplies a head snapshot and `pr-review-multi` supplies one head/diff snapshot shared by all review stages. The legacy single-stage `pr-review` configuration retains the same read-only head/diff scope for compatibility callers. Codex accesses those scopes through host-owned `workspace` and `result` MCP servers. Claude and CodeBuddy use their native `Glob`, `Read`, and `Grep` tools plus the required host-owned `result` MCP server; they do not use the workspace MCP server in current flows. The legacy internal repository-context PR profile can additionally mount `/agent/base` and `/agent/review` and uses the fixed workspace MCP server; it is retained for compatibility and is not current-flow acceptance evidence. The shared backend layer must fail closed if it cannot enforce the selected tool policy. User-provided MCP configuration, settings, schemas, and arguments remain unsupported.

## Backends

See the [backend index](backend/README.md) for provider-specific model and CLI configuration.

## References

- [Diagnostics and artifacts](diagnostics.md)
