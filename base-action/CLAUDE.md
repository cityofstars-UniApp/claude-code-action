# CLAUDE.md

These notes cover the standalone `base-action` package and its shared library.
Read the [repository instructions](../AGENTS.md) and [package contribution guide](CONTRIBUTING.md).
Commands below run from `base-action/` unless marked otherwise.

The [root Action](../docs/actions/root-action.md) imports this package's TypeScript directly.
Its managed CLI host owns installation, isolation, credentials, and publication.
That path is separate from the standalone composite's legacy Claude contract
and closed backend-neutral SDK candidate. Do not use the managed host to infer
standalone SDK capabilities.

## Common Commands

### Development commands (offline)

- Type check: `bun run typecheck`
- Format: `bun run format`
- Check formatting: `bun run format:check`
- Run this package's test suite: `bun test`
- Run one file: `bun test test/run-agent.test.ts`
- Install dependencies: `bun install`

From the repository root, select this package explicitly:

```bash
bun test --cwd base-action test/index.test.ts test/action-inputs.test.ts \
  test/run-agent.test.ts test/prepare-prompt.test.ts test/legacy-inputs.test.ts \
  test/contracts.test.ts test/artifact-writer.test.ts --only-failures
bun test test/action-metadata.test.ts base-action/test/readme.test.ts \
  --test-name-pattern '^(?!.*should let Bun clean up when the step is interrupted).*$'
```

These are focused offline checks: the first runs standalone contract and runtime
tests, and the second checks root Action metadata and the standalone README.
The second command filters the Windows timing-sensitive SIGINT cases; it does
not replace their assertions or qualify process-tree control.

The SDK transmission harness is explicit-only and is not named `*.test.ts`
because it must not share a process with tests that call `mock.module()`:

```bash
# From the repository root (the `./` makes Bun treat it as a path):
bun test ./base-action/test/sdk-qualification.ts
```

It needs all three pinned SDKs under `base-action/node_modules` (one unified
install) and a Node.js 22.15+/23.5+ on `PATH` for the Codex entry proxy. It
drives real SDKs against fake CLIs; it does not prove a real model, credential,
policy or GitHub run.

### Legacy action testing (network/model, not the offline harness)

- `./test-local.sh` runs `act` with `ANTHROPIC_API_KEY` and needs Docker,
  network and a real model key.
- `./test-mcp-local.sh` has the same requirements plus a live MCP test.
- `bun test test/prepare-prompt.test.ts` remains a valid targeted legacy test.

Do not use `test-local.sh` or `test-mcp-local.sh` as evidence for an offline
distribution check.

## Architecture Overview

`action.yml` is a composite action:

1. Install Node/Bun, then `bun install --production` in the action directory.
   That one install provides all three pinned SDKs as ordinary dependencies;
   each copy of the package keeps its own `node_modules` and never resolves one
   from a parent checkout.
2. Run `src/input-preflight.ts`, which normalizes the raw inputs and publishes
   only the contract mode (`legacy-claude` or `agent`). It never writes,
   exports or sets up a credential and never creates the prompt file.
3. Run the Claude installer only when the mode is `legacy-claude`. The legacy
   installer pins Claude Code `2.1.332`; a backend-neutral run downloads
   nothing first.
4. Run `src/index.ts` as the `run_claude` step with `exec bun ...` so the
   runner's signal reaches Bun.

`src/index.ts` (`runAction()`):

- `src/action-inputs.ts` collects `INPUT_*` values.
- `src/compat/legacy-inputs.ts` normalizes both contracts. Defaults
  (`agent_backend: claude`, `install_policy: auto`, `agent_args: []`,
  `capture_native_output: false`, empty `agent_config`) stay on the legacy
  Claude path.
- Legacy path: `setupWorkloadIdentity()` -> `validateEnvironmentVariables()`
  -> `setupClaudeCodeSettings()` -> `installPlugins()` -> `preparePrompt()` ->
  `runClaude()`; finally it stops workload identity refresh. It publishes the
  four historical outputs and keeps the fixed JSON-array execution file.
- Agent path: requires a `TrustedHostContext`, checks the candidate registry,
  then calls `runAgent()`. The registry keeps every backend/platform/profile
  combination `candidate` with `realControlVerified: false`, so production
  refuses this path before any backend is prepared. The configuration gate is
  also not open: `AGENT_HOST_POLICY_FILE` exists only as a documented shape, the
  composite action never builds a host, and `agent_config` cannot supply one.
  The agent path publishes
  `backend`, `run_status`, `result_file`, `events_file`,
  `native_execution_file` and applicable session/structured outputs; it never
  projects into the legacy Claude array.

Supporting modules:

