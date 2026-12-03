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

Direct Action calls default to the legacy Claude contract. The fork's workflows explicitly opt in to a separate managed CLI path for Codex and CodeBuddy. The standalone SDK path and its qualification gates are documented in the [base action README](./base-action/README.md).

### Reusable agent workflow (candidate caller)

This fork ships a `workflow_call`-only reusable workflow, [`.github/workflows/agent-run.yml`](./.github/workflows/agent-run.yml), and a copyable caller, [`examples/agent-run.yml`](./examples/agent-run.yml). The repository's [`claude.yml`](./.github/workflows/claude.yml) responds to `@agent` and calls the fork's Action at `codex`, as does [`claude-review.yml`](./.github/workflows/claude-review.yml) for automatic PR reviews.

- An ordinary Issue comment containing `@agent` selects the repository's `AGENT_BACKEND` or defaults to `codex`. The reusable workflow gives the explicit `agent_backend` choice precedence. Both accept `claude`, `codex` and `codebuddy`. PR comments and automatic PR reviews use Claude.
- The managed path stages fixed CLI versions on Linux x64 and uses Bubblewrap for workspace, filesystem, environment and process isolation. It uses `CODEX_API_KEY` or the international `CODEBUDDY_API_KEY`. The caller can set `CODEX_MODEL` or `CODEBUDDY_MODEL` to override the corresponding model. Managed runs use the built-in policy and reject custom executables, versions, config and extra arguments.
- For managed Issue comments, the host publishes successful changes to the task branch and updates the tracking comment. The GitHub step summary includes the normalized result. Explicit reusable tasks use a read-only snapshot. The example requests `contents: read` and `pull-requests: read`.
- The reusable caller pins a reviewed workflow commit. That workflow independently pins the Action commit. The caller's `.github/egress-firewall.yaml` must permit the selected backend and installation hosts. See the example and this repo's allow list for the required configuration.
- Hosted runner qualification is pending. During GitHub validation, select each managed backend explicitly. Keep the repository variable `AGENT_BACKEND` set to `claude` until the Codex runner is verified.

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
