# Automatic PR review

[Workflow YAML](../../.github/workflows/claude-review.yml)

## Trigger and runner

`pull_request.opened` starts the workflow. The review job runs for PRs whose head belongs to this repository. It uses `ubuntu-24.04-firewall` with `contents: read` and `pull-requests: write`. [Egress policy](../../.github/egress-firewall.yaml)

## Configuration and execution

1. Select the backend with the repository variable `AGENT_BACKEND`. An empty value selects `codex`. The selector accepts `claude`, `codex`, and `codebuddy`.
2. Check out the default branch at depth 1 with credential persistence disabled.
3. Call the fork's root Action at `@codex` with the selected literal backend, `managed_pr: review`, and `managed_cli: "true"`. The Action builds the review prompt from the event and PR data. Leave `prompt` empty. [Backend configuration](claude.md#settings-and-action-calls)

## Results

The CLI starts in an isolated empty workspace. The Action host validates the report and publishes the summary and eligible inline findings with the job token. Comments appear as `github-actions[bot]`. Hosted acceptance is pending. [Managed PR modes](../actions/root-action.md#managed-pr-modes)
