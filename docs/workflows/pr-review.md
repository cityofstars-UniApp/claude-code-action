# Multi-reviewer PR review

[Workflow YAML](../../.github/workflows/pr-review.yml) · [Compiled flow and Agent prompts](prompt-assembly/pr-review.md) · [Trigger map](../design/flows/README.md)

This page documents the GitHub workflow wrapper for automatic CI-gated reviews and explicit `@agent review-pr` commands. The internal Router-to-publisher graph is documented in [the PR review flow design](../design/flows/pr-review.md). The direct and reusable workflow invoke the managed `flow_id: pr-review` graph using the Action from the same revision as this workflow.

## Trigger and runner

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters                    |
| --------------- | -------------- | -------------------------- |
| `workflow_call` | —              | Reusable workflow contract |
| `workflow_run`  | `completed`    | `workflows`: `CI All`      |
| `issue_comment` | `created`      | All/default activity       |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** None (explicit)

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job                 | Runner                  | Needs        | Declared permissions                                                | Condition / reusable call                                                                                                                                                                                                                                                                                   |
| ------------------- | ----------------------- | ------------ | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-check`        | `ubuntu-latest`         | —            | `pull-requests`: `read`                                             | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event_name == 'issue_comment' && github.event.action == 'created' && github.event.issue.pull_request != null && contains(github.event.comment.body, '@agent') && contains(github.event.comment.body, 'review-pr')` |
| `resolve-ci`        | `ubuntu-latest`         | —            | `actions`: `read`<br>`contents`: `read`<br>`pull-requests`: `read`  | if: `github.event_name == 'workflow_run' && github.actor_id == '147187107' && github.triggering_actor == github.actor`                                                                                                                                                                                      |
| `review-ci-success` | `ubuntu-24.04-firewall` | `resolve-ci` | `actions`: `read`<br>`contents`: `read`<br>`pull-requests`: `write` | if: `needs.resolve-ci.outputs.run == 'true' && github.actor_id == '147187107' && github.triggering_actor == github.actor`                                                                                                                                                                                   |
| `review-command`    | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `read`<br>`pull-requests`: `write`                      | if: `github.event_name == 'issue_comment' && github.event.action == 'created' && github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.fork-check.outputs.run-multi == 'true'`                                                                                                 |

**Action calls**

| Job / step                                                              | Action reference                                                   | Declared condition                                     |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `resolve-ci` / `resolve`<br>Resolve successful opening CI review target | `$/.github/actions/flow-preflight`                                 | —                                                      |
| `review-ci-success` / Checkout the default branch                       | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `review-ci-success` / `recheck`<br>Revalidate an automatic review retry | `$/.github/actions/flow-preflight`                                 | `github.run_attempt > 1`                               |
| `review-ci-success` / `codex`<br>Run Codex                              | `$/`                                                               | `steps.select.outputs.backend == 'codex'`              |
| `review-ci-success` / `codebuddy`<br>Run CodeBuddy                      | `$/`                                                               | `steps.select.outputs.backend == 'codebuddy'`          |
| `review-ci-success` / Upload agent diagnostics                          | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}` |
| `review-command` / Checkout the default branch                          | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `review-command` / `codex`<br>Run Codex                                 | `$/`                                                               | `steps.select.outputs.backend == 'codex'`              |
| `review-command` / `codebuddy`<br>Run CodeBuddy                         | `$/`                                                               | `steps.select.outputs.backend == 'codebuddy'`          |
| `review-command` / Upload agent diagnostics                             | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

## Execution

`CI All` is the only direct pull-request CI orchestrator. Its completion enters `resolve-ci`, which verifies a successful `PR opened` job record from the triggering run. The record binds the PR ID and opening head. The resolver also checks the CI workflow identity and actor, same-repository head, open PR, and exact tested head. On later commits, rebases, or reopen events, CI still runs and the resolver reports `missing-opened-marker` for an otherwise eligible completion. Failed CI, forks, stale heads, and other ineligible runs also stop before the review job with a skip reason in the step summary. An owner can use `@agent review-pr` on the current same-repository head at any time.

The compiled graph runs a Router, zero or more selected specialists, a deterministic Normalizer, a Judge, a report compiler, and one publisher. Topological dependencies remain fixed. `AGENT_MAX_PARALLEL_NODES` defaults to `1`; when raised, independent specialists that are ready under the same Router result can run concurrently, while the Normalizer waits for every selected specialist. Every selected specialist runs as an independent read-only managed node with its own attempt environment and Result MCP lifecycle. The Host validates and deduplicates specialist candidates before exposing only declared results under `/agent/context`; the compiler rechecks candidate invariants before publication. Ordinary PR `@agent` comments remain on `comment.yml` and are excluded from the `review-pr` route.

The workflow serializes automatic dispatches for the same upstream run ID. The resolver checks GitHub for an existing bot `COMMENT` review with the opening publication marker before starting the review job. A downstream job retry repeats resolution before selecting the backend because partial reruns can reuse earlier job outputs. The job uses the deterministic `github-pr-review:<repo>#<pr>:pull_request:<tested-head>` concurrency key returned by `resolve-ci`; explicit commands use the comment-specific key. Every Action call passes the identical host-derived value as `publication_concurrency_key`, and publication fails closed if the marker is absent, invalid, or mismatched. The Action does not inspect GitHub's concurrency configuration, so changes to this reviewed workflow contract require coordinated tests.

