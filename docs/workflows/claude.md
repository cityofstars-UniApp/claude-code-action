# Issue and PR mentions

[Workflow YAML](../../.github/workflows/claude.yml)

## Triggers and gates

<!-- BEGIN GENERATED: workflow-triggers -->

| Event                         | Activity types       | Filters              |
| ----------------------------- | -------------------- | -------------------- |
| `issue_comment`               | `created`            | All/default activity |
| `pull_request_review_comment` | `created`            | All/default activity |
| `issues`                      | `opened`, `assigned` | All/default activity |
| `pull_request_review`         | `submitted`          | All/default activity |

<!-- END GENERATED: workflow-triggers -->

The workflow-level condition requires `@agent` in the comment or review body, or in an Issue title or body. Comment and PR-review events use `AGENT_BACKEND`, with an empty value selecting `codex`. `issues.opened` and `issues.assigned` retain the legacy Claude path. Assignment requires an `assignee_trigger`, which this workflow leaves unset.

## Jobs and permissions

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** Not declared

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job          | Runner                  | Needs        | Declared permissions                                                                                             | Condition / reusable call                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | ----------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-check` | `ubuntu-latest`         | —            | `pull-requests`: `read`                                                                                          | if: `(github.event_name == 'issue_comment' && contains(github.event.comment.body, '@agent')) \|\| (github.event_name == 'pull_request_review_comment' && contains(github.event.comment.body, '@agent')) \|\| (github.event_name == 'pull_request_review' && contains(github.event.review.body, '@agent')) \|\| (github.event_name == 'issues' && (contains(github.event.issue.body, '@agent') \|\| contains(github.event.issue.title, '@agent')))` |
| `claude`     | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `write`<br>`pull-requests`: `write`<br>`issues`: `write`<br>`id-token`: `write`<br>`actions`: `read` | if: `needs.fork-check.outputs.run-claude == 'true' && github.event.pull_request == null && github.event.issue.pull_request == null`                                                                                                                                                                                                                                                                                                                |
| `pr-mention` | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `read`<br>`pull-requests`: `write`                                                                   | if: `needs.fork-check.outputs.run-claude == 'true' && (github.event.pull_request != null \|\| github.event.issue.pull_request != null)`                                                                                                                                                                                                                                                                                                            |

**Action calls**

| Job / step                                             | Action reference                              | Declared condition                                                                                                               |
| ------------------------------------------------------ | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `claude` / Checkout repository                         | `actions/checkout@v6`                         | —                                                                                                                                |
| `claude` / `claude`<br>Run Claude Code                 | `cityofstars-UniApp/claude-code-action@codex` | `github.event_name == 'issues' \|\| (steps.select.outputs.backend == 'claude' && vars.CLAUDE_GATEWAY_ENABLED != 'true')`         |
| `claude` / `claude-managed`<br>Run managed Claude Code | `cityofstars-UniApp/claude-code-action@codex` | `steps.select.outputs.backend == 'claude' && vars.CLAUDE_GATEWAY_ENABLED == 'true'`                                              |
| `claude` / `codex`<br>Run Codex                        | `cityofstars-UniApp/claude-code-action@codex` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codex'`     |
| `claude` / `codebuddy`<br>Run CodeBuddy                | `cityofstars-UniApp/claude-code-action@codex` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codebuddy'` |
| `pr-mention` / Checkout the default branch             | `actions/checkout@v6`                         | —                                                                                                                                |
| `pr-mention` / `claude`<br>Run Claude Code             | `cityofstars-UniApp/claude-code-action@codex` | `steps.select.outputs.backend == 'claude'`                                                                                       |
| `pr-mention` / `codex`<br>Run Codex                    | `cityofstars-UniApp/claude-code-action@codex` | `steps.select.outputs.backend == 'codex'`                                                                                        |
| `pr-mention` / `codebuddy`<br>Run CodeBuddy            | `cityofstars-UniApp/claude-code-action@codex` | `steps.select.outputs.backend == 'codebuddy'`                                                                                    |

<!-- END GENERATED: workflow-jobs -->

`fork-check` resolves the pull request and lets only same-repository heads continue; ordinary Issue events pass without a PR lookup. The `claude` job handles ordinary Issue work, while `pr-mention` handles PR comments and reviews. The Action separately validates the trigger and actor. Every managed step uses the job's built-in token. [Egress policy](../../.github/egress-firewall.yaml)

## Settings and Action calls

The selectors accept `claude`, `codex`, and `codebuddy`; an invalid value fails before a backend runs. Each backend is a separate literal Action step so workflow hardening can inspect its inputs independently.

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
