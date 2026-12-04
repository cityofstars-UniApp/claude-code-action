# Issue and PR mentions

[Workflow YAML](../../.github/workflows/claude.yml)

## Triggers and gates

| GitHub event                                 | Workflow filter                       | Backend                          |
| -------------------------------------------- | ------------------------------------- | -------------------------------- |
| `issue_comment.created` on an ordinary Issue | Comment body contains `@agent`        | `AGENT_BACKEND`, default `codex` |
| `issue_comment.created` on a PR              | Comment body contains `@agent`        | `AGENT_BACKEND`, default `codex` |
| `pull_request_review_comment.created`        | Comment body contains `@agent`        | `AGENT_BACKEND`, default `codex` |
| `pull_request_review.submitted`              | Review body contains `@agent`         | `AGENT_BACKEND`, default `codex` |
| `issues.opened` or `issues.assigned`         | Issue title or body contains `@agent` | Claude                           |

The workflow checks for a substring before the Action validates the trigger and actor. The Action checks the title and body on Issue creation. Assignment requires an `assignee_trigger`, which this workflow leaves unset.

## Jobs and permissions

1. `fork-check` runs on `ubuntu-latest` with `pull-requests: read`. For PR events it compares the head and base repository IDs using the job token and passes `run-claude=true` only for a same-repository PR. Ordinary Issue events pass this job without a PR lookup.
2. The `claude` job runs on `ubuntu-24.04-firewall` after that gate. It has `contents`, `pull-requests`, `issues`, and `id-token` write access and `actions: read`. It checks out the repository and runs the selector for ordinary Issue comments. An invalid `AGENT_BACKEND` fails the job. Each step calls the fork's root Action at `@codex` with a literal backend and `trigger_phrase: "@agent"`. [Egress policy](../../.github/egress-firewall.yaml)

## Settings and Action calls

The `pr-mention` job uses the same fork gate and firewall runner with `contents: read` and `pull-requests: write`. It checks out the default branch at depth 1 with credential persistence disabled and passes `managed_pr: mention`, `managed_cli: "true"`, and `trigger_phrase: "@agent"` to the selected backend. Both selectors accept `claude`, `codex`, and `codebuddy`.

All backend steps use the job's built-in token without an explicit token input. New tracking comments are posted as `github-actions[bot]`.

See the [root Action reference](../actions/root-action.md#inputs-and-runtime-mapping) for input defaults and environment mappings.

| Backend   | GitHub settings                                                                                                                                   | Action call                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Claude    | `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, and optional `ANTHROPIC_SERVICE_ACCOUNT_ID`                                          | Passes federation inputs and `claude_args` with the model, permission mode, and tool restrictions                             |
| Codex     | Optional `CODEX_MODEL`, `CODEX_API_KEY` for standard mode, or `CODEX_GATEWAY_ENABLED=true` with `CODEX_MAIN_API_KEY` and `CODEX_SUBAGENT_API_KEY` | Passes `model`, `managed_cli: "true"` and the selected credential inputs. The root Action forwards the key used by that mode. |
| CodeBuddy | Optional `CODEBUDDY_MODEL` and `CODEBUDDY_API_KEY`                                                                                                | Passes `model`, `managed_cli: "true"` and `codebuddy_api_key`                                                                 |

## Results

Managed PR mentions use the backend settings above for Codex and CodeBuddy. For Claude, they require `CLAUDE_GATEWAY_ENABLED=true`, `CLAUDE_GATEWAY_MAIN_MODEL`, and both gateway secrets, `CLAUDE_MAIN_API_KEY` and `CLAUDE_SUBAGENT_API_KEY`. The Claude PR step passes `--permission-mode auto` and authenticates through the gateway. Ordinary Issue comments that select Claude can enable the same settings to use the managed task branch path. Gateway-off Claude Issue comments and Issue opened or assigned events use the federation settings above.

For Issues, the Action reports progress in a tracking comment. On managed success with changes, the Action commits and pushes a task branch and reports it in the comment and run summary. The maintainer opens the PR from that branch. For PR mentions, the host publishes the response from the isolated review run. Hosted acceptance is pending. [Managed PR modes](../actions/root-action.md#managed-pr-modes)