- `src/backends/registry.ts`: fixed SDK/CLI pins, the candidate support matrix,
  and `resolveSdkModule()`. All three SDKs are dependencies of the owning
  distribution package, so resolution is
  `<distribution root>/node_modules/<package>` only. A directly used
  base-action roots at this package; the outer action passes its own
  distribution root. There is no upward fallback, `PATH` lookup, second layout
  or install during resolution. Links are followed only while their real paths
  stay inside that `node_modules`, and the manifest and declared entry must
  resolve inside the canonical package; a realpath failure or escape fails
  instead of falling back.
- `src/backends/{claude,codex,codebuddy}/`: adapters and execution. Each
  adapter requires `install_policy: preinstalled`, an explicit executable path
  and the exact registry CLI pin. `auto`/`managed` are refused as unavailable.
  The SDK is imported dynamically from its resolved package only when that
  backend runs; that import does not select, download or prepare an install.
- `src/contracts/` and `src/contracts/schemas.ts`: typed request/outcome
  contracts and validation.
- `src/artifacts/writer.ts`: one run directory with `result.json`,
  append-only `events.jsonl` and optional filtered `private/native.jsonl`.
- `src/runtime/`: executable resolution, process and cleanup helpers.
- `src/cancel.ts`: Linux signal bridge for `exec bun`; real process-tree
  control is still unverified. On Windows it does not discover descendants and
  relies on the runner's console signals.
- `scripts/prepare-sdk.ts`: operator-only SDK preparation from the one committed
  manifest and lockfile. The `<backend>` argument is accepted for compatibility
  but does not limit the install: one invocation prepares all three pins. It is
  never imported by `src/`, and execution never calls it.

`runAgent()` owns backend initialization and finalization; legacy `runClaude()`
stays execute-only. Do not add a public `skipSetup` switch or a resolvable
"already prepared" runtime that bypasses preflight.

## Provider Authentication

- Legacy Claude: Anthropic API key, Claude OAuth token, workload identity
  federation, or Bedrock/Vertex/Foundry routing, in the existing priority
  order.
- Agent contract: credentials must be explicitly authorized by the host and
  filtered for the selected backend; there is no generic `api_key` input.
  Production remains closed, and CodeBuddy credential reading is not qualified.
  Credential authorization is not isolation: it says nothing about filesystem,
  process or network controls.
- GitHub credentials are a separate authorization. Do not assume the GitHub
  token, a personal CLI login or `GH_TOKEN` provides a sandbox.

## Testing Strategy

- Unit/contract tests are offline and use fake backends, fake SDKs or fake CLIs.
- Root tests live in the repository's `test/`; this package's tests live in
  `base-action/test/`. Use `--cwd base-action` (or `cd base-action`) for the
  package, otherwise the root package's configuration applies.
- Metadata tests parse `action.yml` and assert step IDs, ordering, output
  targets and that the Claude installer runs only for `legacy-claude`.
- The README test requires every declared input to appear in the Inputs table
  in the same order and checks that all thirteen backend-neutral inputs are
  marked `candidate`.
- `test/sdk-qualification.ts` is explicit-only, as described above. It requires
  the three pinned SDKs in this package's unified `node_modules` and must not
  be part of a default run that mocks an SDK. A default `bun test` must stay
  green without it.
- Real GitHub events, OIDC, deployed MCP servers, Windows runners and model
  requests are deferred. Local MCP protocol tests use linked in-memory
  transports and a loopback REST stand-in; they do not qualify a deployment.
  Do not claim real-service support based on offline tests or fake CLIs.

## Important Technical Details

- Legacy `execution_file` is the fixed `RUNNER_TEMP/claude-execution-output.json`
  JSON array. `normalized-v1` points `execution_file` at `result.json` (an
  object), and `result_file`/`events_file` are authoritative. A missing result
  is not reported as an empty array.
- `structured_output` is read by field presence; `false`, `0` and `null`
  survive. A value that failed local schema validation is not published.
- Codex: a `turn.failed` event is a failure even with exit code 0, and the
  candidate adapter refuses resume because its session store cannot be isolated
  from the run-local state.
- CodeBuddy: the candidate adapter refuses resume because `persistSession` is
  false; there is no prior state to continue. A stream without a valid terminal
  result is a `PROTOCOL_ERROR`; iteration end is not success.
- MCP: Claude validates required-server readiness; the Codex and CodeBuddy
  candidate adapters refuse MCP definitions/readiness. MCP protocol
  compatibility is not process isolation.
- CodeBuddy `0.3.308`: `outputFormat` is declared but never rendered into
  argv, so the adapter refuses `output_schema_file` instead of passing an
  unverified `--json-schema` through `extraArgs`. A silent child cannot be
  bounded through the public SDK API, and `interrupt()` acknowledgement does
  not stop the process.
- Windows: `persistence` and `processTreeControl` are `unsupported`; POSIX modes
  are not NTFS ACLs. Native capture/private storage requires host verification.
  No Windows support should be claimed.
- Never run an installer or SDK preparation during an agent execution. Keep the
  checked-in locks byte-identical and use `--offline` for distribution checks;
  a missing cache is a recorded failure, not permission to use the network.
