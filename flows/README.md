# Flow declarations

`comment`, `pr-review`, and `pr-review-multi` are versioned host-owned flow configurations. A GitHub workflow selects a flow ID and trigger, while the selected YAML declares its scope, prompt, native agents, skills, structured output, and publisher. Repository settings provide the backend, model roles, deadline, and diagnostic level.

`pr-review-multi` is a fixed Host-owned pipeline rather than a native-subagent flow: Router, the Router-selected independent specialists, deterministic Normalizer, and Judge share one immutable snapshot but never share a Result MCP socket, HOME, temporary directory, or diagnostics. The Judge reads Host-validated candidates from the internal read-only `/agent/context` mount. The public `FlowConfig.scope` remains limited to `head`, `base`, `diff`, and `worktree`.

The checked-in repository workflows intentionally remain on `flow_id: pr-review` until the merged Action revision is selected by a post-merge pin uplift. This keeps the implementation PR compatible with its reviewed ancestor Action pin.

The tables and examples below are generated from the runtime Zod schemas, field metadata, registration catalog, checked-in flow YAML, and repository-input constructor. Run `bun run docs:generate` after changing any of those sources.

## Flow registry

<!-- BEGIN GENERATED: flow-index -->

| Flow              | YAML                               | Read-only | Description                                                                                     |
| ----------------- | ---------------------------------- | --------- | ----------------------------------------------------------------------------------------------- |
| `comment`         | `config/flows/comment.yml`         | Yes       | Answers one Issue, pull request, or review-thread comment from a read-only repository snapshot. |
| `pr-review`       | `config/flows/pr-review.yml`       | Yes       | Reviews a pull request head and its diff, with optional native subagent delegation.             |
| `pr-review-multi` | `config/flows/pr-review-multi.yml` | Yes       | Runs the host-owned Router, specialist, Normalizer, and Judge review pipeline.                  |

<!-- END GENERATED: flow-index -->

## Flow configuration fields

<!-- BEGIN GENERATED: flow-config-fields -->

| Field                           | Type                      | Required | Allowed values                                  | Description                                                                               |
| ------------------------------- | ------------------------- | -------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `schemaVersion`                 | literal                   | Yes      | `1`                                             | Flow configuration schema version.                                                        |
| `version`                       | positive integer          | Yes      | —                                               | Version of this flow definition.                                                          |
| `scope`                         | array<scope>              | Yes      | `head`, `base`, `diff`, `worktree`              | Visible source scopes. Read-only scopes require head; worktree is writable and exclusive. |
| `prompt`                        | prompt ID                 | Yes      | —                                               | Registered main-agent prompt resource.                                                    |
| `agents`                        | object                    | Yes      | —                                               | Main agent and named native subagent definitions.                                         |
| `agents.main.tools`             | array<capability>         | Yes      | `list`, `read`, `search`, `write`, `shell.exec` | Logical tools requested by the main agent.                                                |
| `agents.subagents`              | map<agent ID, definition> | Yes      | —                                               | Registered native subagents. An empty map keeps the flow main-agent-only.                 |
| `agents.subagents.<name>.tools` | array<capability>         | Yes      | `list`, `read`, `search`, `write`, `shell.exec` | Logical tools requested by a native subagent.                                             |
| `skills`                        | array<skill ID>           | Yes      | —                                               | Registered skill resources installed for the task.                                        |
| `output`                        | versioned output ID       | Yes      | —                                               | Registered structured result contract.                                                    |
| `publish`                       | publish ID                | Yes      | —                                               | Registered host publication target.                                                       |

<!-- END GENERATED: flow-config-fields -->

## Repository settings

<!-- BEGIN GENERATED: flow-repository-settings -->

| Field            | Type             | Required | Allowed values                 | Action inputs                                                                   | Default   | Description                                                                        |
| ---------------- | ---------------- | -------- | ------------------------------ | ------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------- |
| `backend`        | enum             | Yes      | `codex`, `claude`, `codebuddy` | `agent_backend`                                                                 | `codex`   | CLI backend selected for the task.                                                 |
| `mainModel`      | string \| null   | Yes      | —                              | `codex_main_model`, `claude_main_model`, `model (codebuddy)`                    | `empty`   | Main model selection. Codex and Claude require a catalog provider/model reference. |
| `subagentModel`  | string \| null   | Yes      | —                              | `codex_subagent_model`, `claude_subagent_model`, `model (codebuddy, inherited)` | `empty`   | Subagent model selection. CodeBuddy requires this to equal mainModel.              |
| `timeoutSeconds` | positive integer | Yes      | —                              | `timeout_seconds`                                                               | `1800`    | Whole-run deadline, including a potential resume turn.                             |
| `diagnosticMode` | enum             | Yes      | `summary`, `full`              | `diagnostic_mode`                                                               | `summary` | Managed diagnostic capture level.                                                  |

