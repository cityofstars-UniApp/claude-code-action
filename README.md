# Claude Code Action fork

Run managed Claude, Codex, or CodeBuddy on GitHub-hosted runners. The repository defaults to Codex for ordinary Issue comments, PR mentions, automatic PR review, and reusable prompt tasks; there is no direct-provider Action path.

Agent execution is restricted to `Cityofstarso-O` (GitHub actor ID `147187107`). A workflow rerun must also be initiated by the same actor. Other users, collaborators, bots, and GitHub Apps are skipped before Runner allocation and model execution. For an owner-triggered mention on a fork PR, a read-only `fork-check` preflight may start to inspect the PR, but the sensitive Agent runner and model execution are skipped. Pull requests remain enabled with a collaborator-only creation policy.

- **Fix a focused Issue.** Describe the expected change and tests, then comment with `@agent`. A successful managed run with changes publishes a task branch for you to review and open as a PR. Claude uses the same managed role-model path and an automatic Messages gateway when the selected providers require it. [Usage](docs/guides/usage.md#repository-workflows)
- **Review a PR.** Mention `@agent` on a same-repository PR or use automatic review. Analysis is read-only and uses the prompt diff by default; set `AGENT_PR_REVIEW_CONTEXT=repository` to opt in to read-only head/base snapshots and fixed context tools. The Action host validates and posts the reply or review. No branch is pushed. [PR modes](docs/actions/root-action.md#managed-pr-modes)
- **Run a reusable task.** Call the pinned workflow with a prompt and an optional backend choice. Managed runs use a read-only snapshot and report results through the job summary and workflow outputs. [Caller example](examples/agent-run.yml) · [Workflow inputs](docs/workflows/agent-run.md#inputs)
- **Develop locally.** Use one Git worktree and branch per change, then push the branch when it is ready for a PR. [Contributing](CONTRIBUTING.md)

Configure provider/model role variables and the matching model secrets for the workflow you use. GitHub operations use the job's built-in token. Hosted acceptance has passed for CodeBuddy and Codex ordinary Issue runs, Codex native subagent delegation, Claude connectivity, and Codex PR diff-mode review/mention publication. Codex repository-context automatic review has passed hosted cross-file and small-PR checks. Claude and CodeBuddy repository-context acceptance are blocked on tool-capable model configurations; Claude PR paths, reusable tasks, and changed-file task-branch delivery also remain pending. [Configuration checklist](docs/guides/configuration.md#what-to-configure) · [Verification status](docs/README.md#verification-status)

## Documentation

Start at the [documentation index](docs/README.md) for workflow routing, configuration, security, and managed backend details. See the [multi-backend architecture](docs/architecture.md) for execution paths or the [shared execution library](base-action/README.md). The same repository's `main` branch is the upstream-aligned reference.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.
