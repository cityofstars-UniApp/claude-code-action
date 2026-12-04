# Capabilities and Limitations

This fork exposes several different execution paths, so capabilities depend on the workflow rather than on the model name alone. The checked-in routing and delivery details are in [Usage](usage.md#repository-workflows); repository values are in [Configuration](configuration.md#repository-variables). Managed Codex and CodeBuddy hosted acceptance is still pending.

| Path                                  | Can do                                                                                                                 | Limits and delivery                                                                                                                                               |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude direct Action, Issue, or PR    | Answer, review, edit the supplied workspace, run permitted tools, and push through the configured compatibility path.  | The Action's permission mode and repository controls still apply. Auto mode is a review, not a sandbox.                                                           |
| Managed Codex or CodeBuddy Issue task | Read the Issue context, edit the isolated workspace, run commands allowed by the managed profile, and report progress. | Only a new ordinary Issue comment starts this path. The host, not the CLI, commits and pushes changed files to the task branch. It does not create or merge a PR. |
| Reusable managed task                 | Work from a read-only snapshot and report a normalized result.                                                         | It does not create a tracking comment, push a branch, or write to the caller repository. Read the step summary and scalar workflow outputs.                       |
| Local worktree                        | Edit, test, commit, and push with the developer's own credentials.                                                     | This is the recommended path for maintaining this Action; it is not a GitHub Actions execution target.                                                            |

See [Security](../security.md#backend-paths-and-trust-boundaries) for credentials and isolation, and [Multi-backend architecture](../architecture.md) for the host, runner, and SDK boundaries.

## Claude compatibility path

The following capabilities and limitations describe the direct Action and Claude compatibility workflows. They do not describe managed Codex or CodeBuddy behavior.

### What Claude Can Do

- **Respond in a Single Comment**: Claude operates by updating a single initial comment with progress and results
- **Answer Questions**: Analyze code and provide explanations
- **Implement Code Changes**: Make simple to moderate code changes based on requests
- **Prepare Pull Requests**: Creates commits on a branch and links back to a prefilled PR creation page
- **Perform Code Reviews**: Analyze PR changes and provide detailed feedback
- **Smart Branch Handling**:
  - When triggered on an **issue**: Always creates a new branch for the work
  - When triggered on an **open PR**: Always pushes directly to the existing PR branch
  - When triggered on a **closed PR**: Creates a new branch since the original is no longer active
- **View GitHub Actions Results**: Can access workflow runs, job logs, and test results on the PR where it's tagged when `actions: read` permission is configured (see [Additional Permissions for CI/CD Integration](claude/advanced-configuration.md#additional-permissions-for-cicd-integration))

### What Claude Cannot Do

The action doesn't give Claude tools for these. In [auto mode](claude/usage.md#permission-mode), the default, a tool call outside your allow rules can still run if the safety review passes it. For a strict list, use `--permission-mode acceptEdits`.

- **Submit PR Reviews**: Claude cannot submit formal GitHub PR reviews
- **Approve PRs**: For security reasons, Claude cannot approve pull requests
- **Push to Other Branches**: By default, Claude can only push to the branch it was set up on: a new branch for an issue or closed PR, or the branch of an open PR. For a PR from a fork, which needs [`allow_fork_prs`](../security.md#pull-requests-from-forks) set to `true`, that is a `pr-N` branch in your repository, and the fork's branch is not updated. [Keep that branch out of CI that holds secrets](../security.md#running-code-from-pull-requests)
- **Post Multiple Comments**: Claude only acts by updating its initial comment
- **Execute Commands Outside Its Context**: Claude only has access to the repository and PR/issue context it's triggered in
- **Run Bash Commands Unchecked**: A Bash command runs only if an allow rule covers it or the safety review passes it
- **Perform Branch Operations**: Claude is instructed not to merge branches, rebase, or perform other git operations beyond pushing commits

### How It Works

1. **Trigger Detection**: Listens for comments containing the trigger phrase (default: `@claude`) or issue assignment to a specific user
2. **Context Gathering**: Analyzes the PR/issue, comments, code changes
3. **Smart Responses**: Either answers questions or implements changes
4. **Branch Management**: Creates new PRs for human authors, pushes directly for Claude's own PRs
5. **Communication**: Posts updates at every step to keep you informed

This action imports its Claude compatibility implementation from the local [`base-action`](../../base-action/README.md).
