# Claude Code Base Action

This is this repository's standalone composite Action. It runs the existing Claude compatibility contract by default for a caller-supplied prompt and trusted working directory. It does not subscribe to GitHub events or publish GitHub comments and branches on behalf of the caller.

| Path                            | How it is used                                                                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standalone Claude compatibility | Call [this package's Action](action.yml) directly for a trusted prompt and checkout. It preserves the legacy inputs and outputs below.                                                                                                                        |
| Standalone backend-neutral SDK  | The public input and output shapes are documented, but execution remains a closed candidate. The standalone YAML does not supply a trusted host.                                                                                                              |
| Root Action managed CLI         | The [root Action](../docs/actions/root-action.md) imports shared TypeScript directly and supplies its own managed CLI host. It does not invoke this package's composite YAML. Use the root entry point for the fork's Issue, PR, and reusable workflow paths. |

## Trust model

The standalone compatibility path runs Claude Code and setup in the caller's working directory. Assume Claude can read project configuration such as `.claude/`, `CLAUDE.md`, and `.mcp.json`. This Action does not check the actor's repository permissions, reject forks, or restore trusted PR configuration on its own. Use a trusted checkout and prompt, minimize permissions, and keep model credentials in secrets. For the fork's guarded GitHub event paths, see [repository workflow security](../docs/security.md#backend-paths-and-trust-boundaries).

## Usage

Use a reviewed full commit of this repository, replacing `REVIEWED_COMMIT_SHA` with that commit. The step below assumes a trusted checkout already exists.

```yaml
- name: Analyze a trusted checkout
  uses: cityofstars-UniApp/claude-code-action/base-action@REVIEWED_COMMIT_SHA
  with:
    prompt: "Summarize how this repository is organized."
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    claude_args: "--permission-mode auto --allowedTools Read,Glob,Grep"
```

[Claude backend settings](../docs/base-action/backend/claude.md#configuration-and-execution) cover supported authentication. Historical examples for settings, MCP, custom automations, and cloud authentication are in the [same repository's `main` branch](https://github.com/cityofstars-UniApp/claude-code-action/blob/main/base-action/README.md); they are reference material, not the current fork's workflow configuration.

## Backend-neutral agent contract (candidate, closed)

The candidate registry does not qualify any backend/platform/profile for production. Selecting the agent contract through the standalone YAML is refused before backend preparation or model requests because the entry point has no trusted host. `agent_config` describes a non-secret policy profile; it cannot grant host trust or inject credentials. Claude-only settings are not translated into another backend's options. The initial dependency install and input preflight still run; the Claude installer only runs for the legacy contract.

### Version pins and runtime layout

A backend-neutral execution never installs or upgrades a backend. The candidate adapters currently accept only `install_policy: preinstalled` plus an explicit `path_to_agent_executable`; `auto` and `managed` are normalized but refused as unavailable, so this standalone contract has no managed CLI installer. Even an explicit path is verified: it must be an absolute file, its version must equal the registry pin, and a JavaScript entry needs an explicitly confirmed host Node executable. A missing path fails instead of falling back to PATH discovery, an SDK-discovered binary or a bundled CLI.

All three SDK pins are ordinary production dependencies of each distribution package. This package and the outer action declare the same three pins in their own `package.json` and lockfile, and each keeps a self-contained `node_modules`. The dependency install therefore carries the SDK library code for all three backends together; it is not a per-backend choice. Dynamic loading only defers loading an adapter that the run did not select: it never downloads, installs, upgrades or relocates a package, and it does not discover a CLI on `PATH`.

| Backend   | SDK pin                                    | CLI pin                                                                                            | Dependency layout and contents                                                                                                                                                                                                               |
| --------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude    | `@anthropic-ai/claude-agent-sdk` `0.3.333` | `2.1.332` on the legacy installer; `2.1.333` in the candidate registry (deliberate, separate pins) | `<distribution root>/node_modules/`. The optional per-platform SDK package that carries a bundled CLI is omitted because an explicit Claude Code path is passed. Only the legacy contract runs the installer today.                          |
| Codex     | `@openai/codex-sdk` `0.172.0`              | `0.172.0`                                                                                          | `<distribution root>/node_modules/`. The SDK depends on the `@openai/codex` launcher package, but its platform binary packages are optional and are not installed. The candidate adapter still requires an explicit preinstalled executable. |
| CodeBuddy | `@tencent-ai/agent-sdk` `0.3.308`          | `2.188.0` (bundled)                                                                                | `<distribution root>/node_modules/`. The complete upstream package includes the CodeBuddy CLI; `--omit optional` cannot remove it because it is not an optional dependency.                                                                  |

The two Claude CLI values are deliberate compatibility choices: the only installer that runs today is the legacy one at `2.1.332`, while the closed agent contract's candidate registry records `2.1.333`. Do not collapse one into the other. There is no second manifest or lockfile per backend. `resolveSdkModule()` reads only `<packageRoot>/node_modules/<sdkPackage>`: the outer action passes its own distribution root, while a directly used base-action defaults to this package root. Upward resolution, `PATH` discovery, a parent or sibling copy, an implicit location and a per-backend runtime directory are rejected; a missing package, the wrong package name, a version other than the pin or an entry outside the package fails. Links are followed only when their real paths stay inside the owning distribution's `node_modules`, and the manifest and declared entry must resolve inside the canonical package; a realpath failure or an escape fails instead of falling back. An operator prepares all three from the one checked-in manifest and lockfile:

```bash
bun run base-action/scripts/prepare-sdk.ts claude
bun run base-action/scripts/prepare-sdk.ts codex
bun run base-action/scripts/prepare-sdk.ts codebuddy
```

The `<backend>` argument is kept for compatibility with existing operator commands. It is validated but does not limit the install: one invocation runs `bun install --frozen-lockfile --ignore-scripts --omit optional` against this package and prepares all three pins together. The command re-checks every pin against `package.json`, keeps credentials out of the installer environment and is preparation only: no `src/` file imports it, and an execution never downloads or upgrades an SDK.

### Credentials, policy and isolation limits

Credentials authorize an account and a model endpoint; they do not create a sandbox. An Anthropic API key/OAuth token, a federation token or a personal backend login says nothing about filesystem, process or network isolation, and it does not make an unverified policy profile safe. An idle persistent runner must not point at a personal checkout or a personal CLI home, and "the command authenticated successfully" is not evidence that the job was isolated.

The backend-neutral contract requires an explicit `agent_config` with `policy.profile`; it never guesses writable permissions. A profile describes the controls the host must enforce, while `realControlVerified: false` in the registry means the implementation has not shown that a real backend enforces them. If a required native deny, write boundary, command/network restriction or external sandbox cannot be expressed by the selected backend, the run must fail before the model request rather than silently downgrade the policy. Tool allowlists do not sandbox code that an allowed tool runs.

The agent contract does not project a result into the legacy Claude array, and it does not reuse the legacy Claude setup, credential discovery or cloud routing. Credentials stay in the environment and are never written into `agent_config`, events or the result manifest. Other backends' credentials, `ALL_INPUTS`, GitHub OIDC issuance variables and runner control files are stripped from the child environment; GitHub and backend credentials stay separate and keep their own authorization boundaries. MCP server definitions are user proposals, not authorization: protected host servers cannot be overridden, and an MCP process runs outside the agent sandbox unless the host provides that boundary.

### Platform, schema, resume and cancellation limits

- **Platforms**: the registry has Linux and Windows entries for all three backends, and every one is still `candidate`. Windows entries additionally mark `persistence` and `processTreeControl` as `unsupported`. Windows native capture and private artifacts require host-verified private storage; POSIX file modes are not accepted as proof of an NTFS ACL. Windows fixture coverage does not qualify hosted execution.
- **Schema**: Claude requests a JSON schema through its native `outputFormat`; Codex uses the turn `outputSchema`. CodeBuddy `0.3.308` declares `outputFormat` but never renders it into CLI argv, and the candidate adapter therefore refuses `output_schema_file` for CodeBuddy instead of passing an unverified raw flag; the harness shows `extraArgs` can transmit `--json-schema`, but a real CLI's behaviour is unverified, so it is not used. Requested output is validated locally, and a missing or invalid required value fails instead of being treated as best effort.
- **Resume**: `resume_session` needs a matching `backend` and usable local backend state. The candidate adapters currently refuse CodeBuddy resume (`persistSession` is false, so no prior state exists) and Codex resume (its session store cannot be isolated from the run-local state); the legacy Claude path keeps its existing resume behavior. There is no transparent resume across Linux and Windows, no copying of absolute artifact paths from an old manifest, and no resume claim for a combination that lacks state-retention qualification.
- **MCP**: Claude validates required-server readiness and fails the run when a required server is not ready; the Codex and CodeBuddy candidate adapters currently refuse MCP definitions/readiness, so they make no MCP support claim. Definitions are user proposals, protected host IDs cannot be overridden, and MCP protocol compatibility is not process isolation.
- **Cancellation**: on Linux the composite step keeps `exec bun ...` so the runner's signal reaches Bun, which forwards it to the session; the process-group path is exercised only against fake CLIs, so real process-tree control remains unverified. On Windows `cancel.ts` does not discover descendants and relies on the runner's console signals (including `SIGBREAK`); there is no Job Object or verified process-tree containment. A CodeBuddy abort or `interrupt()` acknowledgement ends a turn, not the child process, and a silent child cannot be bounded through the pinned SDK's public API, so the host must own the child's lifetime. An acknowledgement is never proof that the process tree exited.
- **Backend terminal states**: a Codex `turn.failed` is a failure even when the process exits zero. A CodeBuddy stream that ends without a valid terminal result is a `PROTOCOL_ERROR`; iteration end alone is never treated as success.

## Inputs

| Input                            | Description                                                                                                                                                                     | Required | Default       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------- |
| `prompt`                         | The prompt to send to Claude Code                                                                                                                                               | No\*     | `''`          |
| `prompt_file`                    | Path to a file containing the prompt to send to Claude Code                                                                                                                     | No\*     | `''`          |
| `settings`                       | Claude Code settings as a JSON string or path to a settings JSON file                                                                                                           | No       | `''`          |
| `claude_args`                    | Additional arguments to pass directly to the Claude CLI                                                                                                                         | No       | `''`          |
| `anthropic_api_key`              | Anthropic API key for direct Anthropic API authentication                                                                                                                       | No       | `''`          |
| `claude_code_oauth_token`        | Claude Code OAuth token as an alternative to an Anthropic API key                                                                                                               | No       | `''`          |
| `anthropic_federation_rule_id`   | Workload identity federation rule ID (fdrl\_...). Requires `id-token: write` permission                                                                                         | No       | `''`          |
| `anthropic_organization_id`      | Anthropic organization UUID used for workload identity federation                                                                                                               | No       | `''`          |
| `anthropic_service_account_id`   | Service account ID (svac\_...) the federated token acts as                                                                                                                      | No       | `''`          |
| `anthropic_workspace_id`         | Workspace ID (wrkspc\_...) for federation                                                                                                                                       | No       | `''`          |
| `anthropic_oidc_audience`        | Audience for the GitHub OIDC token request                                                                                                                                      | No       | `''`          |
| `use_bedrock`                    | Use Amazon Bedrock with OIDC authentication                                                                                                                                     | No       | `'false'`     |
| `use_vertex`                     | Use Google Vertex AI with OIDC authentication                                                                                                                                   | No       | `'false'`     |
| `use_foundry`                    | Use Microsoft Foundry with OIDC authentication                                                                                                                                  | No       | `'false'`     |
| `use_node_cache`                 | Enable Node.js dependency caching for projects with lock files                                                                                                                  | No       | `'false'`     |
| `path_to_claude_code_executable` | Path to a custom Claude Code executable                                                                                                                                         | No       | `''`          |
| `path_to_bun_executable`         | Path to a custom Bun executable                                                                                                                                                 | No       | `''`          |
| `show_full_output`               | Show full JSON output (⚠️ May expose secrets - see [security docs](https://github.com/anthropics/claude-code-action/blob/main/docs/security.md#️-full-output-security-warning)) | No       | `'false'`\*\* |
| `plugins`                        | Newline-separated Claude Code plugin names to install                                                                                                                           | No       | `''`          |
| `plugin_marketplaces`            | Newline-separated plugin marketplace Git URLs to install                                                                                                                        | No       | `''`          |
| `agent_backend`                  | Agent backend to run: `claude`/`cc`, `codex` or `codebuddy` (candidate)                                                                                                         | No       | `'claude'`    |
| `agent_version`                  | Version of the selected backend; empty keeps the version verified for that backend (candidate)                                                                                  | No       | `''`          |
| `path_to_agent_executable`       | Path to a custom backend executable; the path is still verified (candidate)                                                                                                     | No       | `''`          |
| `install_policy`                 | Backend installation policy: `auto`, `managed` or `preinstalled` (candidate)                                                                                                    | No       | `'auto'`      |
| `agent_args`                     | JSON array of supported argument tokens for the selected backend, not a shell command (candidate)                                                                               | No       | `'[]'`        |
| `agent_config`                   | Path to the versioned, non-secret JSON configuration; must carry `policy.profile` (candidate)                                                                                   | No       | `''`          |
| `working_directory`              | Explicit working directory for the run (candidate)                                                                                                                              | No       | `''`          |
| `model`                          | Backend-native model ID, with no cross-backend name translation (candidate)                                                                                                     | No       | `''`          |
| `timeout_seconds`                | Positive integer run deadline; empty keeps the job-controlled legacy timing (candidate)                                                                                         | No       | `''`          |
| `output_schema_file`             | JSON Schema file for native constrained output and local validation (candidate)                                                                                                 | No       | `''`          |
| `resume_session`                 | JSON object with `backend` and `id` used to resume that backend's prior session (candidate)                                                                                     | No       | `''`          |
| `execution_format`               | Execution format: `auto`, `legacy-claude` or `normalized-v1` (candidate)                                                                                                        | No       | `'auto'`      |
| `capture_native_output`          | Capture a credential-filtered local native record for debugging; never uploaded (candidate)                                                                                     | No       | `'false'`     |

\*Either `prompt` or `prompt_file` must be provided, but not both.

\*\*`show_full_output` is automatically enabled when GitHub Actions debug mode is active. See the [security documentation](https://github.com/anthropics/claude-code-action/blob/main/docs/security.md#️-full-output-security-warning) for important security considerations.

The last thirteen inputs select or configure the backend-neutral agent contract. They are candidate: every backend-neutral default above leaves the legacy Claude contract in place, and only an explicit value (`agent_backend` other than `claude`/`cc`, a non-empty `agent_config`, `agent_version`, `path_to_agent_executable`, `working_directory`, `model`, `output_schema_file`, `resume_session`, non-empty `agent_args`, `install_policy` other than `auto`, `capture_native_output: true` or `execution_format: normalized-v1`) switches the run to the agent contract. `timeout_seconds` is accepted by both contracts. `agent_config` is required by the agent contract and is refused, like any trusted-host or credential material inside it, instead of being defaulted. Legacy Claude inputs are not converted for another backend.

## Outputs

| Output                  | Description                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `conclusion`            | Execution status ('success' or 'failure'); cancelled and timed-out runs report 'failure' |
| `execution_file`        | Path to the execution log selected by `execution_format`                                 |
| `structured_output`     | JSON string containing structured output fields when a JSON schema was provided          |
| `session_id`            | The backend session ID that can be used to resume this conversation                      |
| `backend`               | Normalized backend ID that ran: 'claude', 'codex' or 'codebuddy' (candidate)             |
| `run_status`            | Normalized status: 'success', 'failure', 'cancelled' or 'timed_out' (candidate)          |
| `result_file`           | Path to the run's normalized result manifest (candidate)                                 |
| `events_file`           | Path to the run's normalized events file (candidate)                                     |
| `native_execution_file` | Path to the optional, credential-filtered native execution record (candidate)            |

The four original outputs stay bound to the `run_claude` step and keep the legacy Claude behavior for `execution_format: auto` with the legacy contract: `execution_file` is the historical JSON array of Claude messages at the fixed `RUNNER_TEMP/claude-execution-output.json` path, and no normalized file is produced. The candidate outputs are additive. `structured_output` is published from field presence, so `false`, `0` and `null` survive; a value that failed local schema validation is not published.

### Legacy array versus normalized artifacts

The two formats answer different questions and must not be read interchangeably:

- **Legacy Claude array**: `execution_file` is a JSON array of Claude SDK messages. This is the only shape legacy consumers should assume. A failed run may leave a partial array, and there is no result manifest or events file.
- **Normalized v1**: `execution_file` points at the run's `result.json`, a JSON **object** manifest, not an array. `result_file` names the same file, `events_file` names the append-only `events.jsonl`, and `native_execution_file` is present only when `capture_native_output` requested the filtered native record. Files live under one run directory, for example `$RUNNER_TEMP/agent-runs/<run-id>/` with `result.json`, `events.jsonl` and optional `private/native.jsonl`; `result.json` carries the finalized outcome, capabilities, artifact paths, final response, optional usage, warnings and persistence/resume metadata, while each events line carries `schemaVersion`, `runId`, a monotonic `seq`, a host timestamp, `backend`, `kind` and validated data.

There is no legacy projection for the agent contract: a backend-neutral run is not rewritten into Claude message arrays, a missing result is not reported as an empty array, and consumers must not infer a shape from `backend`. Explicit `execution_format: legacy-claude` on the agent contract is refused because that projection is not implemented. Read `result_file` and `events_file` instead.

## Local offline verification

Run the [package checks](CONTRIBUTING.md#local-checks) from the repository root or use the package's working directory. The explicit SDK transmission harness uses the three SDKs installed in `base-action/node_modules` and fake CLIs. It needs Node.js 22.15+/23.5+ on `PATH` for the Codex entry proxy. Run it in a separate process from tests that mock modules:

```bash
bun test ./base-action/test/sdk-qualification.ts
```

For a distribution resolution check, use a throwaway copy of the package without `node_modules` and install there with `bun install --offline --frozen-lockfile --ignore-scripts --omit optional --backend copyfile`. Check that SDK resolution stays inside that copy, and leave the checked-in lockfiles unchanged. A missing cache is not permission to fall back to a network install. Neither check qualifies live model requests or GitHub-hosted execution.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.
