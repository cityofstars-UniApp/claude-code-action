# Claude Code Action fork

Run Claude, Codex, or CodeBuddy on GitHub-hosted runners. This fork's workflows default to Codex for ordinary Issue comments, PR mentions, automatic PR review, and reusable prompt tasks. Legacy Issue event handling and direct Action calls retain their Claude compatibility defaults.

- **Fix a focused Issue.** Describe the expected change and tests, then comment with `@agent`. A successful managed run with changes publishes a task branch for you to review and open as a PR. Claude uses the same managed role-model path and an automatic Messages gateway when the selected providers require it. [Usage](docs/guides/usage.md#repository-workflows)
- **Review a PR.** Mention `@agent` on a same-repository PR or use automatic review. The analysis is read-only; the Action host validates and posts the reply or review. No branch is pushed. [PR modes](docs/actions/root-action.md#managed-pr-modes)
- **Run a reusable task.** Call the pinned workflow with a prompt and an optional backend choice. Managed runs use a read-only snapshot and report results through the job summary and workflow outputs. [Caller example](examples/agent-run.yml) · [Workflow inputs](docs/workflows/agent-run.md#inputs)
- **Develop locally.** Use one Git worktree and branch per change, then push the branch when it is ready for a PR. [Contributing](CONTRIBUTING.md)

Configure provider/model role variables and the matching model secrets for the workflow you use. GitHub operations use the job's built-in token. Hosted acceptance has passed for CodeBuddy and Codex ordinary Issue runs, Codex native subagent delegation, Claude connectivity, and Codex PR review/mention publication. Claude PR paths, reusable tasks, and changed-file task-branch delivery remain pending. [Configuration checklist](docs/guides/configuration.md#what-to-configure) · [Verification status](docs/README.md#verification-status)

## Documentation

Start at the [documentation index](docs/README.md) for workflow routing, variable and CLI argument mappings, security, and Claude compatibility. See the [multi-backend architecture](docs/architecture.md) for the execution paths or the [standalone Base Action README](base-action/README.md) for that package's contract. The same repository's `main` branch is the upstream-aligned reference.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.
