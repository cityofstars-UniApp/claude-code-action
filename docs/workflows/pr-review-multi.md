# Multi-reviewer PR review

[Workflow YAML](../../.github/workflows/pr-review-multi.yml)

This repository-specific workflow runs the managed `flow_id: pr-review-multi` pipeline for automatic `pull_request.opened` reviews and explicit `@agent review-pr` commands. It uses the checked-out default branch root Action through `uses: ./`, while external reusable workflows remain pinned to reviewed commits.

## Trigger and runner

<!-- BEGIN GENERATED: workflow-triggers -->

| Event                         | Activity types | Filters              |
| ----------------------------- | -------------- | -------------------- |
| `pull_request`                | `opened`       | All/default activity |
| `issue_comment`               | `created`      | All/default activity |
| `pull_request_review_comment` | `created`      | All/default activity |
| `pull_request_review`         | `submitted`    | All/default activity |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** Not declared

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job              | Runner                  | Needs        | Declared permissions                           | Condition / reusable call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------- | ------------ | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-check`     | `ubuntu-latest`         | —            | `pull-requests`: `read`                        | if: `github.event_name != 'pull_request' && github.actor_id == '147187107' && github.triggering_actor == github.actor && ( (github.event_name == 'issue_comment' && contains(github.event.comment.body, '@agent') && contains(github.event.comment.body, 'review-pr')) \|\| (github.event_name == 'pull_request_review_comment' && contains(github.event.comment.body, '@agent') && contains(github.event.comment.body, 'review-pr')) \|\| (github.event_name == 'pull_request_review' && contains(github.event.review.body, '@agent') && contains(github.event.review.body, 'review-pr')) )` |
| `review-opened`  | `ubuntu-24.04-firewall` | —            | `contents`: `read`<br>`pull-requests`: `write` | if: `github.event_name == 'pull_request' && github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.pull_request.head.repo.full_name == github.repository`                                                                                                                                                                                                                                                                                                                                                                                                  |
| `review-command` | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `read`<br>`pull-requests`: `write` | if: `github.event_name != 'pull_request' && github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.fork-check.outputs.run-multi == 'true'`                                                                                                                                                                                                                                                                                                                                                                                                                        |

**Action calls**

| Job / step                                      | Action reference                                                   | Declared condition                                     |
| ----------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `review-opened` / Checkout the default branch   | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `review-opened` / `claude`<br>Run Claude Code   | `./`                                                               | `steps.select.outputs.backend == 'claude'`             |
| `review-opened` / `codex`<br>Run Codex          | `./`                                                               | `steps.select.outputs.backend == 'codex'`              |
| `review-opened` / `codebuddy`<br>Run CodeBuddy  | `./`                                                               | `steps.select.outputs.backend == 'codebuddy'`          |
| `review-opened` / Upload agent diagnostics      | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}` |
| `review-command` / Checkout the default branch  | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `review-command` / `claude`<br>Run Claude Code  | `./`                                                               | `steps.select.outputs.backend == 'claude'`             |
| `review-command` / `codex`<br>Run Codex         | `./`                                                               | `steps.select.outputs.backend == 'codex'`              |
| `review-command` / `codebuddy`<br>Run CodeBuddy | `./`                                                               | `steps.select.outputs.backend == 'codebuddy'`          |
| `review-command` / Upload agent diagnostics     | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

## Execution

The Router selects a non-duplicate specialist set from the seven prompts in `prompts/review/`. Every selected specialist runs as an independent read-only managed stage. The Host normalizes their candidates into `/agent/context`; the Judge reads those files and publishes only validated accepted findings. The legacy `claude-review.yml` workflow is manual-only and disabled; ordinary PR `@agent` comments remain on `claude.yml` and are excluded from the `review-pr` route.

## Run artifacts

Each stage has its own Result MCP socket at `<runRoot>/stages/<stageId>/ipc/result.sock`, visible in the sandbox as `/agent/ipc/result.sock`. The ResultDraft remains in Host memory. The Host writes the Router and specialist results to `<runRoot>/context/stage-results/*.json` and normalized candidates to `<runRoot>/context/candidates/*.json`, with `<runRoot>/context/manifest.json` as the index; the Judge reads that frozen tree. The Judge report is mapped directly to `pr-review-report@1` and is not written back to Context.

The managed CLI's `<stageTemp>/agent-runs/<run-id>/` files are temporary and are removed with stage cleanup. The workflow uploads only `${{ runner.temp }}/agent-diagnostics` under the unchanged `agent-diagnostics-<backend>-<run>-<attempt>` name and seven-day retention. That upload contains random per-Agent diagnostic directories with `agent.json` and `summary.md`, plus a top-level `stages.json` for this multi-Agent flow. It does not contain the Result MCP socket, in-memory ResultDraft, the complete Context tree, or the complete managed CLI run tree. See [Runner diagnostics](../base-action/diagnostics.md#artifact-layers).

## Hosted acceptance

Codex completed both entry points on the runtime commit `2d47ab15c06cc44c24a9b805205381b966e39701`: automatic [run 48261050370](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48261050370) and explicit `@agent review-pr` [run 48259665330](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48259665330). Each run completed Router, correctness, tests, and Judge stages and published one `github-actions[bot]` `COMMENTED` review with validated inline findings. See [the detailed acceptance record](../guides/hosted-acceptance-pr-review-multi.md).
