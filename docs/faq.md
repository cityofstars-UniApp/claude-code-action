# Frequently Asked Questions (FAQ)

This FAQ covers the fork's repository workflows and its Claude compatibility path. Start with the [documentation index](./README.md), map repository values in [Configuration](guides/configuration.md#what-to-configure), and see [Verification status](./README.md#verification-status) for pending hosted acceptance.

## Fork Routing

### Which trigger does this repository use?

The checked-in [Issue and PR workflow](../.github/workflows/claude.yml) passes `trigger_phrase: "@agent"`. Use `@agent` in a new ordinary Issue comment to start the backend selected by `AGENT_BACKEND` (default `codex`). A direct Action call without that override still defaults to `@claude`.

### Which backend handles PR comments and automatic reviews?

Both use `AGENT_BACKEND` and default to Codex when it is unset. Selecting Claude requires its Messages gateway. The bundled PR paths are read-only and do not push commits. See [Repository workflows](guides/usage.md#repository-workflows).

### Where do managed Issue changes go?

For managed Codex, CodeBuddy, and gateway-enabled Claude, the Action creates an isolated workspace, runs the pinned CLI, and lets the host commit and push changed files to the task branch shown in the tracking comment. The CLI does not receive the GitHub token and does not create or merge a pull request. If the task makes no changes, no branch is published.

### Why does a reusable prompt task have no tracking comment or branch?

The reusable managed path uses a read-only snapshot. Its normalized result is in the step summary and scalar workflow outputs. It does not publish a branch or update an Issue comment. See [Reusable workflow inputs](workflows/agent-run.md#inputs) and [Usage](guides/usage.md#repository-workflows).

### Why is Workflow acceptance still pending?

Local tests cover the workflow selector, hardening checks, managed CLI fixtures, and a substitute upstream gateway. They do not prove GitHub-hosted CLI installation, real provider authentication, isolation, cancellation, Issue delivery, or gateway delegation. See [Verification status](./README.md#verification-status) before treating a managed run as production-ready.

### How do I configure a reusable task with the gateway?

Use a gateway-capable reusable workflow revision. Select Codex, enable the gateway input, and provide both upstream keys through the caller's `secrets:` mapping. Leave the model unset or use the profile's main model. See [Managed Codex Responses gateway](base-action/backend/codex.md#managed-codex-responses-gateway) for the current upstreams and allow-list hosts.

## Triggering and Authentication

### Why doesn't an automated `@agent` comment trigger the workflow?

A comment posted with the built-in job token does not start another `issue_comment` workflow. Comment as a maintainer to start an Issue run, or call the reusable workflow directly for a prompt task.

### Why does Claude say I don't have permission to trigger it?

Only users with **write permissions** to the repository can trigger Claude. This is a security feature to prevent unauthorized use. Make sure the user commenting has at least write access to the repository.

### Why am I getting OIDC authentication errors?

For Claude API federation, check the federation rule, organization and service-account settings, and grant the job `id-token: write`. GitHub repository access uses the job token independently. See [federation setup](setup.md#workload-identity-federation).

### Why am I getting '403 Resource not accessible by integration' errors?

Check the failing operation against the job's `permissions:` block. Read-only jobs cannot post comments or push branches. `bot_id` and `bot_name` set Git author metadata, not the GitHub identity or permissions of the job token.

## Claude's Capabilities and Limitations

This section describes [direct Claude compatibility calls](guides/README.md#claude-compatibility-reference), not the bundled managed PR workflows.

### Why won't Claude update workflow files when I ask it to?

The job token does not grant workflow-file modification access on this path. Make changes to `.github/workflows/` locally and open a PR.

### Why won't Claude rebase my branch?

Claude only creates and pushes commits. It does not merge branches, rebase, force push, or perform other destructive git operations. Specifically, Claude is configured to:

- Never push to branches other than where it was invoked (either its own branch or the PR branch)
- Never force push or perform destructive operations

This restriction is enforced in Claude's system prompt, so it applies even if you grant the underlying git tools (for example `--allowedTools "Bash(git rebase:*)"`). In that case Claude will still decline rebase requests and explain the limitation rather than running the command.

If you need to rebase, do it yourself locally — or with the Claude Code CLI outside of this action — and push the result.

### Why won't Claude create a pull request?

Claude doesn't create PRs by default. Instead, it pushes commits to a branch and provides a link to a pre-filled PR submission page. This approach ensures your repository's branch protection rules are still adhered to and gives you final control over PR creation.

### Can Claude see my GitHub Actions CI results?

Yes! Claude can access GitHub Actions workflow runs, job logs, and test results on the PR where it's tagged. To enable this:

1. Add `actions: read` permission to your workflow:

   ```yaml
   permissions:
     contents: write
     pull-requests: write
     issues: write
     actions: read
   ```

Claude will then be able to analyze CI failures and help debug workflow issues. For running tests locally before commits, you can still instruct Claude to do so in your request, except on pull requests whose author does not have write access. For pull requests from forks, which need `allow_fork_prs: "true"`, see [Security](./security.md#running-code-from-pull-requests) for another way to get test results.

### Why does Claude only update one comment instead of creating new ones?

Claude is configured to update a single comment to avoid cluttering PR/issue discussions. All of Claude's responses, including progress updates and final results, will appear in the same comment with checkboxes showing task progress.

## Branch and Commit Behavior

The closed-PR and shallow-history examples below describe the direct Claude compatibility path.

### Why did Claude create a new branch when commenting on a closed PR?

Claude's branch behavior depends on the context:

- **Open PRs**: Pushes directly to the existing PR branch
- **Closed/Merged PRs**: Creates a new branch (cannot push to closed PR branches)
- **Issues**: Always creates a new branch with a timestamp

### Why are my commits shallow/missing history?

For performance, Claude uses shallow clones:

- PRs: `--depth=20` (last 20 commits)
- New branches: `--depth=1` (single commit)

If you need full history, you can configure this in your workflow before calling Claude in the `actions/checkout` step.

```
- uses: actions/checkout@v6
  with:
    fetch-depth: 0 # will fetch full repo history
```

## Configuration and Tools

### How does automatic mode detection work?

The action intelligently detects whether to run in interactive mode or automation mode:

- **With `prompt` input**: Runs in automation mode - executes immediately without waiting for @claude mentions
- **Without `prompt` input**: Runs in interactive mode - waits for @claude mentions in comments

This automatic detection eliminates the need to manually configure modes.

Example:

```yaml
# Automation mode - runs automatically
prompt: "Review this PR for security vulnerabilities"
# Interactive mode - waits for @claude mention
# (no prompt provided)
```

### What happened to `direct_prompt` and `custom_instructions`?

**These inputs are deprecated in v1.0:**

- **`direct_prompt`** → Use `prompt` instead
- **`custom_instructions`** → Use `claude_args` with `--append-system-prompt` (appends to the default system prompt, matching v0 behavior; `--system-prompt` replaces it entirely)

Migration examples:

```yaml
# Old (v0.x)
direct_prompt: "Review this PR"
custom_instructions: "Focus on security"

# New (v1.0)
prompt: "Review this PR"
claude_args: |
  --append-system-prompt "Focus on security"
```

### Why doesn't Claude execute my bash commands?

On the compatibility path, [auto mode](guides/README.md#permission-mode) reviews Bash commands not covered by an allow rule and can block them. With `--permission-mode acceptEdits` or `default`, most Bash commands are denied unless allowed. To allow individual Bash commands using `claude_args`:

```yaml
claude_args: |
  --allowedTools "Bash(npm:*),Bash(git:*)"  # Allows npm and git commands without asking
```

### Can Claude work across multiple repositories?

The job token is scoped to the current repository. It cannot authenticate writes to another repository.

### Who authored the Issue reply or PR inline comment?

New comments posted by the root Action appear as `github-actions[bot]`. Existing comments keep their authors. Sticky PR tracking comments are reused only when the bot author and current workflow marker both match.

## MCP Servers and Extended Functionality

### What MCP servers are available by default?

Claude Code Action automatically configures two MCP servers:

1. **GitHub MCP server**: For GitHub API operations
2. **File operations server**: For advanced file manipulation

However, tools from these servers still need to be explicitly allowed via `claude_args` with `--allowedTools`.

## Troubleshooting

### How can I debug what Claude is doing?

Check the GitHub Action log for Claude's run for the full execution trace.

### What text matches the trigger phrase?

The trigger must start after whitespace or at the beginning of the text. It can end at whitespace, the end of the text, or one of `.,!?;:`. For the direct Action, `@claude!` matches and `@claude-bot` does not. The same rule applies to `@agent` in the checked-in Issue and PR comment workflow.

### How can I use custom executables in specialized environments?

For specialized environments like Nix, NixOS, or custom container setups where you need to provide your own executables:

**Using a custom Claude Code executable:**

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    path_to_claude_code_executable: "/path/to/custom/claude"
    # ... other inputs
```

**Using a custom Bun executable:**

```yaml
- uses: anthropics/claude-code-action@v1
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    path_to_bun_executable: "/path/to/custom/bun"
    # ... other inputs
```

**Common use cases:**

- Nix/NixOS environments where packages are managed differently
- Docker containers with pre-installed executables
- Custom build environments with specific version requirements
- Debugging specific issues with particular versions

**Important notes:**

- Using an older Claude Code version may cause problems if the action uses newer features
- Using an incompatible Bun version may cause runtime errors
- The action will skip automatic installation when custom paths are provided
- Ensure the custom executables are available in your GitHub Actions environment

## Best Practices

1. **Always specify permissions explicitly** in your workflow file
2. **Use GitHub Secrets** for API keys - never hardcode them
3. **Be specific with tool permissions** - only enable what's necessary via `claude_args`
4. **Test in a separate branch** before using on important PRs
5. **Monitor Claude's token usage** to avoid hitting API limits
6. **Review Claude's changes** carefully before merging

## Getting Help

If you encounter issues not covered here:

1. Check the [GitHub Issues](https://github.com/anthropics/claude-code-action/issues)
2. Review the [example workflows](https://github.com/anthropics/claude-code-action#examples)
