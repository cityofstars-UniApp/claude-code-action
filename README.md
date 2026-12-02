![Claude Code Action responding to a comment](https://github.com/user-attachments/assets/1d60c2e9-82ed-4ee5-b749-f9e021c85f4d)

# Claude Code Action

A general-purpose [Claude Code](https://claude.ai/code) action for GitHub PRs and issues that can answer questions and implement code changes. This action intelligently detects when to activate based on your workflow context—whether responding to @claude mentions, issue assignments, or executing automation tasks with explicit prompts. It supports multiple authentication methods including Anthropic direct API (API key or workload identity federation), Amazon Bedrock, Google Vertex AI, and Microsoft Foundry.

## Features

- 🎯 **Intelligent Mode Detection**: Automatically selects the appropriate execution mode based on your workflow context—no configuration needed
- 🤖 **Interactive Code Assistant**: Claude can answer questions about code, architecture, and programming
- 🔍 **Code Review**: Analyzes PR changes and suggests improvements
- ✨ **Code Implementation**: Can implement simple fixes, refactoring, and even new features
- 💬 **PR/Issue Integration**: Works seamlessly with GitHub comments and PR reviews
- 🛠️ **Flexible Tool Access**: Access to GitHub APIs and file operations (additional tools can be enabled via configuration)
- 📋 **Progress Tracking**: Visual progress indicators with checkboxes that dynamically update as Claude completes tasks
- 📊 **Structured Outputs**: Get validated JSON results that automatically become GitHub Action outputs for complex automations
- 🏃 **Runs on Your Infrastructure**: The action executes entirely on your own GitHub runner (Anthropic API calls go to your chosen provider)
- ⚙️ **Simplified Configuration**: Unified `prompt` and `claude_args` inputs provide clean, powerful configuration aligned with Claude Code SDK

## Multi-backend status (candidate, not production support)

The [base action](./base-action) accepts candidate backend-neutral inputs (`agent_backend`, `agent_config`, `agent_args`, ...) for Claude, Codex and CodeBuddy. This is **candidate and closed in production**: every backend/platform/profile combination is unverified, the standalone production entry point refuses the agent contract unless it is given a trusted host, and no real GitHub event, credential, MCP server or model request has been verified for it. The defaults keep the existing Claude behavior unchanged.

The three pinned SDKs are ordinary production dependencies of both package roots — this action and the standalone base action — each with its own lockfile and `node_modules`. They are loaded dynamically at execution time from the package root that owns them. Dynamic loading only avoids loading an adapter that was not selected; it does not choose, download, upgrade or reinstall dependencies, and the dependency install prepares all three SDK packages regardless of the backend a run selects. The CodeBuddy SDK package includes its CLI. The Claude optional per-platform package that carries a bundled CLI is omitted, and the Codex platform CLI packages are optional and not installed. Neither package root resolves an SDK from a parent directory, from `PATH` or from an implicit location; a linked layout is accepted only while its real path stays inside that package's `node_modules`, and the manifest and declared entry must resolve inside the canonical SDK package. `bun run base-action/scripts/prepare-sdk.ts <backend>` is an operator-only preparation command; the `<backend>` argument is kept for compatibility and does not limit the install, which prepares all three pinned SDKs from the one manifest and lockfile.

The three backends are not production-supported. The default outer action continues to run the legacy Claude contract, and an explicit agent-contract request is refused before a backend is prepared. See the [base action README](./base-action/README.md) for the SDK/CLI pins, known platform/process limits and the exact offline verification commands.

### Reusable agent workflow (candidate caller)

This fork also ships a `workflow_call`-only reusable workflow, [`.github/workflows/agent-run.yml`](./.github/workflows/agent-run.yml), and a copyable caller, [`examples/agent-run.yml`](./examples/agent-run.yml). It is an additional entry point: the repository's own [`claude.yml`](./.github/workflows/claude.yml) and [`claude-review.yml`](./.github/workflows/claude-review.yml) still call the upstream `anthropics/claude-code-action` and are not switched by it.

- **Two independent pins.** The caller pins the reusable workflow at `99ac2dcf6f796b11bc385bf03e9237b5c449953c`; inside that workflow, each backend step pins the fork's action at `363ae8d68a3d4de212919f730da974e4510fc84f`. These are separate revisions, and a workflow cannot name the commit that adds it, so do not replace both with one SHA or a branch. Both are local commits that have not been pushed: GitHub cannot resolve them yet, their reachability is untested, and they are not released. Copy the revisions from the example, and replace them only with reviewed commits that contain the files they call.
- **Repository default.** The `agent_backend` choice defaults to `repository-default`, which uses the repository variable `AGENT_BACKEND`. An explicit choice wins; an empty variable means `claude`. Only the selected backend's model, path and version inputs are read, so a value configured for another backend cannot affect the run.
- **Per-backend configuration.** `CLAUDE_MODEL`, `CODEX_MODEL` and `CODEBUDDY_MODEL`; `*_CLI_PATH` values, which must be absolute paths on the runner and must not contain NUL, CR or LF; and `*_CLI_VERSION` values are isolated by backend. The selector accepts only a Claude model that Claude Code runs in auto mode (`claude-opus-4-6` or newer, or the `opus`/`sonnet`/`default` aliases); an older model such as `claude-sonnet-4-5`, the bare `haiku` alias, or a non-Claude ID fails the run. `CLAUDE_CLI_VERSION` is not supported: the Claude backend pins an executable path instead of a version, so a non-empty value fails the run; set `CLAUDE_CLI_PATH` instead. `agent_config` is required by the Codex and CodeBuddy candidate contracts.
- **Explicit secrets.** The caller maps `anthropic_api_key`, `claude_code_oauth_token` and `github_token` by name; no secret is passed wholesale. There is no approved Codex or CodeBuddy credential interface yet.
- **Read-only, firewall runner.** The example requests `contents: read` and `pull-requests: read` and does not push. The called job stays on `ubuntu-24.04-firewall` and rechecks the actor and fork status. The allow list that applies is the calling repository's `.github/egress-firewall.yaml`, not this repository's, and it must cover what the action needs (for example `api.github.com`, `api.anthropic.com`, `registry.npmjs.org` and `downloads.claude.ai`). A private copy of this fork must be reachable from the caller's repository through GitHub Actions access.
- **Still refused.** Selecting `codex` or `codebuddy` reaches the candidate contract and fails before a backend model request because no platform/profile is verified and no trusted host is supplied. Do not describe this workflow as production-ready support.

### Offline outer harness

A copyable offline check of the outer entry point:

```bash
bun test test/agent-entrypoint.test.ts test/agent-report-integration.test.ts
```

`agent-entrypoint` starts every scenario in its own subprocess with a throwaway checkout, an explicit environment, a private `HOME`/git config and a loopback-only GitHub REST stand-in; it injects a branded trusted host and a fake backend but uses the real `createAgentRunner()`, so the run directory, events, result manifest and cleanup are production code. It verifies that tag-mode requests and untrusted checkouts are refused before prepare, and that unmapped MCP configuration is refused before runner/backend execution. `agent-report-integration` uses fake backends with the real runner/report/inline-buffer wiring and mocks only the GitHub and comment components.

Neither harness contacts a real model, CLI, GitHub, OIDC, MCP server or remote runner; "loopback only" refers to the local REST stand-in. Tracking-comment behavior is currently covered only at the component-mock level: agent-mode prepare returns no comment id, so no tracking comment is updated from an agent outcome today.

`test/reusable-workflow.test.ts` checks the reusable workflow, its inline backend selector (including the auto-mode model limit, the Claude CLI version refusal and the CLI-path newline refusal) and the caller example in temporary directories, and does not run a job on GitHub. `test/workflow-hardening.test.ts` runs the hardening script against temporary repositories, including its offline Bun YAML fallback, recursive local composite actions and a reusable workflow read from a local Git blob at an exact 40-character commit; a missing object fails closed, lazy fetching is disabled with `GIT_NO_LAZY_FETCH=1` and `GIT_TERMINAL_PROMPT=0`, and a local action used by a pinned workflow is read at that same revision. The working tree is never a stand-in for a pinned revision, so this check cannot be used to claim an arbitrary remote `main` passes. Neither test contacts a workflow runner, a model or the network.

## 📦 Upgrading from v0.x?

**See our [Migration Guide](./docs/migration-guide.md)** for step-by-step instructions on updating your workflows to v1.0. The new version simplifies configuration while maintaining compatibility with most existing setups.

## Quickstart

The easiest way to set up this action is through [Claude Code](https://claude.ai/code) in the terminal. Just open `claude` and run `/install-github-app`.

This command will guide you through setting up the GitHub app and required secrets.

**Note**:

- You must be a repository admin to install the GitHub app and add secrets
- This quickstart method is only available for direct Anthropic API users. For AWS Bedrock, Google Vertex AI, or Microsoft Foundry setup, see [docs/cloud-providers.md](./docs/cloud-providers.md).

## 📚 Solutions & Use Cases

Looking for specific automation patterns? Check our **[Solutions Guide](./docs/solutions.md)** for complete working examples including:

- **🔍 Automatic PR Code Review** - Full review automation
- **📂 Path-Specific Reviews** - Trigger on critical file changes
- **👥 External Contributor Reviews** - Special handling for new contributors
- **📝 Custom Review Checklists** - Enforce team standards
- **🔄 Scheduled Maintenance** - Automated repository health checks
- **🏷️ Issue Triage & Labeling** - Automatic categorization
- **📖 Documentation Sync** - Keep docs updated with code changes
- **🔒 Security-Focused Reviews** - OWASP-aligned security analysis
- **📊 DIY Progress Tracking** - Create tracking comments in automation mode

Each solution includes complete working examples, configuration details, and expected outcomes.

## Documentation

- **[Solutions Guide](./docs/solutions.md)** - **🎯 Ready-to-use automation patterns**
- **[Migration Guide](./docs/migration-guide.md)** - **⭐ Upgrading from v0.x to v1.0**
- [Setup Guide](./docs/setup.md) - Manual setup, custom GitHub apps, and security best practices
- [Usage Guide](./docs/usage.md) - Basic usage, workflow configuration, and input parameters
- [Custom Automations](./docs/custom-automations.md) - Examples of automated workflows and custom prompts
- [Configuration](./docs/configuration.md) - MCP servers, permissions, environment variables, and advanced settings
- [Experimental Features](./docs/experimental.md) - Execution modes and network restrictions
- [Cloud Providers](./docs/cloud-providers.md) - AWS Bedrock, Google Vertex AI, and Microsoft Foundry setup
- [Capabilities & Limitations](./docs/capabilities-and-limitations.md) - What Claude can and cannot do
- [Security](./docs/security.md) - Access control, permissions, and commit signing
- [FAQ](./docs/faq.md) - Common questions and troubleshooting

## 📚 FAQ

Having issues or questions? Check out our [Frequently Asked Questions](./docs/faq.md) for solutions to common problems and detailed explanations of Claude's capabilities and limitations.

## License

This project is licensed under the MIT License—see the LICENSE file for details.
