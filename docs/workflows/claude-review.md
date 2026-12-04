# Automatic PR review

[Workflow YAML](../../.github/workflows/claude-review.yml)

## Trigger and runner

`pull_request.opened` starts the workflow. The review job runs for PRs whose head belongs to this repository. It uses `ubuntu-24.04-firewall` with `contents: read`, `pull-requests: write`, and `id-token: write`. [Egress policy](../../.github/egress-firewall.yaml)

## Configuration and execution

See the [root Action reference](../actions/root-action.md) for the direct Action interface.

1. Check out the repository at depth 1.
2. Call the fork's root Action at `@codex` with the `/review-pr` prompt, repository name, and PR number. This uses the Action's direct-call Claude default.
3. Pass `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, and optional `ANTHROPIC_SERVICE_ACCOUNT_ID` to the Action's federation inputs. The workflow supplies `claude-opus-4-7`, `--permission-mode auto`, and the inline-comment tool in `claude_args`. [Federation setup](../setup.md#workload-identity-federation)

## Results

The review command asks Claude to publish inline findings and a PR summary. The job token authenticates GitHub writes, so new comments appear as `github-actions[bot]`. The workflow declares no caller outputs. [Review command](../../.claude/commands/review-pr.md)
