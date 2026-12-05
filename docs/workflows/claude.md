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

The workflow-level condition requires `@agent` in the comment or review body, or in an Issue title or body. Ordinary Issue comments, PR mentions, and submitted PR reviews select `AGENT_BACKEND`; an empty value means `codex`. The legacy `issues.opened` and `issues.assigned` events continue through the direct Claude compatibility path.

The `fork-check` job resolves PR identity before any agent job starts. Same-repository PRs continue. Fork PRs stop. The Action separately validates the event, trigger phrase, actor permissions, and repository restrictions.

## Jobs and permissions

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** Not declared

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job          | Runner                  | Needs        | Declared permissions                                                                      | Condition / reusable call                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | ----------------------- | ------------ | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-check` | `ubuntu-latest`         | —            | `pull-requests`: `read`                                                                   | if: `(github.event_name == 'issue_comment' && contains(github.event.comment.body, '@agent')) \|\| (github.event_name == 'pull_request_review_comment' && contains(github.event.comment.body, '@agent')) \|\| (github.event_name == 'pull_request_review' && contains(github.event.review.body, '@agent')) \|\| (github.event_name == 'issues' && (contains(github.event.issue.body, '@agent') \|\| contains(github.event.issue.title, '@agent')))` |
| `claude`     | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `write`<br>`pull-requests`: `write`<br>`issues`: `write`<br>`actions`: `read` | if: `needs.fork-check.outputs.run-claude == 'true' && github.event.pull_request == null && github.event.issue.pull_request == null`                                                                                                                                                                                                                                                                                                                |
| `pr-mention` | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `read`<br>`pull-requests`: `write`                                            | if: `needs.fork-check.outputs.run-claude == 'true' && (github.event.pull_request != null \|\| github.event.issue.pull_request != null)`                                                                                                                                                                                                                                                                                                            |

**Action calls**

| Job / step                                                     | Action reference                                                                 | Declared condition                                                                                                               |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `claude` / Checkout repository                                 | `actions/checkout@v6`                                                            | —                                                                                                                                |
| `claude` / `claude-legacy`<br>Run Claude Code for Issue events | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `github.event_name == 'issues'`                                                                                                  |
| `claude` / `claude`<br>Run managed Claude Code                 | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'claude'`    |
| `claude` / `codex`<br>Run Codex                                | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codex'`     |
| `claude` / `codebuddy`<br>Run CodeBuddy                        | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codebuddy'` |
| `claude` / Upload agent diagnostics                            | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}`                                                                           |
| `pr-mention` / Checkout the default branch                     | `actions/checkout@v6`                                                            | —                                                                                                                                |
| `pr-mention` / `claude`<br>Run Claude Code                     | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `steps.select.outputs.backend == 'claude'`                                                                                       |
| `pr-mention` / `codex`<br>Run Codex                            | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `steps.select.outputs.backend == 'codex'`                                                                                        |
| `pr-mention` / `codebuddy`<br>Run CodeBuddy                    | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `steps.select.outputs.backend == 'codebuddy'`                                                                                    |
| `pr-mention` / Upload agent diagnostics                        | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}`                                                                           |

<!-- END GENERATED: workflow-jobs -->

The `claude` job handles ordinary Issue work with `contents: write`, `pull-requests: write`, `issues: write`, and `actions: read`. Managed ordinary Issue comments can publish a tracking comment and a task branch after a successful change. Opened and assigned Issue events use the legacy Claude step with `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`. The `pr-mention` job uses `contents: read` and `pull-requests: write`. It analyzes a host-provided diff without checking out the PR branch and publishes a reply or `COMMENT` review.

Every Agent job runs on `ubuntu-24.04-firewall` and uses the job's built-in token. New comments and reviews are published as `github-actions[bot]`.

## Settings and Action calls

For ordinary Issue comments, the selector accepts `claude`, `codex`, and `codebuddy`. An invalid value fails before a backend starts. Each managed backend is a separate literal Action step so workflow hardening can audit its inputs independently. Opened and assigned Issue events bypass the selector and use the legacy direct Claude step.

Codex and Claude accept provider/model role references. Both main and subagent roles are required. The host chooses direct or loopback gateway routing from the catalog provider and effective role keys. There is no gateway switch.

| Backend   | GitHub settings                                                                                                  | Action call                                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Claude    | `AGENT_BACKEND=claude`; required `CLAUDE_MAIN_MODEL` and `CLAUDE_SUBAGENT_MODEL`; matching Claude role keys      | Passes the managed Claude role models and keys, `managed_cli: "true"`, and `claude_args: --permission-mode auto`. |
| Codex     | `AGENT_BACKEND=codex` or empty; required `CODEX_MAIN_MODEL` and `CODEX_SUBAGENT_MODEL`; matching Codex role keys | Passes the managed Codex role models and keys and `managed_cli: "true"`.                                          |
| CodeBuddy | `AGENT_BACKEND=codebuddy`; optional `CODEBUDDY_MODEL`; `CODEBUDDY_API_KEY`                                       | Passes the native model, key, and `managed_cli: "true"`.                                                          |

The catalog currently has no verified Allin Claude main-model ID. Claude custom runs fail until a reviewed Messages-capable catalog entry is added. `opencode/deepseek-v4.1-flash` is the current Messages-capable entry.

See the [root Action reference](../actions/root-action.md#inputs-and-runtime-mapping) for input defaults and environment mappings. See [Configuration](../guides/configuration.md#model-selection) for the full routing table.

## Results

For an Issue, the Action reports progress in a tracking comment. On managed success with changes, it commits and pushes a task branch and reports the branch in the comment and run summary. The maintainer opens the PR from that branch.

For a PR mention, the host publishes the model's validated reply. For automatic review, the host publishes a `COMMENT` review with only changed-line findings. The model process has no GitHub credentials and no writable PR checkout. The host does not approve, block, or merge the PR. Failed, cancelled, invalid, or stale results are not published. The host rechecks the PR head immediately before its single write; GitHub lacks an atomic compare-and-write operation, so a narrow check-to-write race remains best-effort.

Hosted acceptance has passed for the CodeBuddy and Codex ordinary Issue branches, Codex native subagent delegation, and the Codex PR mention conversation reply. Claude PR paths and changed-file task-branch delivery remain pending. [Verification status](../README.md#verification-status)