<!-- END GENERATED: flow-repository-settings -->

## Checked-in configurations

<!-- BEGIN GENERATED: flow-config-examples -->

### `comment`

Source: `config/flows/comment.yml`. Answers one Issue, pull request, or review-thread comment from a read-only repository snapshot.

```yaml
schemaVersion: 1
version: 1
scope: [head]
prompt: comment-reply
agents:
  main:
    tools: [list, read, search]
  subagents: {}
skills: []
output: comment-reply@1
publish: github-reply
```

### `pr-review`

Source: `config/flows/pr-review.yml`. Reviews a pull request head and its diff, with optional native subagent delegation.

```yaml
schemaVersion: 1
version: 1
scope: [head, diff]
prompt: pr-review
agents:
  main:
    tools: [list, read, search]
  subagents:
    test-coverage-reviewer:
      tools: [list, read, search]
skills: [pr-review-checklist]
output: pr-review-report@1
publish: github-pr-review
```

### `pr-review-multi`

Source: `config/flows/pr-review-multi.yml`. Runs the host-owned Router, specialist, Normalizer, and Judge review pipeline.

```yaml
schemaVersion: 1
version: 1
scope: [head, diff]
prompt: pr-review
agents:
  main:
    tools: [list, read, search]
  subagents: {}
skills: []
output: pr-review-report@1
publish: github-pr-review
```

<!-- END GENERATED: flow-config-examples -->

## Required resources

Resource existence is checked before a backend can be prepared.

<!-- BEGIN GENERATED: flow-resources -->

| Kind     | ID                       | Source                                      | Description                                                             |
| -------- | ------------------------ | ------------------------------------------- | ----------------------------------------------------------------------- |
| `prompt` | `comment-reply`          | `flows/prompts/comment-reply.md`            | Main prompt for the comment flow.                                       |
| `prompt` | `pr-review`              | `flows/prompts/pr-review.md`                | Main prompt for the pull request review flow.                           |
| `agent`  | `test-coverage-reviewer` | `flows/agents/test-coverage-reviewer.md`    | Native subagent instructions for checking regression and test coverage. |
| `skill`  | `pr-review-checklist`    | `flows/skills/pr-review-checklist/SKILL.md` | Checklist for verifying findings, line anchors, and duplicate findings. |

<!-- END GENERATED: flow-resources -->

## Capability mapping

Flow configurations declare logical capabilities. The compiler resolves them to the selected backend's actual tools and fails before model execution when a mapping is absent.

<!-- BEGIN GENERATED: flow-tool-mappings -->

| Backend     | Model roles         | Native subagents | Resume | Capability   | Backend tools          | Constraint                                                         |
| ----------- | ------------------- | ---------------- | ------ | ------------ | ---------------------- | ------------------------------------------------------------------ |
| `codex`     | `main-and-subagent` | Yes              | Yes    | `list`       | `mcp__workspace__Glob` | Uses the host-owned workspace Glob tool.                           |
| `codex`     | `main-and-subagent` | Yes              | Yes    | `read`       | `mcp__workspace__Read` | Uses the host-owned workspace Read tool.                           |
| `codex`     | `main-and-subagent` | Yes              | Yes    | `search`     | `mcp__workspace__Grep` | Uses the host-owned workspace Grep tool with structured arguments. |
| `codex`     | `main-and-subagent` | Yes              | Yes    | `write`      | `apply_patch`          | Uses the native apply_patch tool without requiring shell access.   |
| `codex`     | `main-and-subagent` | Yes              | Yes    | `shell.exec` | `exec_command`         | Requires sandboxed command execution.                              |
| `claude`    | `main-and-subagent` | Yes              | Yes    | `list`       | `Glob`                 | Native file-pattern tool.                                          |
| `claude`    | `main-and-subagent` | Yes              | Yes    | `read`       | `Read`                 | Native file-read tool.                                             |
| `claude`    | `main-and-subagent` | Yes              | Yes    | `search`     | `Grep`                 | Native content-search tool.                                        |
| `claude`    | `main-and-subagent` | Yes              | Yes    | `write`      | `Write`, `Edit`        | Available only in worktree scope.                                  |
| `claude`    | `main-and-subagent` | Yes              | Yes    | `shell.exec` | `Bash`                 | Requires sandboxed command execution.                              |
| `codebuddy` | `single`            | Yes              | Yes    | `list`       | `Glob`                 | Native file-pattern tool.                                          |
| `codebuddy` | `single`            | Yes              | Yes    | `read`       | `Read`                 | Native file-read tool.                                             |
| `codebuddy` | `single`            | Yes              | Yes    | `search`     | `Grep`                 | Native content-search tool.                                        |
| `codebuddy` | `single`            | Yes              | Yes    | `write`      | `Write`, `Edit`        | Available only in worktree scope.                                  |
| `codebuddy` | `single`            | Yes              | Yes    | `shell.exec` | `Bash`                 | Requires sandboxed command execution.                              |

