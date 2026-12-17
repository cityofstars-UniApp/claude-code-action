# Flow configuration and Agent resources

This directory owns the declarative flow YAML, Agent prompts, and optional skills. The runtime implementation remains under `src/flows/`; `config/` contains only versioned configuration and Agent-facing resources.

`comment` and `pr-review` are the only versioned host-owned flow configurations. A GitHub workflow selects one flow ID and trigger, while the selected YAML declares its deterministic node graph, scope, prompts, skills, named outputs, transforms, and publisher. Repository settings provide one run-level backend/model route, deadline, and diagnostic level.

`pr-review` is the v2 multi-node graph: Router, zero or more selected specialists, deterministic Normalizer, Judge, report compiler, and one publisher share one immutable snapshot while each active node attempt receives an isolated Result MCP environment. The checked-in workflow file `pr-review-multi.yml` invokes `flow_id: pr-review`. Direct Action callers and internal reusable-workflow Actions pin accepted runtime `1825af7fc22d099aed875ce4c423eedd80b24762`. Reusable callers pin the final workflow object at `e6fefdc5e25c6e61cfe498387931612515946676`.

The tables and examples below are generated from the runtime Zod schemas, field metadata, registration catalog, checked-in flow YAML, and repository-input constructor. Run `bun run docs:generate` after changing any of those sources.

## Flow registry

<!-- BEGIN GENERATED: flow-index -->

| Flow           | YAML                            | Read-only | Description                                                            |
| -------------- | ------------------------------- | --------- | ---------------------------------------------------------------------- |
| `comment`      | `config/flows/comment.yml`      | Yes       | Answers one entity comment with a validated conversation reply.        |
| `pr-review`    | `config/flows/pr-review.yml`    | Yes       | Runs the declarative Router, specialists, Judge and publication graph. |
| `implement`    | `config/flows/implement.yml`    | Yes       | Implements an authorized Issue plan and delivers a task branch.        |
| `implement-pr` | `config/flows/implement-pr.yml` | Yes       | Implements an authorized Issue plan and delivers a draft pull request. |

<!-- END GENERATED: flow-index -->

## Flow configuration fields

<!-- BEGIN GENERATED: flow-config-fields -->

| Field           | Type             | Required | Allowed values                     | Description                                             |
| --------------- | ---------------- | -------- | ---------------------------------- | ------------------------------------------------------- |
| `schemaVersion` | literal          | Yes      | `2`                                | Declarative workflow schema version.                    |
| `workflow`      | workflow ID      | Yes      | —                                  | Registered public workflow ID.                          |
| `version`       | positive integer | Yes      | —                                  | Declarative workflow content version.                   |
| `runtime`       | literal          | Yes      | `linux-bubblewrap`                 | Host-owned Agent runtime.                               |
| `scope`         | array<scope>     | Yes      | `head`, `base`, `diff`, `worktree` | Read-only repository views required by the workflow.    |
| `settings`      | object           | Yes      | —                                  | Frozen timeout and serial fail-fast execution settings. |
| `nodes`         | array<node>      | Yes      | —                                  | Agent, reduce, and publish nodes in declaration order.  |

An agent node can set `agent.resume.prompts` to a nonempty map from `RESULT_MISSING`, `RESULT_INVALID`, or `UNCOMMITTED_CHANGES` to registered prompt IDs under `config/prompts/resume/`. The last code requires a writable worktree with shell. `agent.resume.maxResumes` accepts `0` or `1` and defaults to `1` when the block is present. The whole attempt shares the budget.

<!-- END GENERATED: flow-config-fields -->

## Repository settings

<!-- BEGIN GENERATED: flow-repository-settings -->

