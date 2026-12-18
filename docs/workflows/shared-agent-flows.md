# Shared Agent workflow contract

The four workflow files serve both direct repository events and reusable calls. Stage 1 lands this shared implementation. The stable [legacy caller](../../examples/agent-run.yml) keeps its existing pin during this stage. Stage 2 will publish the replacement caller once the reviewed implementation has a stable full SHA on `codex`.

## Workflow call contract

| Flow           | Shared workflow                                        | Caller events                                     | Caller job permissions                                                      |
| -------------- | ------------------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------------------------- |
| `comment`      | [Issue and PR comments](claude.md)                     | `issue_comment.created`                           | `contents: read`, `issues: write`, `pull-requests: write`                   |
| `pr-review`    | [PR review](pr-review-multi.md)                        | `issue_comment.created`, `workflow_run.completed` | `actions: read`, `contents: read`, `pull-requests: write`                   |
| `implement`    | [Issue branch implementation](issue-implement.md)      | `issue_comment.created`                           | `contents: write`, `issues: write`                                          |
| `implement-pr` | [Issue draft PR implementation](issue-implement-pr.md) | `issue_comment.created`                           | `actions: read`, `contents: write`, `issues: write`, `pull-requests: write` |

Direct events use repository variables. Personal and organization callers pass their own repository settings explicitly in `with:`.

| Input                            | Caller repository variable          | Applies to           |
| -------------------------------- | ----------------------------------- | -------------------- |
| `agent_backend`                  | `AGENT_BACKEND`                     | All flows            |
| `codex_main_model`               | `CODEX_MAIN_MODEL`                  | All flows            |
| `codex_subagent_model`           | `CODEX_SUBAGENT_MODEL`              | All flows            |
| `codebuddy_model`                | `CODEBUDDY_MODEL`                   | All flows            |
| `codebuddy_internet_environment` | `CODEBUDDY_INTERNET_ENVIRONMENT`    | All flows            |
| `diagnostic_mode`                | `AGENT_DIAGNOSTIC_MODE`             | All flows            |
| `timeout_seconds`                | `AGENT_TIMEOUT_SECONDS`             | All flows            |
| `max_parallel_nodes`             | `AGENT_MAX_PARALLEL_NODES`          | All flows            |
| `ci_workflow_name`               | `AGENT_PR_CI_WORKFLOW_NAME`         | PR review            |
| `ci_workflow_path`               | `AGENT_PR_CI_WORKFLOW_PATH`         | PR review            |
| `write_policy`                   | `AGENT_ISSUE_IMPLEMENTATION_POLICY` | Issue implementation |

An empty write policy disables writes. `issue-branch@1` permits `implement`. `issue-draft-pr@1` permits both write flows. Allow GitHub Actions to create pull requests for draft publication. Repository rulesets still apply to the job token and implementation branch.

## Credential routing

Pass `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`, and `CODEBUDDY_API_KEY` in the reusable job's `secrets:` mapping. Each literal backend step receives its own credentials. Jobs use the built-in token for the caller repository.

## Caller outputs

When the caller pins a revision that exposes these outputs, a downstream job can read them through `needs` after declaring the corresponding caller job as a dependency. For example, use `needs.pr-review.outputs.conclusion` for review and `needs.implement-pr.outputs.branch_name` for a draft PR implementation.

| Caller job     | Output context               |
| -------------- | ---------------------------- |
| `comment`      | `needs.comment.outputs`      |
| `pr-review`    | `needs.pr-review.outputs`    |
| `implement`    | `needs.implement.outputs`    |
| `implement-pr` | `needs.implement-pr.outputs` |

Each workflow exposes the same output names as the former event-routed caller. The selected managed Action step supplies the values. A field is empty when the step is skipped or the Action does not emit it.

| Output        | Meaning                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend`     | The backend reported by the Action, `codex` or `codebuddy`.                                                                                                      |
| `conclusion`  | The Host's conclusion, such as `success`, `neutral`, or `failure`.                                                                                               |
| `run_status`  | The normalized status reported by the Action.                                                                                                                    |
| `session_id`  | The provider session ID when available.                                                                                                                          |
| `branch_name` | The implementation branch reported by the Host. This field is always empty for `comment` and `pr-review`, and is empty for a write flow with no reported branch. |

Use `needs.<job>.result` for GitHub's own job result, including a job that failed before the Action could emit an output.

## Automatic review and firewall

Manual review requires a leading `@agent review-pr` command on a same-repository PR. Automatic review receives a successful `workflow_run` completion for the designated CI. Set the caller's literal `workflow_run.workflows` filter to the same name as `ci_workflow_name`. The default identity is `CI All` and `.github/workflows/ci-all.yml`.

The designated CI workflow and its [zero-permission opening marker](../../examples/ci-opening-marker.yml) are trusted repository code. The marker is emitted only on owner-triggered, same-repository PR openings. The Host binds the marker to the run, PR, and tested head and checks all attempts of that run. It checks the current open PR, the head, and the absence of an existing opening review.

The caller needs access to the `ubuntu-24.04-firewall` runner and a committed `.github/egress-firewall.yaml` with `mode: enforce` and an exact-host allow list. Each workflow loads its actions through `$/` from its own pinned revision. Local tests and Fake E2E exercise the contracts with fixtures. Hosted cross-repository acceptance is tracked separately.
