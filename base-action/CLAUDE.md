# Base execution library notes

`base-action/` is an internal shared library used by `src/managed-agent.ts` and the root Action. Do not add a standalone composite Action here.

The production path is:

`root Action -> GitHub validation -> runManagedAgent() -> fixed CLI under Bubblewrap -> normalized artifacts`

Use Bun tests for contracts, artifact writing, CLI stream reduction, gateway routing, cancellation, and cleanup. Provider-backed smoke tests remain manual in `.github/workflows/agent-smoke-test.yml`.