| Field              | Type             | Required | Allowed values                         | Action inputs                                                                   | Default   | Description                                                                        |
| ------------------ | ---------------- | -------- | -------------------------------------- | ------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------- |
| `backend`          | enum             | Yes      | `codex`, `claude`, `codebuddy`, `fake` | `agent_backend`                                                                 | `codex`   | CLI backend selected for the task.                                                 |
| `mainModel`        | string \| null   | Yes      | —                                      | `codex_main_model`, `claude_main_model`, `model (codebuddy)`                    | `empty`   | Main model selection. Codex and Claude require a catalog provider/model reference. |
| `subagentModel`    | string \| null   | Yes      | —                                      | `codex_subagent_model`, `claude_subagent_model`, `model (codebuddy, inherited)` | `empty`   | Subagent model selection. CodeBuddy requires this to equal mainModel.              |
| `timeoutSeconds`   | positive integer | Yes      | —                                      | `timeout_seconds`                                                               | `1800`    | Whole-run deadline, including a potential resume turn.                             |
| `diagnosticMode`   | enum             | Yes      | `summary`, `full`                      | `diagnostic_mode`                                                               | `summary` | Managed diagnostic capture level.                                                  |
| `maxParallelNodes` | integer          | Yes      | —                                      | `max_parallel_nodes`                                                            | `1`       | Maximum simultaneously running workflow nodes, from 1 to 8.                        |

<!-- END GENERATED: flow-repository-settings -->

## Checked-in configurations

<!-- BEGIN GENERATED: flow-config-examples -->

### `comment`

Source: `config/flows/comment.yml`. Answers one entity comment with a validated conversation reply.

```yaml
schemaVersion: 2
workflow: comment
version: 1
runtime: linux-bubblewrap
scope:
  - head
settings:
  totalTimeoutSeconds: 3600
  execution:
    mode: serial-topological
    order: declaration
  failFast: true
nodes:
  - meta:
      id: comment-agent
      type: agent
      outputs:
        reply:
          contract: comment-reply@1
          canonical: true
    agent:
      agentName: comment
      prompt: comment-agent
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes:
          - head
      tools:
        - read
        - glob
        - grep
  - meta:
      id: publish-reply
      type: publish
      outputs:
        publication:
          contract: publication-result@1
          canonical: true
    publish:
      handler: github-reply
      input: results.comment-agent.reply
```

### `pr-review`

Source: `config/flows/pr-review.yml`. Runs the declarative Router, specialists, Judge and publication graph.

```yaml
schemaVersion: 2
workflow: pr-review
version: 2
runtime: linux-bubblewrap
scope:
  - head
  - diff
settings:
  totalTimeoutSeconds: 7200
  execution:
    mode: serial-topological
    order: declaration
  failFast: true
nodes:
  - meta:
      id: router
      type: agent
      outputs:
        selection:
          contract: review-selection@1
          canonical: true
    agent:
      agentName: router
      prompt: router
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes:
          - head
          - diff
      tools:
        - read
        - glob
        - grep
  - meta:
      id: review-correctness
      type: agent
      when:
        ref: results.router.selection.correctness
        equals: true
      outputs:
        findings:
          contract: review-candidates@1
          canonical: true
    agent:
      agentName: correctness
      prompt: review-correctness
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes:
          - head
          - diff
      tools: [read, glob, grep]
  - meta:
      id: review-compatibility
      type: agent
      when:
        ref: results.router.selection.compatibility
        equals: true
      outputs:
        findings:
          contract: review-candidates@1
          canonical: true
    agent:
      agentName: compatibility
      prompt: review-compatibility
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes: [head, diff]
      tools: [read, glob, grep]
  - meta:
      id: review-tests
      type: agent
      when:
        ref: results.router.selection.tests
        equals: true
      outputs:
        findings:
          contract: review-candidates@1
          canonical: true
    agent:
      agentName: tests
      prompt: review-tests
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes: [head, diff]
      tools: [read, glob, grep]
  - meta:
      id: review-security
      type: agent
      when:
        ref: results.router.selection.security
        equals: true
      outputs:
        findings:
          contract: review-candidates@1
          canonical: true
    agent:
      agentName: security
      prompt: review-security
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes: [head, diff]
      tools: [read, glob, grep]
  - meta:
      id: review-performance
      type: agent
      when:
        ref: results.router.selection.performance
        equals: true
      outputs:
        findings:
          contract: review-candidates@1
          canonical: true
    agent:
      agentName: performance
      prompt: review-performance
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes: [head, diff]
      tools: [read, glob, grep]
  - meta:
      id: review-documentation
      type: agent
      when:
        ref: results.router.selection.documentation
        equals: true
      outputs:
        findings:
          contract: review-candidates@1
          canonical: true
    agent:
      agentName: documentation
      prompt: review-documentation
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes: [head, diff]
      tools: [read, glob, grep]
  - meta:
      id: review-duplication
      type: agent
      when:
        ref: results.router.selection.duplication
        equals: true
      outputs:
        findings:
          contract: review-candidates@1
          canonical: true
    agent:
      agentName: duplication
      prompt: review-duplication
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes: [head, diff]
      tools: [read, glob, grep]
  - meta:
      id: normalize-candidates
      type: reduce
      outputs:
        candidates:
          contract: normalized-candidates@1
          canonical: true
    reduce:
      handler: review-normalizer@1
      inputs:
        candidates:
          - results.review-correctness.findings
          - results.review-compatibility.findings
          - results.review-tests.findings
          - results.review-security.findings
          - results.review-performance.findings
          - results.review-documentation.findings
          - results.review-duplication.findings
  - meta:
      id: judge
      type: agent
      outputs:
        report:
          contract: review-judge-report@1
          canonical: true
    agent:
      agentName: judge
      prompt: judge
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
      modelRole: main
      context:
        scopes: [head, diff]
        results:
          - results.router.selection
          - results.normalize-candidates.candidates
      tools: [read, glob, grep]
  - meta:
      id: compile-review-report
      type: reduce
      outputs:
        report:
          contract: pr-review-report@1
          canonical: true
    reduce:
      handler: review-report-compiler@1
      inputs:
        report: results.judge.report
        candidates: results.normalize-candidates.candidates
  - meta:
      id: publish-review
      type: publish
      outputs:
        publication:
          contract: publication-result@1
          canonical: true
    publish:
      handler: github-pr-review
      input: results.compile-review-report.report
```

