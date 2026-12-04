# Configuration

GitHub repository variables and secrets supply values to a workflow. The workflow selects a backend and passes named inputs to the root Action. The Action validates them and constructs the CLI invocation. Use the tables below for the fork's workflows and see [Usage](usage.md) for triggers and results.

## Repository variables

Set variables under **Settings → Secrets and variables → Actions → Variables**. The Issue workflow reads its variables directly. The checked-in reusable caller maps its variables into `workflow_call` inputs.

| GitHub variable                                                                             | Ordinary Issue comment                                                                               | Checked-in reusable caller                                                      | Empty value                                                          |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `AGENT_BACKEND`                                                                             | Selects `claude`, `codex`, or `codebuddy`                                                            | Passes `repository_default_backend`. A per-run backend choice takes precedence  | `codex`                                                              |
| `CODEX_MODEL`                                                                               | Passes Action `model` in the Codex step                                                              | Passes `codex_model`                                                            | CLI default, or the profile's main model in gateway mode             |
| `CODEBUDDY_MODEL`                                                                           | Passes Action `model` in the CodeBuddy step                                                          | Passes `codebuddy_model`                                                        | CLI default                                                          |
| `CLAUDE_MODEL`                                                                              | The workflow supplies its own model in `claude_args`                                                 | Passes `claude_model`                                                           | Claude defaults for reusable tasks                                   |
| `CODEX_GATEWAY_ENABLED`                                                                     | Set to `true` to enable the gateway for Codex                                                        | Gateway enablement is a boolean input on the current reusable workflow revision | `false`                                                              |
| `AGENT_TIMEOUT_SECONDS`                                                                     | Uses the managed Action deadline default                                                             | Passes `timeout_seconds`                                                        | 1,800 seconds for managed tasks                                      |
| `AGENT_INSTALL_POLICY`                                                                      | Uses Action `install_policy` default                                                                 | Passes `install_policy`                                                         | `auto`                                                               |
| `CLAUDE_CLI_PATH`                                                                           | Uses the Action's Claude installation path                                                           | Passes `claude_cli_path`                                                        | Uses the Action's installer                                          |
| `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID` | Passed as Workload Identity Federation inputs to Claude. Automatic PR review uses the same variables | The reusable Claude step accepts static API or OAuth credentials                | See [Claude federation setup](setup.md#workload-identity-federation) |

The example also maps `AGENT_CONFIG`, `AGENT_ARGS`, `CODEX_CLI_PATH`, `CODEBUDDY_CLI_PATH`, and the three `*_CLI_VERSION` variables to compatibility inputs. Leave them unset for ordinary use. Managed runs accept `[]` for the argument list and use fixed config, executables, and versions. The reusable Claude selector accepts `CLAUDE_CLI_PATH` as an absolute path on the runner and requires `CLAUDE_CLI_VERSION` to be empty.

## Repository secrets

Set secrets under **Settings → Secrets and variables → Actions → Secrets**. A reusable caller maps its secrets explicitly under the calling job's `secrets:` block.

| GitHub secret or token                           | Reusable secret and Action input                           | Runtime recipient                                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `CODEX_API_KEY`                                  | `codex_api_key`                                            | Managed Codex with gateway disabled                                                                     |
| `CODEX_MAIN_API_KEY`                             | `codex_main_api_key`                                       | Gateway host, Allin AI route                                                                            |
| `CODEX_SUBAGENT_API_KEY`                         | `codex_subagent_api_key`                                   | Gateway host, OpenCode Go route                                                                         |
| `CODEBUDDY_API_KEY`                              | `codebuddy_api_key`                                        | Managed CodeBuddy                                                                                       |
| `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` | `anthropic_api_key` or `claude_code_oauth_token`           | Reusable Claude step or a direct Claude Action call using that credential                               |
| Job `GITHUB_TOKEN`                               | Optional reusable `github_token` and Action `github_token` | Root Action for GitHub operations. The reusable workflow uses its job token when the mapping is omitted |

The repository's managed Issue steps pass the built-in job token. The bundled Claude Issue and PR workflows use Anthropic federation and allow the root Action to obtain its GitHub App token. [Claude setup](setup.md#using-a-custom-github-app)

## Reusable workflow inputs

The [reusable workflow](../.github/workflows/agent-run.yml) accepts these inputs. `prompt` is required.

| `workflow_call` input                                                                 | What the called workflow does                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_backend`, `repository_default_backend`                                         | Resolves the explicit run choice first. `repository-default` or an empty choice uses `vars.AGENT_BACKEND`, then `repository_default_backend`, then `codex`. The selected ID becomes a literal Action `agent_backend`                     |
| `prompt`                                                                              | Passes the text as Action `prompt`                                                                                                                                                                                                       |
| `claude_model`, `codex_model`, `codebuddy_model`                                      | Passes the selected Claude model through `ANTHROPIC_MODEL`. Passes a managed model as Action `model`. Empty values let the backend choose, subject to the gateway profile. The Claude selector validates models for auto permission mode |
| `codex_gateway_enabled`                                                               | Boolean, default `false`. The Codex step converts it to Action input `"true"` or `"false"` and scopes upstream secrets to enabled runs                                                                                                   |
| `install_policy`, `timeout_seconds`                                                   | Passes these to the selected managed Action step. The selector accepts `auto` or `managed`. Set the timeout as a positive integer in seconds                                                                                             |
| `claude_cli_path`                                                                     | Maps an absolute runner path to Action `path_to_claude_code_executable`. Empty uses the installer                                                                                                                                        |
| `codex_cli_path`, `codebuddy_cli_path`, `*_cli_version`, `agent_config`, `agent_args` | Compatibility fields. The selector requires empty paths and versions for managed backends, empty config, and empty or `[]` for `agent_args`. The Claude selector also requires an empty `claude_cli_version`                             |

The [checked-in caller example](../examples/agent-run.yml) pins reusable workflow commit `964f0a1715d914a0b2c7b1ac9af9eb560e52f05b`. Use its single-platform credential mappings with that pin. The gateway input and secrets in this guide describe the current workflow source. They require a gateway-capable workflow revision.

## Root Action inputs

The [root Action metadata](../action.yml) declares composite Action inputs as strings where a boolean-like value is needed. Direct invocations default to `agent_backend: claude`, `managed_cli: "false"`, and `trigger_phrase: "@claude"`. The repository Issue workflow explicitly supplies `trigger_phrase: "@agent"`.

| Action input                        | Runtime behavior                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `agent_backend`, `managed_cli`      | Passed as `INPUT_AGENT_BACKEND` and `INPUT_MANAGED_CLI`. Managed workflows select `codex` or `codebuddy` with `managed_cli: "true"` |
| `trigger_phrase`, `prompt`          | Tag mode derives the task from the GitHub event. An explicit `prompt` selects agent mode and supplies its task text                 |
| `model`                             | Passed as `INPUT_MODEL`. Managed Codex and CodeBuddy add `--model` when a model is selected                                         |
| `timeout_seconds`, `install_policy` | Passed as `INPUT_TIMEOUT_SECONDS` and `INPUT_INSTALL_POLICY`. The managed host enforces the deadline and installs the pinned CLI    |
| `codex_gateway_enabled`             | Passed as `INPUT_CODEX_GATEWAY_ENABLED`, default `"false"`. `"true"` selects the versioned profile for managed Codex                |
| Backend key inputs                  | The Action makes the selected credential available to the execution step under the matching uppercase name                          |
| `claude_args`                       | Claude-specific CLI arguments. The repository's Claude workflow steps supply `--permission-mode auto`                               |

Managed runs require empty `agent_config`, `agent_version`, `path_to_agent_executable`, `working_directory`, `resume_session`, `output_schema_file`, and custom `mcp_config`. Use `agent_args: "[]"` and the default normalized execution and native capture settings. The Action derives the workspace and profile from the task and rejects incompatible overrides. The standalone Action's candidate SDK inputs are described in the [base-action README](../base-action/README.md#backend-neutral-agent-contract-candidate-closed).

## Managed CLI arguments

The host selects the CLI version and sandbox profile, supplies an isolated temporary home, and streams the CLI output into the shared runner. The argument builder defines the invocation. [CLI argument builder](../base-action/src/backends/cli-stream.ts)

```text
codex --ask-for-approval never exec --json --ephemeral --ignore-user-config
  --ignore-rules --skip-git-repo-check --sandbox PROFILE [--model MODEL]
  [gateway -c overrides] -

codebuddy --print --verbose --output-format stream-json --input-format stream-json
  --no-session-persistence --strict-mcp-config --setting-sources user
  --permission-mode MODE --tools TOOLS --allowedTools TOOLS [--model MODEL]
```

These invocations show argument groups. The host passes each argument separately and delivers the prompt on stdin. Codex reads plain task text and CodeBuddy reads a JSON user-message record.

- **Caller values.** A workflow can supply the model and explicit task prompt. The deadline controls the runner lifecycle.
- **Host values.** Codex uses `workspace-write` for ordinary Issue tasks and `read-only` for explicit managed tasks. CodeBuddy uses `acceptEdits` with `Read,Glob,Grep,Edit,Write,Bash` for Issue tasks and `default` with `Read,Glob,Grep` for explicit tasks. The Action owns the other CLI flags, including gateway overrides.

### Trace an Issue model override

With `AGENT_BACKEND=codex` and gateway mode off, a repository variable `CODEX_MODEL=<model-id>` becomes `with.model` in the Issue workflow. The root Action maps it to `INPUT_MODEL`, and the managed host adds `--model <model-id>` to `codex exec`. A reusable caller sends the same value as `with.codex_model`.

## Managed Codex Responses gateway

Gateway mode defaults to off. For Issue comments, set repository variable `CODEX_GATEWAY_ENABLED` to `true`. For a gateway-capable reusable revision, pass `codex_gateway_enabled: true` under the calling job's `with:` block. Both routes select managed Codex. The root Action receives `codex_gateway_enabled: "true"` and the two upstream key inputs.

| Role     | Responses base URL                           | Catalog model         |
| -------- | -------------------------------------------- | --------------------- |
| Main     | `https://allincode.top/v1`                   | `gpt-6.2-sol`         |
| Subagent | `https://opencode.ai/inference/go/openai/v1` | `deepseek-v4.1-flash` |

The host writes the model catalog from the versioned profile inside the isolated runtime directory and binds a temporary loopback port. An explicit `model` must match `gpt-6.2-sol` for this profile. [Versioned gateway profile](../src/codex/gateway-profile.json)

The host supplies these Codex `-c` overrides. The model catalog selects V1 delegation for both models.

| Config key                                                  | Host-supplied value                                    |
| ----------------------------------------------------------- | ------------------------------------------------------ |
| `model_provider`                                            | `"ci_gateway"`                                         |
| `model_providers.ci_gateway.name`                           | `"CI Responses Gateway"`                               |
| `model_providers.ci_gateway.base_url`                       | `"http://127.0.0.1:<port>/v1"` for this run            |
| `model_providers.ci_gateway.env_key`                        | `"CODEX_GATEWAY_TOKEN"`, the environment variable name |
| `model_providers.ci_gateway.wire_api`                       | `"responses"`                                          |
| `model_providers.ci_gateway.supports_websockets`            | `false`                                                |
| `model_providers.ci_gateway.capabilities.remote_compaction` | `"unsupported"`                                        |
| `model_catalog_json`                                        | Absolute path to the generated model catalog           |
| `features.multi_agent_v2`                                   | `false`                                                |
| `agents.enabled`                                            | `true`                                                 |
| `agents.default_subagent_model`                             | `"deepseek-v4.1-flash"`                                |
| `agents.default_subagent_reasoning_effort`                  | `"high"` from the current profile                      |

The host keeps `CODEX_MAIN_API_KEY` and `CODEX_SUBAGENT_API_KEY` and uses them on their respective HTTPS requests. Codex receives `CODEX_GATEWAY_TOKEN` for the loopback connection. The gateway maps the Codex session header to `x-opencode-session` for OpenCode Go. The calling repository's enforced allowlist needs `allincode.top` and `opencode.ai` when using these routes. Standard managed Codex uses `CODEX_API_KEY` and `api.openai.com`.

### Trace a reusable gateway task

In a job pinned to a gateway-capable reusable workflow revision, choose `agent_backend: codex`, pass `codex_gateway_enabled: true` and `prompt` through `with:`, and map `codex_main_api_key` and `codex_subagent_api_key` through `secrets:`. The workflow hands those fields to the managed Codex Action step. The host runs the main model and defaults native delegation to the OpenCode Go subagent model. [Verification status](README.md#verification-status)

## Claude advanced configuration

The following legacy Claude settings apply to the Claude compatibility path.

## Using Custom MCP Configuration

You can add custom MCP (Model Context Protocol) servers to extend Claude's capabilities using the `--mcp-config` flag in `claude_args`. These servers merge with the built-in GitHub MCP servers.

### Basic Example: Adding a Sequential Thinking Server

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    claude_args: |
      --mcp-config '{"mcpServers": {"sequential-thinking": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-sequential-thinking"]}}}'
      --allowedTools mcp__sequential-thinking__sequentialthinking
    # ... other inputs
```

### Passing Secrets to MCP Servers

For MCP servers that require sensitive information like API keys or tokens, you can create a configuration file with GitHub Secrets:

```yaml
- name: Create MCP Config
  run: |
    cat > /tmp/mcp-config.json << 'EOF'
    {
      "mcpServers": {
        "custom-api-server": {
          "command": "npx",
          "args": ["-y", "@example/api-server"],
          "env": {
            "API_KEY": "${{ secrets.CUSTOM_API_KEY }}",
            "BASE_URL": "https://api.example.com"
          }
        }
      }
    }
    EOF

- uses: anthropics/claude-code-action@v1
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    claude_args: |
      --mcp-config /tmp/mcp-config.json
    # ... other inputs
```

### Using Python MCP Servers with uv

For Python-based MCP servers managed with `uv`, you need to specify the directory containing your server:

```yaml
- name: Create MCP Config for Python Server
  run: |
    cat > /tmp/mcp-config.json << 'EOF'
    {
      "mcpServers": {
        "my-python-server": {
          "type": "stdio",
          "command": "uv",
          "args": [
            "--directory",
            "${{ github.workspace }}/path/to/server/",
            "run",
            "server_file.py"
          ]
        }
      }
    }
    EOF

- uses: anthropics/claude-code-action@v1
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    claude_args: |
      --mcp-config /tmp/mcp-config.json
      --allowedTools my-python-server__<tool_name>  # Replace <tool_name> with your server's tool names
    # ... other inputs
```

For example, if your Python MCP server is at `mcp_servers/weather.py`, you would use:

```yaml
"args":
  ["--directory", "${{ github.workspace }}/mcp_servers/", "run", "weather.py"]
```

### Multiple MCP Servers

You can add multiple MCP servers by using multiple `--mcp-config` flags:

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    claude_args: |
      --mcp-config /tmp/config1.json
      --mcp-config /tmp/config2.json
      --mcp-config '{"mcpServers": {"inline-server": {"command": "npx", "args": ["@example/server"]}}}'
    # ... other inputs
```

**Important**:

- Always use GitHub Secrets (`${{ secrets.SECRET_NAME }}`) for sensitive values like API keys, tokens, or passwords. Never hardcode secrets directly in the workflow file.
- Your custom servers will override any built-in servers with the same name.
- The `claude_args` supports multiple `--mcp-config` flags that will be merged together.

## Additional Permissions for CI/CD Integration

The `additional_permissions` input allows Claude to access GitHub Actions workflow information when you grant the necessary permissions. This is particularly useful for analyzing CI/CD failures and debugging workflow issues.

### Enabling GitHub Actions Access

To allow Claude to view workflow run results, job logs, and CI status:

1. **Grant the necessary permission to your GitHub token**:

   - When using the default `GITHUB_TOKEN`, add the `actions: read` permission to your workflow:

   ```yaml
   permissions:
     contents: write
     pull-requests: write
     issues: write
     actions: read # Add this line
   ```

2. **Configure the action with additional permissions**:

   ```yaml
   - uses: anthropics/claude-code-action@v1
     with:
       anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
       additional_permissions: |
         actions: read
       # ... other inputs
   ```

3. **Claude will automatically get access to CI/CD tools**:
   When you enable `actions: read`, Claude can use the following MCP tools:

   - `mcp__github_ci__get_ci_status` - View workflow run statuses
   - `mcp__github_ci__get_workflow_run_details` - Get detailed workflow information
   - `mcp__github_ci__download_job_log` - Download and analyze job logs

   On pull requests from outside contributors, the contributor can control the text of job logs. See [Security](./security.md#running-code-from-pull-requests) for how to turn off the tools that read them.

### Example: Debugging Failed CI Runs

```yaml
name: Claude CI Helper
on:
  issue_comment:
    types: [created]

permissions:
  contents: write
  pull-requests: write
  issues: write
  actions: read # Required for CI access

jobs:
  claude-ci-helper:
    runs-on: ubuntu-latest
    steps:
      - uses: anthropics/claude-code-action@v1
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          additional_permissions: |
            actions: read
          # Now Claude can respond to "@claude why did the CI fail?"
```

**Important Notes**:

- The GitHub token must have the corresponding permission in your workflow
- If the permission is missing, Claude will warn you and suggest adding it
- The following additional permissions can be requested beyond the defaults:
  - `actions: read`
  - `checks: read`
  - `discussions: read` or `discussions: write`
  - `workflows: read` or `workflows: write`
- Standard permissions (`contents: write`, `pull_requests: write`, `issues: write`) are always included and do not need to be specified

## Custom Environment Variables

You can pass custom environment variables to Claude Code execution using the `settings` input. This is useful for CI/test setups that require specific environment variables:

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    settings: |
      {
        "env": {
          "NODE_ENV": "test",
          "CI": "true",
          "DATABASE_URL": "postgres://test:test@localhost:5432/test_db"
        }
      }
    # ... other inputs
```

These environment variables will be available to Claude Code during execution, allowing it to run tests, build processes, or other commands that depend on specific environment configurations.

## Limiting Conversation Turns

You can limit the number of back-and-forth exchanges Claude can have during task execution using the `claude_args` input. This is useful for:

- Controlling costs by preventing runaway conversations
- Setting time boundaries for automated workflows
- Ensuring predictable behavior in CI/CD pipelines

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    claude_args: |
      --max-turns 5  # Limit to 5 conversation turns
    # ... other inputs
```

When the turn limit is reached, Claude will stop execution gracefully. Choose a value that gives Claude enough turns to complete typical tasks while preventing excessive usage.

## Custom Tools

By default, Claude only has access to:

- File operations (reading, committing, editing files, read-only git commands)
- Comment management (creating/updating comments)
- Basic GitHub operations

In [auto mode](./usage.md#permission-mode), the default, a safety review decides any Bash command that no allow rule covers. To let specific commands (e.g., npm install, npm test) run without review, or to allow them under `--permission-mode acceptEdits`, add them with `--allowedTools`:

**Note**: If your repository has a `.mcp.json` file in the root directory, Claude will automatically detect and use the MCP server tools defined there. However, these tools still need to be explicitly allowed.

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    claude_args: |
      --allowedTools "Bash(npm install),Bash(npm run test),Edit,Replace,NotebookEditCell"
      --disallowedTools "TaskOutput,KillTask"
    # ... other inputs
```

**Note**: On pull requests whose author does not have write access, commands that commonly run repository code, such as `npm`, are denied even if you allow them here. See [Security](./security.md#running-code-from-pull-requests).

**Note**: The base GitHub tools are always included. Use `--allowedTools` to add additional tools (including specific Bash commands), and `--disallowedTools` to prevent specific tools from being used.

## Custom Model

Specify a Claude model using `claude_args`:

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    claude_args: |
      --model claude-4-0-sonnet-20250805
    # ... other inputs
```

For provider-specific models:

```yaml
# AWS Bedrock
- uses: anthropics/claude-code-action@v1
  with:
    use_bedrock: "true"
    claude_args: |
      --model anthropic.claude-4-0-sonnet-20250805-v1:0
    # ... other inputs

# Google Vertex AI
- uses: anthropics/claude-code-action@v1
  with:
    use_vertex: "true"
    claude_args: |
      --model claude-4-0-sonnet@20250805
    # ... other inputs
```

### 1M context models through an API gateway

When `ANTHROPIC_BASE_URL` points to an Anthropic-compatible API gateway,
Claude Code may not be able to verify that the gateway supports a model's native
1M context window and can budget the session at 200K instead. Append the
`[1m]` selector to explicitly use the 1M context window for supported models,
including Claude Opus 5 and Claude Sonnet 5:

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    claude_args: |
      --model "claude-opus-5[1m]"
    # ... other inputs
```

Use the same selector when setting a model through `ANTHROPIC_MODEL` or another
Claude Code model environment variable. The selector is resolved by Claude Code
before requests are sent to the provider. The action's sanitized result output
includes each model's resolved
`contextWindow` and `maxOutputTokens` under `modelUsage`, so these limits are
visible without enabling `show_full_output`.

## Claude Code Settings

You can provide Claude Code settings to customize behavior such as model selection, environment variables, permissions, and hooks. Settings can be provided either as a JSON string or a path to a settings file.

### Option 1: Settings File

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    settings: "path/to/settings.json"
    # ... other inputs
```

### Option 2: Inline Settings

```yaml
- uses: anthropics/claude-code-action@v1
  with:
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
    # ... other inputs
```

The settings support all Claude Code settings options including:

- `model`: Override the default model
- `env`: Environment variables for the session
- `permissions`: Tool usage permissions
- `hooks`: Pre/post tool execution hooks
- And more...

For a complete list of available settings and their descriptions, see the [Claude Code settings documentation](https://docs.anthropic.com/en/docs/claude-code/settings).

**Notes**:

- The `enableAllProjectMcpServers` setting is always set to `true` by this action to ensure MCP servers work correctly.
- The `claude_args` input provides direct access to Claude Code CLI arguments and takes precedence over settings.
- We recommend using `claude_args` for simple configurations and `settings` for complex configurations with hooks and environment variables.

## Migration from Deprecated Inputs

Many individual input parameters have been consolidated into `claude_args` or `settings`. Here's how to migrate:

| Old Input             | New Approach                                                    |
| --------------------- | --------------------------------------------------------------- |
| `allowed_tools`       | Use `claude_args: "--allowedTools Tool1,Tool2"`                 |
| `disallowed_tools`    | Use `claude_args: "--disallowedTools Tool1,Tool2"`              |
| `max_turns`           | Use `claude_args: "--max-turns 10"`                             |
| `model`               | Use `claude_args: "--model claude-4-0-sonnet-20250805"`         |
| `claude_env`          | Use `settings` with `"env"` object                              |
| `custom_instructions` | Use `claude_args: "--append-system-prompt 'Your instructions'"` |
| `mcp_config`          | Use `claude_args: "--mcp-config '{...}'"`                       |
| `direct_prompt`       | Use `prompt` input instead                                      |
| `override_prompt`     | Use `prompt` with GitHub context variables                      |

## Custom Executables for Specialized Environments

For specialized environments like Nix, custom container setups, or other package management systems where the default installation doesn't work, you can provide your own executables:

### Custom Claude Code Executable

Use `path_to_claude_code_executable` to provide your own Claude Code binary instead of using the automatically installed version:

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    path_to_claude_code_executable: "/path/to/custom/claude"
    # ... other inputs
```

### Custom Bun Executable

Use `path_to_bun_executable` to provide your own Bun runtime instead of the default installation:

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    path_to_bun_executable: "/path/to/custom/bun"
    # ... other inputs
```

**Important**: Using incompatible versions may cause the action to fail. Ensure your custom executables are compatible with the action's requirements.