## Run artifacts

Each active node attempt has its own Result MCP socket at `<runRoot>/stages/<nodeId>/attempt-<n>/ipc/result.sock`, visible in the sandbox as `/agent/ipc/result.sock`. The ResultDraft remains in Host memory. Named outputs are stored as sibling `<output-name>.json` files with `meta.json`; the Host materializes one immutable Context tree under `<runRoot>/context` with `manifest.json`. The Judge reads only its declared Context result files, and the report compiler emits the canonical `pr-review-report@1` output consumed by the publisher.

The managed CLI's per-attempt runtime files are temporary and are removed with attempt cleanup. The workflow uploads only `${{ runner.temp }}/agent-diagnostics` under the unchanged `agent-diagnostics-<backend>-<run>-<attempt>` name and seven-day retention. The artifact has stable `workflow.json`, `stages.json`, `summary.md`, and `nodes/<nodeId>/` attempt evidence, with mode-specific limits. Result MCP sockets and the complete temporary CLI tree stay outside the artifact. Full sessions can include prompts, submitted items and other secrets. Only Host GitHub credentials and their authentication forms are masked. See [Runner diagnostics](../base-action/diagnostics.md#artifact-layers).

## Hosted acceptance

Historical Issue #16 hosted acceptance is recorded in [Hosted acceptance: Issue #16 CI-gated automatic PR review](../guides/hosted-acceptance-issue-16.md): it covers the successful, failed, stale-head, and duplicate-event workflow_run paths, the immediate explicit `@agent review-pr` command, ordinary PR comment routing, diagnostics, redaction, and seven-day artifact retention. The earlier declarative baseline remains in [Hosted acceptance: Issue #101 declarative workflows](../guides/hosted-acceptance-issue-101.md).

See [the caller setup](shared-agent-flows.md) for cross-repository use.

<!-- BEGIN GENERATED: workflow-call-contract -->

Generated from `on.workflow_call`.

### Inputs

| Input                            | Type     | Required | Default | Description                                |
| -------------------------------- | -------- | -------- | ------- | ------------------------------------------ |
| `agent_backend`                  | `string` | No       | —       | Managed backend, codex or codebuddy.       |
| `diagnostic_mode`                | `string` | No       | —       | Summary or full diagnostics.               |
| `timeout_seconds`                | `string` | No       | —       | Managed run timeout in seconds.            |
| `max_parallel_nodes`             | `string` | No       | —       | Maximum parallel managed nodes.            |
| `codex_main_model`               | `string` | No       | —       | Codex main provider/model reference.       |
| `codex_subagent_model`           | `string` | No       | —       | Codex subagent provider/model reference.   |
| `codebuddy_model`                | `string` | No       | —       | Native CodeBuddy model.                    |
| `codebuddy_internet_environment` | `string` | No       | —       | CodeBuddy network environment.             |
| `ci_workflow_name`               | `string` | No       | —       | Designated PR CI workflow name.            |
| `ci_workflow_path`               | `string` | No       | —       | Designated PR CI workflow repository path. |

### Secrets

| Secret                   | Required | Description |
| ------------------------ | -------- | ----------- |
| `CODEX_MAIN_API_KEY`     | No       | —           |
| `CODEX_SUBAGENT_API_KEY` | No       | —           |
| `CODEBUDDY_API_KEY`      | No       | —           |

### Outputs

| Output        | Description                                                                    | Value                                                                                            |
| ------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `backend`     | Managed backend reported by the Action, or empty when the Action reports none. | `${{ jobs.review-ci-success.outputs.backend \|\| jobs.review-command.outputs.backend }}`         |
| `conclusion`  | Host conclusion, or empty when the Action reports none.                        | `${{ jobs.review-ci-success.outputs.conclusion \|\| jobs.review-command.outputs.conclusion }}`   |
| `run_status`  | Normalized run status reported by the Action, or empty when unavailable.       | `${{ jobs.review-ci-success.outputs.run_status \|\| jobs.review-command.outputs.run_status }}`   |
| `session_id`  | Provider session ID, or empty when the backend reports none.                   | `${{ jobs.review-ci-success.outputs.session_id \|\| jobs.review-command.outputs.session_id }}`   |
| `branch_name` | Empty for this read-only flow.                                                 | `${{ jobs.review-ci-success.outputs.branch_name \|\| jobs.review-command.outputs.branch_name }}` |

<!-- END GENERATED: workflow-call-contract -->
