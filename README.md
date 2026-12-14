# Claude Code Action fork

Run managed Claude, Codex, or CodeBuddy on GitHub-hosted runners. The repository defaults to Codex for ordinary Issue comments, PR mentions, automatic PR review, and event-routed reusable tasks; there is no direct-provider Action path.

Agent execution is restricted to `Cityofstarso-O` (GitHub actor ID `147187107`). A workflow rerun must also be initiated by the same actor. Other users, collaborators, bots, and GitHub Apps are skipped before Runner allocation and model execution. For an owner-triggered mention on a fork PR, a read-only `fork-check` preflight may start to inspect the PR, but the sensitive Agent runner and model execution are skipped. Pull requests remain enabled with a collaborator-only creation policy.

- **Ask on a focused Issue.** Describe the expected behavior, question, or suggested change and comment with `@agent`. The read-only `comment` flow inspects a head snapshot and posts one validated reply. It does not create or push a task branch; a writable Issue path would require a separately designed flow. [Usage](docs/guides/usage.md#repository-workflows)
- **Review a PR.** Mention `@agent` on a same-repository PR or use automatic review. The declarative `comment` flow answers from a read-only head snapshot, while `pr-review` uses head and diff with validated inline findings. The host owns result validation and publication. No branch is pushed. [Declarative flows](config/README.md)
- **Run a reusable task.** The reusable v2 workflow accepts a supported Issue/PR event and chooses an optional backend; flow, target, and prompt are derived by the Host. The checked-in callers pin the final reusable workflow object while its internal Action steps remain on the reviewed runtime commit. [Caller example](examples/agent-run.yml) · [Workflow inputs](docs/workflows/agent-run.md#workflow-call-contract)
- **Develop locally.** Use one Git worktree and branch per change, then push the branch when it is ready for a PR. [Contributing](CONTRIBUTING.md)

Configure provider/model role variables and matching secrets. Deterministic local and Linux checks cover the v2 `comment` and `pr-review` graphs, Result MCP, publication reconciliation, diagnostics, and filesystem isolation. Final Issue #101 hosted Codex and CodeBuddy review evidence, diagnostics, and real CodeBuddy WSL model acceptance are recorded in [Hosted acceptance: Issue #101 declarative workflows](docs/guides/hosted-acceptance-issue-101.md). [Configuration checklist](docs/guides/configuration.md#what-to-configure) · [Verification status](docs/README.md#verification-status)

## Documentation

Start at the [documentation index](docs/README.md) for workflow routing, configuration, security, and managed backend details. See the [multi-backend architecture](docs/architecture.md) for execution paths or the [shared execution library](base-action/README.md). The same repository's `main` branch is the upstream-aligned reference.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.