<!-- END GENERATED: flow-tool-mappings -->

## Result and publication compatibility

Output contracts and publishers are registered together so a flow cannot select an incompatible pair.

<!-- BEGIN GENERATED: flow-output-publish -->

### Output contracts

| Output               | Flows                          | Compatible publishers | Item kinds                                               | Whole-result rule                                                                  |
| -------------------- | ------------------------------ | --------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `comment-reply@1`    | `comment`                      | `github-reply`        | `reply` (`body`)                                         | Requires exactly one valid reply item.                                             |
| `pr-review-report@1` | `pr-review`, `pr-review-multi` | `github-pr-review`    | `summary` (`body`)<br>`finding` (`path`, `line`, `body`) | Requires one summary and zero or more findings with valid right-side diff anchors. |

### Publishers

| Publisher          | Flows                          | Target kinds                                                       | Description                                                                 |
| ------------------ | ------------------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `github-reply`     | `comment`                      | `issue-conversation`, `pull-request-conversation`, `review-thread` | Publishes a validated reply to the host-bound original GitHub conversation. |
| `github-pr-review` | `pr-review`, `pr-review-multi` | `pull-request-review`                                              | Publishes one freshness-checked COMMENT review with inline findings.        |

<!-- END GENERATED: flow-output-publish -->

## CLI launch arguments

These complete examples are produced by the same argument builder used by the managed runner. Codex includes its required workspace and result MCP servers; Claude and CodeBuddy include native `Glob`/`Read`/`Grep` plus the required result MCP server. Start and resume rows reflect the current flow's host-controlled session behavior.

<!-- BEGIN GENERATED: flow-cli-commands -->

