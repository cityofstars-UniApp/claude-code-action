# Claude Code Base Action

This GitHub Action allows you to run [Claude Code](https://www.anthropic.com/claude-code) within your GitHub Actions workflows. You can use this to build any custom workflow on top of Claude Code.

For simply tagging @claude in issues and PRs out of the box, [check out the Claude Code action and GitHub app](https://github.com/anthropics/claude-code-action).

## Trust model

The legacy Claude path is a thin wrapper that installs and runs Claude Code with the inputs you provide. That legacy path does **not** enforce any trust boundaries on its own. Running this action in a directory is equivalent to running Claude Code in that directory — Claude reads project-level configuration (`.claude/`, `CLAUDE.md`, `.mcp.json`, etc.) from the working directory, and the action's own setup steps run from there as well.

**The caller is responsible for ensuring the working directory and prompt are trusted.** If your workflow processes untrusted input (issues, fork pull requests, external comments), use [`anthropics/claude-code-action`](https://github.com/anthropics/claude-code-action) instead — it provides actor permission checks, restores project configuration from the base ref in PR contexts, and is the supported path for those scenarios.

See [Claude Code's security documentation](https://docs.anthropic.com/en/docs/claude-code/security) and the [GitHub Actions guidance on `pull_request_target`](https://securitylab.github.com/research/github-actions-preventing-pwn-requests/) for background.

## Backend-neutral agent contract (candidate, closed)

The backend-neutral inputs (`agent_backend`, `agent_config`, `agent_args`, ...) are **candidate and closed**. `src/backends/registry.ts` keeps every backend/platform/profile combination at `status: "candidate"`, `verified: false` and `realControlVerified: false` — `read-only`, `workspace-write` and `external-sandbox` included. No combination is production-supported. The production entry point is not given a trusted host context, so a run that selects the agent contract is refused with `UNSUPPORTED_POLICY` before any backend is prepared, installed or asked for a model response. The host-policy/configuration gate (`AGENT_HOST_POLICY_FILE`) is not implemented in this build: no path, checkout, `GITHUB_WORKSPACE` or `RUNNER_TEMP` value authorizes a host, and `agent_config` cannot supply one. Offline tests inject a trusted host, a fake backend and fake legacy operations to exercise normalization, contracts, artifacts and lifecycle; passing them is not evidence for a real run.

The defaults keep the legacy Claude contract unchanged: `agent_backend: claude`, `install_policy: auto`, `agent_args: '[]'`, `capture_native_output: false` and an empty `agent_config` still run today's Claude path with the pinned Claude Code `2.1.332` install.

Two properties are deliberate:

- **Nothing is installed before the contract is chosen.** After dependencies are installed, the `Preflight agent inputs` step normalizes the inputs and publishes only the contract mode to the step outputs. `Install Claude Code` runs only for the `legacy-claude` mode, so a backend-neutral run never downloads Claude first. The preflight reads the raw inputs, including the Claude credential and cloud-routing inputs, so it can reject a conflicting combination; it never writes, exports or sets up a credential and does not run any setup step.
- **There is no trusted-host default.** The agent contract requires `agent_config` to name an explicit `policy.profile`. Without it the run is refused instead of guessing writable permissions, and a configuration that tries to supply a trusted host context, credentials or a secret literal is rejected. That configuration file is a non-secret, versioned JSON file; credentials stay in the environment.

Claude-only inputs keep their legacy meaning and cannot be mixed into another backend: `claude_args`, `settings`, plugins, the Anthropic credential/federation inputs, cloud routing and `path_to_claude_code_executable` are rejected with `UNSUPPORTED_CAPABILITY` on the agent contract rather than being silently ignored. The agent contract also does not project its result into the legacy Claude array; read `result_file` and `events_file` instead of assuming a Claude message shape.

```yaml
# Candidate: explicit policy profile and a native model ID for the selected backend
- name: Run the backend-neutral contract
  uses: anthropics/claude-code-base-action@beta
  env:
    # Backend credentials come from the environment, not from the legacy inputs
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
  with:
    prompt: "Your prompt here"
    agent_backend: claude
    agent_config: .github/agent-config.json
    agent_args: "[]"
    model: "claude-sonnet-4-5-20250929"
    timeout_seconds: "900"
```

### Version pins and runtime layout

A backend-neutral execution never installs or upgrades a backend. The candidate adapters currently accept only `install_policy: preinstalled` plus an explicit `path_to_agent_executable`; `auto` and `managed` are normalized but refused as unavailable, so no managed download path exists yet. Even an explicit path is verified: it must be an absolute file, its version must equal the registry pin, and a JavaScript entry needs an explicitly confirmed host Node executable. A missing path fails instead of falling back to PATH discovery, an SDK-discovered binary or a bundled CLI.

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

- **Platforms**: the registry has Linux and Windows entries for all three backends, and every one is still `candidate`. Windows entries additionally mark `persistence` and `processTreeControl` as `unsupported`. Windows native capture and private artifacts require host-verified private storage; POSIX file modes are not accepted as proof of an NTFS ACL. There is no Windows support claim for this action or for the outer action.
- **Schema**: Claude requests a JSON schema through its native `outputFormat`; Codex uses the turn `outputSchema`. CodeBuddy `0.3.308` declares `outputFormat` but never renders it into CLI argv, and the candidate adapter therefore refuses `output_schema_file` for CodeBuddy instead of passing an unverified raw flag; the harness shows `extraArgs` can transmit `--json-schema`, but a real CLI's behaviour is unverified, so it is not used. Requested output is validated locally, and a missing or invalid required value fails instead of being treated as best effort.
- **Resume**: `resume_session` needs a matching `backend` and usable local backend state. The candidate adapters currently refuse CodeBuddy resume (`persistSession` is false, so no prior state exists) and Codex resume (its session store cannot be isolated from the run-local state); the legacy Claude path keeps its existing resume behavior. There is no transparent resume across Linux and Windows, no copying of absolute artifact paths from an old manifest, and no resume claim for a combination that lacks state-retention qualification.
- **MCP**: Claude validates required-server readiness and fails the run when a required server is not ready; the Codex and CodeBuddy candidate adapters currently refuse MCP definitions/readiness, so they make no MCP support claim. Definitions are user proposals, protected host IDs cannot be overridden, and MCP protocol compatibility is not process isolation.
- **Cancellation**: on Linux the composite step keeps `exec bun ...` so the runner's signal reaches Bun, which forwards it to the session; the process-group path is exercised only against fake CLIs, so real process-tree control remains unverified. On Windows `cancel.ts` does not discover descendants and relies on the runner's console signals (including `SIGBREAK`); there is no Job Object or verified process-tree containment. A CodeBuddy abort or `interrupt()` acknowledgement ends a turn, not the child process, and a silent child cannot be bounded through the pinned SDK's public API, so the host must own the child's lifetime. An acknowledgement is never proof that the process tree exited.
- **Backend terminal states**: a Codex `turn.failed` is a failure even when the process exits zero. A CodeBuddy stream that ends without a valid terminal result is a `PROTOCOL_ERROR`; iteration end alone is never treated as success.

## Usage

Add the following to your workflow file:

```yaml
# Using a direct prompt
- name: Run Claude Code with direct prompt
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    claude_args: '--allowedTools "Bash(git:*),Read,Glob,Grep"'
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

# Or using a prompt from a file
- name: Run Claude Code with prompt file
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt_file: "/path/to/prompt.txt"
    claude_args: '--allowedTools "Bash(git:*),Read,Glob,Grep"'
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

# Or limiting the conversation turns
- name: Run Claude Code with limited turns
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    claude_args: |
      --allowedTools "Bash(git:*),Read,Glob,Grep"
      --max-turns 5
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

# Using custom system prompts
- name: Run Claude Code with custom system prompt
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Build a REST API"
    claude_args: |
      --system-prompt "You are a senior backend engineer. Focus on security, performance, and maintainability."
      --allowedTools "Bash(git:*),Read,Glob,Grep"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

# Or appending to the default system prompt
- name: Run Claude Code with appended system prompt
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Create a database schema"
    claude_args: |
      --append-system-prompt "After writing code, be sure to code review yourself."
      --allowedTools "Bash(git:*),Read,Glob,Grep"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

# Using custom environment variables
- name: Run Claude Code with custom environment variables
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Deploy to staging environment"
    settings: |
      {
        "env": {
          "ENVIRONMENT": "staging",
          "API_URL": "https://api-staging.example.com",
          "DEBUG": "true"
        }
      }
    claude_args: '--allowedTools "Bash(git:*),Read,Glob,Grep"'
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

# Using fallback model for handling API errors
- name: Run Claude Code with fallback model
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Review and fix TypeScript errors"
    claude_args: |
      --model "claude-opus-4-1-20250805"
      --fallback-model "claude-sonnet-4-20250514"
      --allowedTools "Bash(git:*),Read,Glob,Grep"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

# Using OAuth token instead of API key
- name: Run Claude Code with OAuth token
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Update dependencies"
    claude_args: '--allowedTools "Bash(git:*),Read,Glob,Grep"'
    claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

### Workload Identity Federation

Instead of a static API key or OAuth token, you can authenticate via [Workload Identity Federation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation): the action fetches the workflow's GitHub OIDC token and the Claude Code CLI exchanges it for a short-lived access token. Requires the `id-token: write` permission on the job:

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - name: Run Claude Code with workload identity federation
    uses: anthropics/claude-code-base-action@beta
    with:
      prompt: "Your prompt here"
      anthropic_federation_rule_id: fdrl_xxxxxxxxxxxx
      anthropic_organization_id: 00000000-0000-0000-0000-000000000000
      anthropic_service_account_id: svac_xxxxxxxxxxxx
```

Do not set `anthropic_api_key` or `claude_code_oauth_token` alongside the federation inputs — a static credential takes precedence and federation will not be used.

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

## Environment Variables

The following environment variables can be used to configure the action:

| Variable       | Description                                           | Default |
| -------------- | ----------------------------------------------------- | ------- |
| `NODE_VERSION` | Node.js version to use (e.g., '18.x', '20.x', '22.x') | '18.x'  |

Example usage:

```yaml
- name: Run Claude Code with Node.js 20
  uses: anthropics/claude-code-base-action@beta
  env:
    NODE_VERSION: "20.x"
  with:
    prompt: "Your prompt here"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

## Custom Environment Variables

You can pass custom environment variables to Claude Code through the `env` object in `settings`:

```yaml
- name: Deploy with custom environment
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Deploy the application to the staging environment"
    settings: |
      {
        "env": {
          "ENVIRONMENT": "staging",
          "API_BASE_URL": "https://api-staging.example.com",
          "DATABASE_URL": "${{ secrets.STAGING_DB_URL }}",
          "DEBUG": "true",
          "LOG_LEVEL": "debug"
        }
      }
    claude_args: '--allowedTools "Bash(git:*),Read,Glob,Grep"'
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

The `settings` input accepts either inline JSON or a path to a settings JSON file. Values in the `env` object are available during the Claude Code session and can reference GitHub secrets.

## Using Settings Configuration

You can provide Claude Code settings configuration in two ways:

### Option 1: Settings Configuration File

Provide a path to a JSON file containing Claude Code settings:

```yaml
- name: Run Claude Code with settings file
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    settings: "path/to/settings.json"
    claude_args: '--allowedTools "Bash(git:*),Read,Glob,Grep"'
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

### Option 2: Inline Settings Configuration

Provide the settings configuration directly as a JSON string:

```yaml
- name: Run Claude Code with inline settings
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    settings: |
      {
        "model": "claude-opus-4-1-20250805",
        "env": {
          "DEBUG": "true",
          "API_URL": "https://api.example.com"
        },
        "permissions": {
          "allow": ["Bash", "Read"],
          "deny": ["WebFetch"]
        },
        "hooks": {
          "PreToolUse": [{
            "matcher": "Bash",
            "hooks": [{
              "type": "command",
              "command": "echo Running bash command..."
            }]
          }]
        }
      }
    claude_args: '--allowedTools "Bash(git:*),Read,Glob,Grep"'
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

The settings file supports all Claude Code settings options including:

- `model`: Override the default model
- `env`: Environment variables for the session
- `permissions`: Tool usage permissions
- `hooks`: Pre/post tool execution hooks
- `includeCoAuthoredBy`: Include co-authored-by in git commits
- And more...

**Note**: The `enableAllProjectMcpServers` setting is always set to `true` by this action to ensure MCP servers work correctly.

## Using MCP Config

You can provide MCP configuration in two ways:

### Option 1: MCP Configuration File

Provide a path to a JSON file containing MCP configuration:

```yaml
- name: Run Claude Code with MCP config file
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    claude_args: |
      --mcp-config "path/to/mcp-config.json"
      --allowedTools "Bash(git:*),Read,Glob,Grep"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

### Option 2: Inline MCP Configuration

Provide the MCP configuration directly as a JSON string:

```yaml
- name: Run Claude Code with inline MCP config
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    claude_args: >-
      --mcp-config '{"mcpServers":{"server-name":{"command":"node","args":["./server.js"],"env":{"API_KEY":"your-api-key"}}}}'
      --allowedTools "Bash(git:*),Read,Glob,Grep"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

The MCP config file should follow this format:

```json
{
  "mcpServers": {
    "server-name": {
      "command": "node",
      "args": ["./server.js"],
      "env": {
        "API_KEY": "your-api-key"
      }
    }
  }
}
```

You can combine MCP config with other inputs like allowed tools:

```yaml
# Using multiple inputs together
- name: Run Claude Code with MCP and custom tools
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Access the custom MCP server and use its tools"
    claude_args: |
      --mcp-config "mcp-config.json"
      --allowedTools "Bash(git:*),Read,mcp__server-name__custom_tool"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

## Example: PR Code Review

```yaml
name: Claude Code Review

on:
  pull_request:
    types: [opened, synchronize]

jobs:
  code-review:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout code
        uses: actions/checkout@v6
        with:
          fetch-depth: 0

      - name: Run Code Review with Claude
        id: code-review
        uses: anthropics/claude-code-base-action@beta
        with:
          prompt: "Review the PR changes. Focus on code quality, potential bugs, and performance issues. Suggest improvements where appropriate. Write your review as markdown text."
          claude_args: '--allowedTools "Bash(git diff --name-only HEAD~1),Bash(git diff HEAD~1),Read,Glob,Grep,Write"'
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

      - name: Extract and Comment PR Review
        if: steps.code-review.outputs.conclusion == 'success'
        uses: actions/github-script@v7
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          script: |
            const fs = require('fs');
            const executionFile = '${{ steps.code-review.outputs.execution_file }}';
            const executionLog = JSON.parse(fs.readFileSync(executionFile, 'utf8'));

            // Extract the review content from the execution log.
            // The SDK writes top-level events with `type`; assistant text is nested
            // under `message.content`.
            let review = '';

            // Prefer the final result event when it is available.
            for (let i = executionLog.length - 1; i >= 0; i--) {
              const entry = executionLog[i];
              if (entry?.type === 'result' && typeof entry.result === 'string') {
                review = entry.result;
                break;
              }
            }

            // Fallback to the last assistant text block if no result event was written.
            if (!review) {
              for (let i = executionLog.length - 1; i >= 0; i--) {
                const entry = executionLog[i];
                if (entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) {
                  continue;
                }

                review = entry.message.content
                  .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                  .map((block) => block.text)
                  .join('\n');

                if (review) {
                  break;
                }
              }
            }

            if (review) {
              github.rest.issues.createComment({
                issue_number: context.issue.number,
                owner: context.repo.owner,
                repo: context.repo.repo,
                body: "## Claude Code Review\n\n" + review + "\n\n*Generated by Claude Code*"
              });
            }
```

For typed automation output, prefer passing `--json-schema` in `claude_args`
and reading `steps.<id>.outputs.structured_output` instead of parsing the full
execution log.

Check out additional examples in [`./examples`](./examples).

## Using Cloud Providers

You can authenticate with Claude using any of these methods:

1. Direct Anthropic API (default) - requires API key or OAuth token
2. Amazon Bedrock - requires OIDC authentication and automatically uses cross-region inference profiles
3. Google Vertex AI - requires OIDC authentication

**Note**:

- Bedrock and Vertex use OIDC authentication exclusively
- AWS Bedrock automatically uses cross-region inference profiles for certain models
- For cross-region inference profile models, you need to request and be granted access to the Claude models in all regions that the inference profile uses
- The Bedrock API endpoint URL is automatically constructed using the AWS_REGION environment variable (e.g., `https://bedrock-runtime.us-west-2.amazonaws.com`)
- You can override the Bedrock API endpoint URL by setting the `ANTHROPIC_BEDROCK_BASE_URL` environment variable

### Model Configuration

Use provider-specific model names based on your chosen provider:

```yaml
# For direct Anthropic API (default)
- name: Run Claude Code with Anthropic API
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    claude_args: "--model claude-3-7-sonnet-20250219"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

# For Amazon Bedrock (requires OIDC authentication)
- name: Configure AWS Credentials (OIDC)
  uses: aws-actions/configure-aws-credentials@v4
  with:
    role-to-assume: ${{ secrets.AWS_ROLE_TO_ASSUME }}
    aws-region: us-west-2

- name: Run Claude Code with Bedrock
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    claude_args: "--model anthropic.claude-3-7-sonnet-20250219-v1:0"
    use_bedrock: "true"

# For Google Vertex AI (requires OIDC authentication)
- name: Authenticate to Google Cloud
  uses: google-github-actions/auth@v2
  with:
    workload_identity_provider: ${{ secrets.GCP_WORKLOAD_IDENTITY_PROVIDER }}
    service_account: ${{ secrets.GCP_SERVICE_ACCOUNT }}

- name: Run Claude Code with Vertex AI
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    claude_args: "--model claude-3-7-sonnet@20250219"
    use_vertex: "true"
```

## Example: Using OIDC Authentication for AWS Bedrock

This example shows how to use OIDC authentication with AWS Bedrock:

```yaml
- name: Configure AWS Credentials (OIDC)
  uses: aws-actions/configure-aws-credentials@v4
  with:
    role-to-assume: ${{ secrets.AWS_ROLE_TO_ASSUME }}
    aws-region: us-west-2

- name: Run Claude Code with AWS OIDC
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    use_bedrock: "true"
    claude_args: |
      --model "anthropic.claude-3-7-sonnet-20250219-v1:0"
      --allowedTools "Bash(git:*),Read,Glob,Grep"
```

## Example: Using OIDC Authentication for GCP Vertex AI

This example shows how to use OIDC authentication with GCP Vertex AI:

```yaml
- name: Authenticate to Google Cloud
  uses: google-github-actions/auth@v2
  with:
    workload_identity_provider: ${{ secrets.GCP_WORKLOAD_IDENTITY_PROVIDER }}
    service_account: ${{ secrets.GCP_SERVICE_ACCOUNT }}

- name: Run Claude Code with GCP OIDC
  uses: anthropics/claude-code-base-action@beta
  with:
    prompt: "Your prompt here"
    use_vertex: "true"
    claude_args: |
      --model "claude-3-7-sonnet@20250219"
      --allowedTools "Bash(git:*),Read,Glob,Grep"
```

## Security Best Practices

**⚠️ IMPORTANT: Never commit API keys directly to your repository! Always use GitHub Actions secrets.**

To securely use your Anthropic API key:

1. Add your API key as a repository secret:

   - Go to your repository's Settings
   - Navigate to "Secrets and variables" → "Actions"
   - Click "New repository secret"
   - Name it `ANTHROPIC_API_KEY`
   - Paste your API key as the value

2. Reference the secret in your workflow:
   ```yaml
   anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
   ```

**Never do this:**

```yaml
# ❌ WRONG - Exposes your API key
anthropic_api_key: "sk-ant-..."
```

**Always do this:**

```yaml
# ✅ CORRECT - Uses GitHub secrets
anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

This applies to all sensitive values including API keys, access tokens, and credentials.
We also recommend that you always use short-lived tokens when possible

## Local offline verification

The repository has two package roots. Run each command from the directory named below; `--cwd base-action` is what selects the standalone package instead of the outer action:

```bash
# Outer action tests (repository root).
bun test test/action-metadata.test.ts base-action/test/readme.test.ts \
  --test-name-pattern '^(?!.*should let Bun clean up when the step is interrupted).*$'

# Outer entry-point harness (repository root).
bun test test/agent-entrypoint.test.ts test/agent-report-integration.test.ts

# Standalone base-action tests (base package).
bun test --cwd base-action test/index.test.ts test/action-inputs.test.ts \
  test/run-agent.test.ts test/prepare-prompt.test.ts test/legacy-inputs.test.ts \
  test/contracts.test.ts test/artifact-writer.test.ts --only-failures

# Type checking, once per package root.
bun run typecheck
bun run --cwd base-action typecheck

# Formatting, once per package root.
bun run format:check
bun run --cwd base-action format:check
```

The outer entry-point harness runs each scenario in an isolated subprocess with a throwaway checkout, an explicit environment, private `HOME`/git config and a loopback-only GitHub REST stand-in. It injects a trusted host and a fake backend but uses the real `createAgentRunner()`; `agent-report-integration` mocks only the GitHub and comment components. It checks that tag-mode requests and untrusted checkouts are refused before prepare, and that unmapped MCP configuration is refused before runner/backend execution. It does not contact a real model, CLI, GitHub, OIDC, MCP server or runner. Tracking-comment behavior currently has component-mock coverage only: agent-mode prepare returns no comment id, so an agent outcome does not update a tracking comment today.

The SDK transmission harness is explicit-only because it must not share a process with tests that mock an SDK. It drives the real installed SDKs against fake CLIs and needs all three pinned SDKs in `base-action/node_modules` (the one unified install) plus a Node.js 22.15+/23.5+ on `PATH` for the Codex entry proxy:

```bash
bun test ./base-action/test/sdk-qualification.ts
```

That harness proves argv/env/cwd/stdin/stream/cancel plumbing with fake CLIs. It does not prove a real CLI, credential, model, policy or GitHub run. `test-local.sh` and `test-mcp-local.sh` are different: they run `act` with `ANTHROPIC_API_KEY`, reach a model and possibly Docker, so they are not part of the offline harness.

To verify the standalone distribution without touching the network, copy `base-action` without any `node_modules`, install from the local Bun cache, and check that resolution stays inside the copy:

```bash
MIRROR=$(mktemp -d "$PWD/node_modules/.distribution-mirror.XXXXXX")
tar -C base-action --exclude=node_modules -cf - . | tar -C "$MIRROR" -xf -
(cd "$MIRROR" && bun install --offline --frozen-lockfile --ignore-scripts \
  --omit optional --backend copyfile)
(cd "$MIRROR" && bun run typecheck)
```

The outer action root keeps its own install of the same three pins, so neither root resolves an SDK upward into the other; the mirror check must install inside the copy instead of borrowing `node_modules` from the parent checkout. `--offline` resolves only from the local cache; if a package is missing, the command fails and the cache must be prepared separately. Do not replace it with a network install to make the check pass. The checked-in locks must remain byte-identical after the install. A run that selects the agent contract still refuses before preparation, and no real GitHub event, OIDC exchange, MCP server or model request is part of this verification.

## License

This project is licensed under the MIT License—see the LICENSE file for details.