### `implement`

Source: `config/flows/implement.yml`. Implements an authorized Issue plan and delivers a task branch.

```yaml
schemaVersion: 2
workflow: implement
version: 1
runtime: linux-bubblewrap
scope: [worktree]
settings:
  totalTimeoutSeconds: 3600
  execution:
    mode: serial-topological
    order: declaration
  failFast: true
nodes:
  - meta:
      id: implement
      type: agent
      outputs:
        implementation:
          contract: implementation-result@1
          canonical: true
    agent:
      agentName: implement
      prompt: implement-issue
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-result-invalid
          UNCOMMITTED_CHANGES: resume-uncommitted-changes
      modelRole: main
      context:
        scopes: [worktree]
      tools: [read, glob, grep, write, shell]
  - meta:
      id: publish-branch
      type: publish
      outputs:
        publication:
          contract: implementation-publication@1
          canonical: true
    publish:
      handler: publish-branch
      input: results.implement.implementation
```

### `implement-pr`

Source: `config/flows/implement-pr.yml`. Implements an authorized Issue plan and delivers a draft pull request.

```yaml
schemaVersion: 2
workflow: implement-pr
version: 1
runtime: linux-bubblewrap
scope: [worktree]
settings:
  totalTimeoutSeconds: 3600
  execution:
    mode: serial-topological
    order: declaration
  failFast: true
nodes:
  - meta:
      id: implement
      type: agent
      outputs:
        implementation:
          contract: implementation-result@1
          canonical: true
    agent:
      agentName: implement
      prompt: implement-issue
      resume:
        prompts:
          RESULT_MISSING: resume-result-missing
          RESULT_INVALID: resume-implement-pr-result-invalid
          UNCOMMITTED_CHANGES: resume-uncommitted-changes
      modelRole: main
      context:
        scopes: [worktree]
      tools: [read, glob, grep, write, shell]
  - meta:
      id: publish-branch
      type: publish
      outputs:
        publication:
          contract: implementation-publication@1
          canonical: true
    publish:
      handler: publish-branch
      input: results.implement.implementation
  - meta:
      id: publish-draft-pr
      type: publish
      outputs:
        publication:
          contract: implementation-publication@1
          canonical: true
    publish:
      handler: publish-draft-pr
      input: results.publish-branch.publication
```

