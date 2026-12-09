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
| `claude` / `claude`<br>Run managed Claude Code | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'claude'`    |
| `claude` / `codex`<br>Run Codex                | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codex'`     |
| `claude` / `codebuddy`<br>Run CodeBuddy        | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codebuddy'` |
| `claude` / Upload agent diagnostics            | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}`                                                                           |
| `pr-mention` / Checkout the default branch     | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`                      | —                                                                                                                                |
| `pr-mention` / `claude`<br>Run Claude Code     | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.is_review_command != 'true' && steps.select.outputs.backend == 'claude'`                                   |
| `pr-mention` / `codex`<br>Run Codex            | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.is_review_command != 'true' && steps.select.outputs.backend == 'codex'`                                    |
| `pr-mention` / `codebuddy`<br>Run CodeBuddy    | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.is_review_command != 'true' && steps.select.outputs.backend == 'codebuddy'`                                |
| `pr-mention` / Upload agent diagnostics        | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}`                                                                           |

<!-- END GENERATED: workflow-jobs -->

The claude job handles ordinary Issue comments with `flow_id: comment`. The pr-mention job keeps ordinary PR comments on `flow_id: comment`; explicit `@agent review-pr` commands are handled by the separate `pr-review-multi` workflow. The Action answers the original Issue, PR conversation, or inline thread after the result MCP validates one reply. PR tasks recheck freshness before publication. No branch is pushed.

Ordinary PR `@agent` comments continue to use `comment`. Explicit `@agent review-pr` requests are skipped by this workflow and run through `pr-review-multi.yml`.

## Settings and Action calls

For ordinary Issue comments, the selector accepts `claude`, `codex`, and `codebuddy`. An invalid value fails before a backend starts. Each managed backend is a separate literal Action step so workflow hardening can audit its inputs independently. There is no legacy direct-provider Issue path.

Codex and Claude accept provider/model role references. Both main and subagent roles are required. The host chooses direct or loopback gateway routing from the catalog provider and effective role keys. There is no gateway switch.

Ordinary comment steps pass `flow_id: comment`; explicit review-pr commands and automatic review run through `pr-review-multi.yml` with `flow_id: pr-review-multi`. Repository variables select only backend, model roles, deadline, and diagnostics.

Workspace `Read` is UTF-8 text-only and exposes only `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is tracked by Issue #71.

## Results

For an Issue, the read-only `comment` flow publishes one host-validated reply to the original Issue. It does not create, commit, or push a task branch. The legacy task-change implementation remains internal compatibility code and is not selected by a current `flow_id` run.

For a PR mention, the host publishes one validated reply to the original PR conversation or inline thread. The comment flow reads a read-only head snapshot and cannot write files. Failed, cancelled, invalid, or stale results are not published. The host rechecks PR freshness immediately before its single write; GitHub lacks an atomic compare-and-write operation, so a narrow check-to-write race remains.

Deterministic local and Linux checks cover the current declarative comment and review paths. Older Codex native delegation, gateway connectivity, diff publication, and repository-context runs are hosted component evidence only. Hosted acceptance covers the current `comment` flow and both Codex `pr-review-multi` entry points. See [the Issue #6 matrix](../guides/hosted-acceptance-issue-6.md) for comment-flow evidence, [Hosted acceptance: multi-reviewer PR review](../guides/hosted-acceptance-pr-review-multi.md) for both Codex review entry points, and [Verification status](../README.md#verification-status).
