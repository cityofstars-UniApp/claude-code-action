# Issue and PR mentions

[Workflow YAML](../../.github/workflows/claude.yml)

## Triggers and gates

<!-- BEGIN GENERATED: workflow-triggers -->

| Event                         | Activity types | Filters              |
| ----------------------------- | -------------- | -------------------- |
| `issue_comment`               | `created`      | All/default activity |
| `pull_request_review_comment` | `created`      | All/default activity |
| `pull_request_review`         | `submitted`    | All/default activity |

<!-- END GENERATED: workflow-triggers -->

Every sensitive Agent job first requires GitHub actor ID `147187107` (`Cityofstarso-O`) and requires the triggering actor to match the initial actor. Other users, collaborators, bots, GitHub Apps, and reruns by another actor stop before runner allocation. The workflow-level condition then requires `@agent` in an Issue comment or PR review body. Ordinary Issue comments, PR mentions, and submitted PR reviews select `AGENT_BACKEND`; an empty value means `codex`. There is no legacy Issue-event or direct-provider path.

The read-only `fork-check` job runs on `ubuntu-latest` to resolve PR identity. An owner-triggered mention on a fork PR may start this preflight, but the job has only `pull-requests: read` and never checks out code. Same-repository PRs continue; fork PRs stop before any sensitive Agent job, model execution, or publication. The Action independently rechecks the owner ID, event, trigger phrase, fork state, and repository restrictions.

## Jobs and permissions

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** Not declared

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job          | Runner                  | Needs        | Declared permissions                                                                      | Condition / reusable call                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ----------------------- | ------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-check` | `ubuntu-latest`         | —            | `pull-requests`: `read`                                                                   | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && ( (github.event_name == 'issue_comment' && contains(github.event.comment.body, '@agent')) \|\| (github.event_name == 'pull_request_review_comment' && contains(github.event.comment.body, '@agent')) \|\| (github.event_name == 'pull_request_review' && contains(github.event.review.body, '@agent')) )` |
| `claude`     | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `write`<br>`pull-requests`: `write`<br>`issues`: `write`<br>`actions`: `read` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.fork-check.outputs.run-claude == 'true' && github.event.pull_request == null && github.event.issue.pull_request == null`                                                                                                                                                                            |
| `pr-mention` | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `read`<br>`pull-requests`: `write`                                            | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.fork-check.outputs.run-claude == 'true' && (github.event.pull_request != null \|\| github.event.issue.pull_request != null)`                                                                                                                                                                        |

**Action calls**

