# Shared Agent workflow contract

Use the [Agent rollout guide](../guides/agent-rollout.md) to install the selected `agent-<flow>.yml` callers under `.github/workflows/` in an eligible personal or organization repository. The four reusable workflows also serve this repository's direct events. Both paths require owner actor ID `147187107` and the same actor on rerun.

## Repository setup

1. Keep the caller jobs for the flows you want. The template declares the grants needed by each reusable workflow, and the shared workflow grants each child job only the permissions it uses.
2. Set repository variables and secrets under **Settings > Secrets and variables > Actions**. Organization settings may provide the same values when their access policy includes the caller repository.
3. For automatic review, add the [opening marker job](../../examples/ci-opening-marker.yml) to your existing PR CI workflow. Keep the caller's workflow name filter and CI identity inputs aligned with that workflow.
4. Commit an enforce-mode `.github/egress-firewall.yaml` and ensure the repository has access to `ubuntu-24.04-firewall`. Use the [repository policy](../../.github/egress-firewall.yaml) as a starting point and allow the exact hosts needed by your selected backend and runtime.

The target repository supplies its caller, CI marker, firewall policy, and settings. The pinned workflows provide the managed implementation, model catalog, flow definitions, prompts, and Host helpers.

## Workflow call contract

| Flow           | Shared workflow                                  | Caller events                                     | Caller job permissions                                                      |
| -------------- | ------------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------------------------- |
| `comment`      | [Issue and PR comments](comment.md)              | `issue_comment.created`                           | `contents: read`, `issues: write`, `pull-requests: write`                   |
| `pr-review`    | [PR review](pr-review.md)                        | `issue_comment.created`, `workflow_run.completed` | `actions: read`, `contents: read`, `pull-requests: write`                   |
| `implement`    | [Issue branch implementation](implement.md)      | `issue_comment.created`                           | `contents: write`, `issues: write`                                          |
| `implement-pr` | [Issue draft PR implementation](implement-pr.md) | `issue_comment.created`                           | `actions: read`, `contents: write`, `issues: write`, `pull-requests: write` |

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
| `ci_workflow_name`               | `CI All`                            | PR review            |
| `ci_workflow_path`               | `.github/workflows/ci-all.yml`      | PR review            |
| `write_policy`                   | `AGENT_ISSUE_IMPLEMENTATION_POLICY` | Issue implementation |

Empty inputs retain the shared defaults. The backend defaults to `codex`, diagnostics to `summary`, maximum parallel nodes to `1`, and the CodeBuddy network environment to `internal`. See [configuration](../guides/configuration.md) for model roles and timeouts.

An empty write policy disables writes. `issue-branch@1` permits `implement`. `issue-draft-pr@1` permits both write flows. Enable **Allow GitHub Actions to create and approve pull requests** for draft publication. Repository rulesets and branch protections still apply to the job token and implementation branch. GitHub applies its normal event and approval rules to subsequent runs for a PR created with the job token.

## Credential routing

Pass `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`, and `CODEBUDDY_API_KEY` in the reusable job's `secrets:` mapping. Each literal backend step receives its own credentials. Jobs use the built-in token for the caller repository.

## Caller outputs

The templates pin all four shared workflows at `50654dfda756a67033cd4cd9d862e1c8b63c6646`, which exposes the five outputs below. In a downstream job, declare the caller job in `needs` and read `needs.<job>.outputs.<name>`. For example, use `needs.pr-review.outputs.conclusion` for review and `needs.implement-pr.outputs.branch_name` for a draft PR implementation.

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

The Host checks that the caller workflow's commit contains an enforce-mode firewall policy before starting the managed backend. A caller can enable manual review without an opening marker. Automatic review requires the marker even when the CI result is successful.

## Upgrading the caller

Use `agents:provision` to install the per-flow templates for the flows you want to keep. Add removal of the old combined `.github/workflows/agent-run.yml` to the same PR to avoid duplicate runs. Review any other legacy caller workflows for direct `pull_request.opened` review triggers and remove those triggers so automatic review enters through the CI completion path. Keep the CI workflow's own pull request triggers. [Agent rollout guide](../guides/agent-rollout.md)

Update all four workflow pins together using a reviewed full commit from `codex`. Each shared workflow loads its Action and helpers from that revision through `$/`. Review the pinned input, secret, and output contracts when upgrading.

Local tests and Fake E2E exercise the contracts with fixtures. Hosted cross-repository acceptance is tracked separately.