| Backend     | Mode     | Arguments                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex`     | `start`  | `--ask-for-approval never exec --json --ignore-user-config --ignore-rules --skip-git-repo-check --sandbox read-only --model provider/model -c web_search="disabled" -c tools.web_search=false -c tools.update_plan.enabled=false -c tools.experimental_request_user_input.enabled=false -c features.view_image=false -c features.sleep_tool=false -c features.codex_hooks=false -c features.apps=false -c features.plugins=false -c features.memory_tool=false -c features.standalone_web_search=false -c features.shell_tool=false -c features.unified_exec=false -c features.collab=false -c features.multi_agent_v2=false -c agents.enabled=false -c mcp_servers.workspace.command="/agent/runtime/bin/bun" -c mcp_servers.workspace.args=["--no-env-file","--config=/agent/runtime/workspace-tools-bunfig.toml","--tsconfig-override=/agent/runtime/workspace-tools-tsconfig.json","/agent/runtime/workspace-tools-launcher.ts","/agent/runtime/workspace-tools-server.ts","/agent/runtime/workspace-tools-bunfig.toml","/agent/runtime/workspace-tools-tsconfig.json","/agent/workspace","","","","/agent/home/workspace-tools-state.json","/agent/runtime/vendor/x86_64-unknown-linux-musl/codex-path/rg"] -c mcp_servers.workspace.cwd="/agent/workspace" -c mcp_servers.workspace.enabled=true -c mcp_servers.workspace.required=true -c mcp_servers.workspace.startup_readiness="connection" -c mcp_servers.workspace.startup_timeout_sec=10 -c mcp_servers.workspace.tool_timeout_sec=20 -c mcp_servers.workspace.default_tools_approval_mode="approve" -c mcp_servers.workspace.enabled_tools=["Glob","Read","Grep"] -c mcp_servers.workspace.env_vars=[] -c mcp_servers.result.command="/agent/runtime/bin/bun" -c mcp_servers.result.args=["--no-env-file","--config=/agent/runtime/result-stdio-bunfig.toml","--tsconfig-override=/agent/runtime/result-stdio-tsconfig.json","/agent/runtime/result-stdio-launcher.ts","/agent/runtime/result-stdio-main.ts","/agent/runtime/result-stdio-bunfig.toml","/agent/runtime/result-stdio-tsconfig.json","/agent/ipc/result.sock"] -c mcp_servers.result.cwd="/agent/workspace" -c mcp_servers.result.enabled=true -c mcp_servers.result.required=true -c mcp_servers.result.startup_readiness="connection" -c mcp_servers.result.startup_timeout_sec=10 -c mcp_servers.result.tool_timeout_sec=20 -c mcp_servers.result.default_tools_approval_mode="approve" -c mcp_servers.result.enabled_tools=["submit_result","update_result"] -c mcp_servers.result.env_vars=[] -`                           |
| `codex`     | `resume` | `--ask-for-approval never exec resume session-id --json --ignore-user-config --ignore-rules --skip-git-repo-check -c sandbox_mode="read-only" --model provider/model -c web_search="disabled" -c tools.web_search=false -c tools.update_plan.enabled=false -c tools.experimental_request_user_input.enabled=false -c features.view_image=false -c features.sleep_tool=false -c features.codex_hooks=false -c features.apps=false -c features.plugins=false -c features.memory_tool=false -c features.standalone_web_search=false -c features.shell_tool=false -c features.unified_exec=false -c features.collab=false -c features.multi_agent_v2=false -c agents.enabled=false -c mcp_servers.workspace.command="/agent/runtime/bin/bun" -c mcp_servers.workspace.args=["--no-env-file","--config=/agent/runtime/workspace-tools-bunfig.toml","--tsconfig-override=/agent/runtime/workspace-tools-tsconfig.json","/agent/runtime/workspace-tools-launcher.ts","/agent/runtime/workspace-tools-server.ts","/agent/runtime/workspace-tools-bunfig.toml","/agent/runtime/workspace-tools-tsconfig.json","/agent/workspace","","","","/agent/home/workspace-tools-state.json","/agent/runtime/vendor/x86_64-unknown-linux-musl/codex-path/rg"] -c mcp_servers.workspace.cwd="/agent/workspace" -c mcp_servers.workspace.enabled=true -c mcp_servers.workspace.required=true -c mcp_servers.workspace.startup_readiness="connection" -c mcp_servers.workspace.startup_timeout_sec=10 -c mcp_servers.workspace.tool_timeout_sec=20 -c mcp_servers.workspace.default_tools_approval_mode="approve" -c mcp_servers.workspace.enabled_tools=["Glob","Read","Grep"] -c mcp_servers.workspace.env_vars=[] -c mcp_servers.result.command="/agent/runtime/bin/bun" -c mcp_servers.result.args=["--no-env-file","--config=/agent/runtime/result-stdio-bunfig.toml","--tsconfig-override=/agent/runtime/result-stdio-tsconfig.json","/agent/runtime/result-stdio-launcher.ts","/agent/runtime/result-stdio-main.ts","/agent/runtime/result-stdio-bunfig.toml","/agent/runtime/result-stdio-tsconfig.json","/agent/ipc/result.sock"] -c mcp_servers.result.cwd="/agent/workspace" -c mcp_servers.result.enabled=true -c mcp_servers.result.required=true -c mcp_servers.result.startup_readiness="connection" -c mcp_servers.result.startup_timeout_sec=10 -c mcp_servers.result.tool_timeout_sec=20 -c mcp_servers.result.default_tools_approval_mode="approve" -c mcp_servers.result.enabled_tools=["submit_result","update_result"] -c mcp_servers.result.env_vars=[] -` |
| `claude`    | `start`  | `--print --verbose --output-format stream-json --input-format stream-json --strict-mcp-config --mcp-config {"mcpServers":{"result":{"type":"stdio","command":"/agent/runtime/bin/bun","args":["--no-env-file","--config=/agent/runtime/result-stdio-bunfig.toml","--tsconfig-override=/agent/runtime/result-stdio-tsconfig.json","/agent/runtime/result-stdio-launcher.ts","/agent/runtime/result-stdio-main.ts","/agent/runtime/result-stdio-bunfig.toml","/agent/runtime/result-stdio-tsconfig.json","/agent/ipc/result.sock"],"env":{}}}} --setting-sources user --permission-mode dontAsk --tools Glob,Read,Grep --allowedTools Glob,Read,Grep,mcp__result__submit_result,mcp__result__update_result --model provider/model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `claude`    | `resume` | `--print --verbose --output-format stream-json --input-format stream-json --strict-mcp-config --mcp-config {"mcpServers":{"result":{"type":"stdio","command":"/agent/runtime/bin/bun","args":["--no-env-file","--config=/agent/runtime/result-stdio-bunfig.toml","--tsconfig-override=/agent/runtime/result-stdio-tsconfig.json","/agent/runtime/result-stdio-launcher.ts","/agent/runtime/result-stdio-main.ts","/agent/runtime/result-stdio-bunfig.toml","/agent/runtime/result-stdio-tsconfig.json","/agent/ipc/result.sock"],"env":{}}}} --setting-sources user --permission-mode dontAsk --tools Glob,Read,Grep --allowedTools Glob,Read,Grep,mcp__result__submit_result,mcp__result__update_result --resume session-id --model provider/model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `codebuddy` | `start`  | `--print --verbose --output-format stream-json --input-format stream-json --strict-mcp-config --mcp-config {"mcpServers":{"result":{"type":"stdio","command":"/agent/runtime/bin/bun","args":["--no-env-file","--config=/agent/runtime/result-stdio-bunfig.toml","--tsconfig-override=/agent/runtime/result-stdio-tsconfig.json","/agent/runtime/result-stdio-launcher.ts","/agent/runtime/result-stdio-main.ts","/agent/runtime/result-stdio-bunfig.toml","/agent/runtime/result-stdio-tsconfig.json","/agent/ipc/result.sock"],"env":{}}}} --setting-sources user --settings {"sandbox":{"enabled":false},"permissions":{"allow":["Glob","Read","Grep","mcp__result__submit_result","mcp__result__update_result","ToolSearch","DeferExecuteTool"]}} --permission-mode dontAsk --tools Glob,Read,Grep,ToolSearch,DeferExecuteTool --allowedTools Glob,Read,Grep,mcp__result__submit_result,mcp__result__update_result,ToolSearch,DeferExecuteTool --model codebuddy-model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `codebuddy` | `resume` | `--print --verbose --output-format stream-json --input-format stream-json --strict-mcp-config --mcp-config {"mcpServers":{"result":{"type":"stdio","command":"/agent/runtime/bin/bun","args":["--no-env-file","--config=/agent/runtime/result-stdio-bunfig.toml","--tsconfig-override=/agent/runtime/result-stdio-tsconfig.json","/agent/runtime/result-stdio-launcher.ts","/agent/runtime/result-stdio-main.ts","/agent/runtime/result-stdio-bunfig.toml","/agent/runtime/result-stdio-tsconfig.json","/agent/ipc/result.sock"],"env":{}}}} --setting-sources user --settings {"sandbox":{"enabled":false},"permissions":{"allow":["Glob","Read","Grep","mcp__result__submit_result","mcp__result__update_result","ToolSearch","DeferExecuteTool"]}} --permission-mode dontAsk --tools Glob,Read,Grep,ToolSearch,DeferExecuteTool --allowedTools Glob,Read,Grep,mcp__result__submit_result,mcp__result__update_result,ToolSearch,DeferExecuteTool --resume session-id --model codebuddy-model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

<!-- END GENERATED: flow-cli-commands -->

## Result MCP contract

<!-- BEGIN GENERATED: result-mcp-contract -->

The result MCP advertises only these tools. The checked-in definition is the runtime `tools/list` source.

```json
[
  {
    "name": "submit_result",
    "description": "Submit one validated result item. Retrying with the same requestId and body returns the original receipt.",
    "inputSchema": {
      "type": "object",
      "additionalProperties": false,
      "required": ["requestId", "item"],
      "properties": {
        "requestId": {
          "type": "string",
          "minLength": 1
        },
        "item": {
          "type": "object",
          "additionalProperties": true
        }
      }
    }
  },
  {
    "name": "update_result",
    "description": "Replace or withdraw one previously submitted result by resultId. Replace requires the complete new item.",
    "inputSchema": {
      "type": "object",
      "additionalProperties": false,
      "required": ["requestId", "resultId", "operation"],
      "properties": {
        "requestId": {
          "type": "string",
          "minLength": 1
        },
        "resultId": {
          "type": "string",
          "minLength": 1
        },
        "operation": {
          "enum": ["replace", "withdraw"]
        },
        "item": {
          "type": "object",
          "additionalProperties": true
        }
      }
    }
  }
]
```

Stable tool error codes: `invalid-request`, `invalid-item`, `unknown-result`, `request-conflict`, `forbidden`, `missing-result`, `locked-result`, `limit-exceeded`, `internal-error`.

`submit_result` accepts `requestId` and one `item`. `update_result` accepts `requestId`, `resultId`, `operation` (`replace` or `withdraw`), and an `item` only for `replace`. Reusing a `requestId` with different content returns `request-conflict`.

<!-- END GENERATED: result-mcp-contract -->