| Job / step                                     | Action reference                                                                 | Declared condition                                                                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `claude` / Checkout repository                 | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`                      | —                                                                                                                                |
| `claude` / `claude`<br>Run managed Claude Code | `cityofstars-UniApp/claude-code-action@da6e710ce663a930c11b2f75c80082e100e4da38` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'claude'`    |
| `claude` / `codex`<br>Run Codex                | `cityofstars-UniApp/claude-code-action@da6e710ce663a930c11b2f75c80082e100e4da38` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codex'`     |
| `claude` / `codebuddy`<br>Run CodeBuddy        | `cityofstars-UniApp/claude-code-action@da6e710ce663a930c11b2f75c80082e100e4da38` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codebuddy'` |
| `claude` / Upload agent diagnostics            | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}`                                                                           |
| `pr-mention` / Checkout the default branch     | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`                      | —                                                                                                                                |
| `pr-mention` / `claude`<br>Run Claude Code     | `cityofstars-UniApp/claude-code-action@da6e710ce663a930c11b2f75c80082e100e4da38` | `steps.select.outputs.backend == 'claude'`                                                                                       |
| `pr-mention` / `codex`<br>Run Codex            | `cityofstars-UniApp/claude-code-action@da6e710ce663a930c11b2f75c80082e100e4da38` | `steps.select.outputs.backend == 'codex'`                                                                                        |
| `pr-mention` / `codebuddy`<br>Run CodeBuddy    | `cityofstars-UniApp/claude-code-action@da6e710ce663a930c11b2f75c80082e100e4da38` | `steps.select.outputs.backend == 'codebuddy'`                                                                                    |
| `pr-mention` / Upload agent diagnostics        | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}`                                                                           |

<!-- END GENERATED: workflow-jobs -->

The `claude` job handles ordinary Issue comments with `contents: write`, `pull-requests: write`, `issues: write`, and `actions: read`. Managed Issue comments can publish a tracking comment and a task branch after a successful change. The `pr-mention` job uses `contents: read` and `pull-requests: write`; it analyzes a host-provided diff by default, or read-only head/base snapshots when `AGENT_PR_REVIEW_CONTEXT=repository`, without checking out a writable PR branch. It publishes a reply or `COMMENT` review.

Every Agent job runs on `ubuntu-24.04-firewall` and uses the job's built-in token. New comments and reviews are published as `github-actions[bot]`.

## Settings and Action calls

For ordinary Issue comments, the selector accepts `claude`, `codex`, and `codebuddy`. An invalid value fails before a backend starts. Each managed backend is a separate literal Action step so workflow hardening can audit its inputs independently. There is no legacy direct-provider Issue path.

Codex and Claude accept provider/model role references. Both main and subagent roles are required. The host chooses direct or loopback gateway routing from the catalog provider and effective role keys. There is no gateway switch.

PR mention and automatic review steps pass `managed_pr_context: ${{ vars.AGENT_PR_REVIEW_CONTEXT || 'diff' }}`. `diff` is the default; `repository` opts in to the fixed read-only context server and head/base/review layout described in [Managed PR modes](../actions/root-action.md#managed-pr-modes). Ordinary Issue steps reject `repository` because they do not run with `managed_pr`.

| Backend   | GitHub settings                                                                                                  | Action call                                     |
| --------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Claude    | `AGENT_BACKEND=claude`; required `CLAUDE_MAIN_MODEL` and `CLAUDE_SUBAGENT_MODEL`; matching Claude role keys      | Passes the managed Claude role models and keys. |
| Codex     | `AGENT_BACKEND=codex` or empty; required `CODEX_MAIN_MODEL` and `CODEX_SUBAGENT_MODEL`; matching Codex role keys | Passes the managed Codex role models and keys.  |
| CodeBuddy | `AGENT_BACKEND=codebuddy`; optional `CODEBUDDY_MODEL`; `CODEBUDDY_API_KEY`                                       | Passes the native model and key.                |

The catalog currently has no verified Allin Claude main-model ID. Claude custom runs fail until a reviewed Messages-capable catalog entry is added. `opencode/deepseek-v4.1-flash` is the current Messages-capable entry.

See the [root Action reference](../actions/root-action.md#inputs) for input defaults and environment mappings. See [Configuration](../guides/configuration.md#model-selection) for the full routing table.

## Results

For an Issue, the Action reports progress in a tracking comment. On managed success with changes, it commits and pushes a task branch and reports the branch in the comment and run summary. The maintainer opens the PR from that branch.

For a PR mention, the host publishes the model's validated reply. For automatic review, the host publishes a `COMMENT` review with only changed-line findings. Diff mode uses an empty read-only workspace; repository mode uses `.git`-free head/base snapshots and an aggregate diff under `/agent/review`, accessible only through the fixed context tools. The model process has no GitHub credentials and no writable PR checkout. The host does not approve, block, or merge the PR. Failed, cancelled, invalid, or stale results are not published. The host rechecks the PR head immediately before its single write; GitHub lacks an atomic compare-and-write operation, so a narrow check-to-write race remains best-effort.

Hosted acceptance has passed for the CodeBuddy and Codex ordinary Issue branches, Codex native subagent delegation, and the Codex PR diff-mode mention conversation reply. Codex repository-context automatic review has passed hosted cross-file and small-PR acceptance. Claude and CodeBuddy repository-context acceptance remain blocked on tool-capable model configurations; Claude PR paths and changed-file task-branch delivery also remain pending. [Verification status](../README.md#verification-status)
