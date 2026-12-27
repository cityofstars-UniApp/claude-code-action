# Agent workflow for Issue and PR mentions

[Workflow YAML](../../.github/workflows/comment.yml) · [Compiled flow and Agent prompts](prompt-assembly/comment.md) · [Trigger map](../design/flows/README.md)

## Triggers and gates

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters                    |
| --------------- | -------------- | -------------------------- |
| `workflow_call` | —              | Reusable workflow contract |
| `issue_comment` | `created`      | All/default activity       |

<!-- END GENERATED: workflow-triggers -->

Every sensitive Agent job first requires GitHub actor ID `147187107` (`Cityofstarso-O`) and requires the triggering actor to match the initial actor. Other users, collaborators, bots, GitHub Apps, and reruns by another actor stop before runner allocation. This workflow listens only to `issue_comment.created`; submitted PR review bodies and inline review comments do not trigger it. Ordinary Issue comments and PR conversation comments select `AGENT_BACKEND`; an empty value means `codex`.

The read-only `fork-check` job runs on `ubuntu-latest` to resolve PR identity. An owner-triggered mention on a fork PR may start this preflight, but the job has only `pull-requests: read` and never checks out code. Same-repository PRs continue; fork PRs stop before any sensitive Agent job, model execution, or publication. The Action independently rechecks the owner ID, event, trigger phrase, fork state, and repository restrictions.

## Jobs and permissions

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** None (explicit)

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job             | Runner                  | Needs        | Declared permissions                           | Condition / reusable call                                                                                                                                                                                           |
| --------------- | ----------------------- | ------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-check`    | `ubuntu-latest`         | —            | `pull-requests`: `read`                        | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event_name == 'issue_comment' && github.event.action == 'created' && contains(github.event.comment.body, '@agent')`        |
| `issue-comment` | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `read`<br>`issues`: `write`        | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.fork-check.outputs.run-agent == 'true' && github.event.pull_request == null && github.event.issue.pull_request == null`     |
| `pr-mention`    | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `read`<br>`pull-requests`: `write` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.fork-check.outputs.run-agent == 'true' && (github.event.pull_request != null \|\| github.event.issue.pull_request != null)` |

**Action calls**

| Job / step                                     | Action reference                                                   | Declared condition                                                                                                                                                   |
| ---------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `issue-comment` / Checkout repository          | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                                                                                                                                    |
| `issue-comment` / `codex`<br>Run Codex         | `$/`                                                               | `github.event_name == 'issue_comment' && github.event.action == 'created' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codex'`     |
| `issue-comment` / `codebuddy`<br>Run CodeBuddy | `$/`                                                               | `github.event_name == 'issue_comment' && github.event.action == 'created' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'codebuddy'` |
| `issue-comment` / Upload agent diagnostics     | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}`                                                                                                               |
| `pr-mention` / Checkout the default branch     | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                                                                                                                                    |
| `pr-mention` / `codex`<br>Run Codex            | `$/`                                                               | `steps.select.outputs.is_review_command != 'true' && steps.select.outputs.backend == 'codex'`                                                                        |
| `pr-mention` / `codebuddy`<br>Run CodeBuddy    | `$/`                                                               | `steps.select.outputs.is_review_command != 'true' && steps.select.outputs.backend == 'codebuddy'`                                                                    |
| `pr-mention` / Upload agent diagnostics        | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}`                                                                                                               |

<!-- END GENERATED: workflow-jobs -->

The `issue-comment` job handles ordinary Issue comments with `flow_id: comment` and has only `contents: read` plus `issues: write`. Checkout and the head-only read access use `contents: read`; the single validated Issue reply uses `issues: write`. The job has no repository or pull-request write permission and does not request Actions-data access. The pr-mention job keeps ordinary PR comments on `flow_id: comment`; explicit `@agent review-pr` commands are handled by the separate `pr-review` workflow. The Action answers the original Issue or PR conversation after the result MCP validates one reply. PR tasks recheck freshness before publication. No branch is pushed.

Ordinary PR `@agent` comments continue to use `comment`. Explicit `@agent review-pr` requests are skipped by this workflow and run through `pr-review.yml`.

## Settings and Action calls

