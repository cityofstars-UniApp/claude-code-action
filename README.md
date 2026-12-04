# Claude Code Action fork

Run Claude, Codex, or CodeBuddy on GitHub-hosted runners. This fork uses Codex by default for ordinary Issue comments and reusable tasks. Pull request review and direct Action calls keep the Claude compatibility defaults.

- **Fix a focused Issue.** Describe the expected change and tests, then comment with `@agent`. For managed Codex and CodeBuddy runs, open a PR from the task branch linked in the tracking comment when the run publishes changes. [Usage](docs/usage.md#repository-workflows)
- **Run a reusable task.** Call the pinned workflow from another repository with a prompt and an optional backend choice. Managed Codex and CodeBuddy use a read-only snapshot and report their results in the run summary. [Caller example](examples/agent-run.yml) · [Configuration](docs/configuration.md#reusable-workflow-inputs)
- **Develop locally.** Use one Git worktree and branch per change. Push that branch when it is ready for a PR. [Local development](docs/usage.md#local-development)

Set GitHub variables and secrets for the workflow you use. Hosted runner acceptance for managed Codex and CodeBuddy is pending. [Setup](docs/setup.md) · [Verification status](docs/README.md#verification-status)

## Documentation

Start at the [documentation index](docs/README.md) for workflow routing, variable and CLI argument mappings, security, and the Claude compatibility guides.

See the [multi-backend architecture](docs/MULTI_CLI_ARCHITECTURE.md) for the root Action, SDK layouts, managed CLI lifecycle, and gateway. See the [standalone base-action README](base-action/README.md) for that Action's contract.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.