<!-- END GENERATED: flow-config-examples -->

## Required resources

Resource existence is checked before a backend can be prepared.

<!-- BEGIN GENERATED: flow-resources -->

| Kind     | ID                                   | Source                                                 | Description                                                       |
| -------- | ------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------------- |
| `prompt` | `resume-result-missing`              | `config/prompts/resume/result-missing.md`              | Recover a missing Result MCP item.                                |
| `prompt` | `resume-result-invalid`              | `config/prompts/resume/result-invalid.md`              | Correct an invalid Result MCP item.                               |
| `prompt` | `resume-implement-pr-result-invalid` | `config/prompts/resume/implement-pr-result-invalid.md` | Correct an invalid implementation result or draft PR description. |
| `prompt` | `resume-uncommitted-changes`         | `config/prompts/resume/uncommitted-changes.md`         | Finish and commit intended changes in the existing worktree.      |
| `prompt` | `implement-issue`                    | `config/prompts/implementation/implement.md`           | Issue implementation prompt.                                      |
| `prompt` | `comment-agent`                      | `config/prompts/comment/comment-agent.md`              | Declarative comment reply prompt.                                 |
| `prompt` | `router`                             | `config/prompts/pr-review/router.md`                   | Review Router prompt.                                             |
| `prompt` | `review-correctness`                 | `config/prompts/pr-review/review-correctness.md`       | Correctness specialist prompt.                                    |
| `prompt` | `review-compatibility`               | `config/prompts/pr-review/review-compatibility.md`     | Compatibility specialist prompt.                                  |
| `prompt` | `review-tests`                       | `config/prompts/pr-review/review-tests.md`             | Tests specialist prompt.                                          |
| `prompt` | `review-security`                    | `config/prompts/pr-review/review-security.md`          | Security specialist prompt.                                       |
| `prompt` | `review-performance`                 | `config/prompts/pr-review/review-performance.md`       | Performance specialist prompt.                                    |
| `prompt` | `review-documentation`               | `config/prompts/pr-review/review-documentation.md`     | Documentation specialist prompt.                                  |
| `prompt` | `review-duplication`                 | `config/prompts/pr-review/review-duplication.md`       | Duplication specialist prompt.                                    |
| `prompt` | `judge`                              | `config/prompts/pr-review/judge.md`                    | Review Judge prompt.                                              |
| `skill`  | `pr-review-checklist`                | `config/skills/pr-review-checklist/SKILL.md`           | Repository review checklist.                                      |

<!-- END GENERATED: flow-resources -->

## Capability mapping

Flow configurations declare logical capabilities. The compiler resolves them to the selected backend's actual tools and fails before model execution when a mapping is absent.

<!-- BEGIN GENERATED: flow-tool-mappings -->

| Backend     | Model roles      | Agent tools        | Workspace MCP                                                      |
| ----------- | ---------------- | ------------------ | ------------------------------------------------------------------ |
| `codex`     | `main, subagent` | `read, glob, grep` | `mcp__workspace__Glob, mcp__workspace__Read, mcp__workspace__Grep` |
| `claude`    | `main, subagent` | `read, glob, grep` | `Glob, Read, Grep`                                                 |
| `codebuddy` | `main`           | `read, glob, grep` | `Glob, Read, Grep`                                                 |

<!-- END GENERATED: flow-tool-mappings -->

## Result and publication compatibility

Output contracts and publishers are registered together so a flow cannot select an incompatible pair.

<!-- BEGIN GENERATED: flow-output-publish -->

### Output contracts

| Output               | Flow        | Publisher          |
| -------------------- | ----------- | ------------------ |
| `comment-reply@1`    | `comment`   | `github-reply`     |
| `pr-review-report@1` | `pr-review` | `github-pr-review` |

### Publishers

| Publisher          | Flow        | Target                     |
| ------------------ | ----------- | -------------------------- |
| `github-reply`     | `comment`   | `Issue or PR conversation` |
| `github-pr-review` | `pr-review` | `Formal COMMENT review`    |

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