For ordinary Issue comments, the selector accepts `codex`, and `codebuddy`. An invalid value fails before a backend starts. Each managed backend is a separate literal Action step so workflow hardening can audit its inputs independently. There is no legacy direct-provider Issue path.

Codex accepts provider/model role references. Both main and subagent roles are required. The host routes every Codex request through the shared loopback gateway using the catalog provider and effective role keys.

Ordinary comment steps pass `flow_id: comment`; explicit review-pr commands and automatic review run through `pr-review.yml` with `flow_id: pr-review`. Repository variables select only backend, model roles, deadline, and diagnostics.

Workspace `Read` is UTF-8 text-only and exposes only `file_path`, `offset`, `limit`, and `allow_large`. PDF, image, and notebook support is tracked by Issue #71.

## Results

For an Issue, the read-only `comment` flow publishes one host-validated reply to the original Issue. It does not create, commit, or push a task branch. The legacy task-change implementation remains internal compatibility code and is not selected by a current `flow_id` run.

The Issue job loads the local Action from the checked-out workflow commit so its Host reply marker matches the authorizer in the Issue implementation workflows. The fork preflight leaves the two implementation commands to their dedicated workflows.

For a PR conversation mention, the host publishes one validated reply to the original PR conversation. The comment flow reads a read-only head snapshot and cannot write files. Failed, cancelled, invalid, or stale results are not published. The host rechecks PR freshness immediately before its single write; GitHub lacks an atomic compare-and-write operation, so a narrow check-to-write race remains.

Deterministic local and Linux checks cover the v2 declarative comment and review paths. Final Issue #101 hosted and WSL evidence for the review path is recorded in [Hosted acceptance: Issue #101 declarative workflows](../guides/hosted-acceptance-issue-101.md).

See [the caller setup](shared-agent-flows.md) for cross-repository use.

<!-- BEGIN GENERATED: workflow-call-contract -->

Generated from `on.workflow_call`.

### Inputs

| Input                            | Type     | Required | Default | Description                              |
| -------------------------------- | -------- | -------- | ------- | ---------------------------------------- |
| `agent_backend`                  | `string` | No       | —       | Managed backend, codex or codebuddy.     |
| `diagnostic_mode`                | `string` | No       | —       | Summary or full diagnostics.             |
| `timeout_seconds`                | `string` | No       | —       | Managed run timeout in seconds.          |
| `max_parallel_nodes`             | `string` | No       | —       | Maximum parallel managed nodes.          |
| `codex_main_model`               | `string` | No       | —       | Codex main provider/model reference.     |
| `codex_subagent_model`           | `string` | No       | —       | Codex subagent provider/model reference. |
| `codebuddy_model`                | `string` | No       | —       | Native CodeBuddy model.                  |
| `codebuddy_internet_environment` | `string` | No       | —       | CodeBuddy network environment.           |

### Secrets

| Secret                   | Required | Description |
| ------------------------ | -------- | ----------- |
| `CODEX_MAIN_API_KEY`     | No       | —           |
| `CODEX_SUBAGENT_API_KEY` | No       | —           |
| `CODEBUDDY_API_KEY`      | No       | —           |

### Outputs

| Output        | Description                                                                    | Value                                                                                    |
| ------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `backend`     | Managed backend reported by the Action, or empty when the Action reports none. | `${{ jobs.issue-comment.outputs.backend \|\| jobs.pr-mention.outputs.backend }}`         |
| `conclusion`  | Host conclusion, or empty when the Action reports none.                        | `${{ jobs.issue-comment.outputs.conclusion \|\| jobs.pr-mention.outputs.conclusion }}`   |
| `run_status`  | Normalized run status reported by the Action, or empty when unavailable.       | `${{ jobs.issue-comment.outputs.run_status \|\| jobs.pr-mention.outputs.run_status }}`   |
| `session_id`  | Provider session ID, or empty when the backend reports none.                   | `${{ jobs.issue-comment.outputs.session_id \|\| jobs.pr-mention.outputs.session_id }}`   |
| `branch_name` | Empty for this read-only flow.                                                 | `${{ jobs.issue-comment.outputs.branch_name \|\| jobs.pr-mention.outputs.branch_name }}` |

<!-- END GENERATED: workflow-call-contract -->
