# Multi-reviewer PR review

[Workflow YAML](../../.github/workflows/pr-review-multi.yml)

This repository-specific workflow invokes the managed `flow_id: pr-review` v2 graph for automatic `pull_request.opened` reviews and explicit `@agent review-pr` commands. It temporarily pins the root Action to fix-only commit `413e802e0165913d206834615f9b8537d98e7ae1` through full `uses:` references rather than a local `./` Action. This self-test pin must be uplifted to the reviewed runtime merge SHA after the fix PR lands.

## Trigger and runner

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters              |
| --------------- | -------------- | -------------------- |
| `pull_request`  | `opened`       | All/default activity |
| `issue_comment` | `created`      | All/default activity |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** Not declared

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job              | Runner                  | Needs        | Declared permissions                           | Condition / reusable call                                                                                                                                                                                                    |
| ---------------- | ----------------------- | ------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-check`     | `ubuntu-latest`         | —            | `pull-requests`: `read`                        | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event_name == 'issue_comment' && contains(github.event.comment.body, '@agent') && contains(github.event.comment.body, 'review-pr')` |
| `review-opened`  | `ubuntu-24.04-firewall` | —            | `contents`: `read`<br>`pull-requests`: `write` | if: `github.event_name == 'pull_request' && github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.pull_request.head.repo.full_name == github.repository`                                 |
| `review-command` | `ubuntu-24.04-firewall` | `fork-check` | `contents`: `read`<br>`pull-requests`: `write` | if: `github.event_name != 'pull_request' && github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.fork-check.outputs.run-multi == 'true'`                                                       |

**Action calls**

| Job / step                                      | Action reference                                                                 | Declared condition                                     |
| ----------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `review-opened` / Checkout the default branch   | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`                      | —                                                      |
| `review-opened` / `claude`<br>Run Claude Code   | `cityofstars-UniApp/claude-code-action@413e802e0165913d206834615f9b8537d98e7ae1` | `steps.select.outputs.backend == 'claude'`             |
| `review-opened` / `codex`<br>Run Codex          | `cityofstars-UniApp/claude-code-action@413e802e0165913d206834615f9b8537d98e7ae1` | `steps.select.outputs.backend == 'codex'`              |
| `review-opened` / `codebuddy`<br>Run CodeBuddy  | `cityofstars-UniApp/claude-code-action@413e802e0165913d206834615f9b8537d98e7ae1` | `steps.select.outputs.backend == 'codebuddy'`          |
| `review-opened` / Upload agent diagnostics      | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}` |
| `review-command` / Checkout the default branch  | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`                      | —                                                      |
| `review-command` / `claude`<br>Run Claude Code  | `cityofstars-UniApp/claude-code-action@413e802e0165913d206834615f9b8537d98e7ae1` | `steps.select.outputs.backend == 'claude'`             |
| `review-command` / `codex`<br>Run Codex         | `cityofstars-UniApp/claude-code-action@413e802e0165913d206834615f9b8537d98e7ae1` | `steps.select.outputs.backend == 'codex'`              |
| `review-command` / `codebuddy`<br>Run CodeBuddy | `cityofstars-UniApp/claude-code-action@413e802e0165913d206834615f9b8537d98e7ae1` | `steps.select.outputs.backend == 'codebuddy'`          |
| `review-command` / Upload agent diagnostics     | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

## Execution

The compiled graph runs a Router, zero or more selected specialists, a deterministic Normalizer, a Judge, a report compiler, and one publisher in serial topological order. Every selected specialist runs as an independent read-only managed node with its own attempt environment and Result MCP lifecycle. The Host validates and deduplicates specialist candidates before exposing only declared results under `/agent/context`; the compiler rechecks candidate invariants before publication. The legacy `claude-review.yml` workflow is manual-only and disabled; ordinary PR `@agent` comments remain on `claude.yml` and are excluded from the `review-pr` route.

The workflow-level `concurrency.group` is derived from repository, PR number, triggering event, trigger identity, and the opened-PR head (comment identity for issue comments) with `cancel-in-progress: false`. Every Action call passes the identical host-derived value as `publication_concurrency_key`; publication fails closed if the marker is absent, invalid, or mismatched. The Action does not inspect GitHub's concurrency configuration, so changes to this reviewed workflow contract require coordinated tests.

## Run artifacts

Each active node attempt has its own Result MCP socket at `<runRoot>/stages/<nodeId>/attempt-<n>/ipc/result.sock`, visible in the sandbox as `/agent/ipc/result.sock`. The ResultDraft remains in Host memory. Named outputs are stored as sibling `<output-name>.json` files with `meta.json`; the Host materializes one immutable Context tree under `<runRoot>/context` with `manifest.json`. The Judge reads only its declared Context result files, and the report compiler emits the canonical `pr-review-report@1` output consumed by the publisher.

The managed CLI's per-attempt runtime files are temporary and are removed with attempt cleanup. The workflow uploads only `${{ runner.temp }}/agent-diagnostics` under the unchanged `agent-diagnostics-<backend>-<run>-<attempt>` name and seven-day retention. The artifact has stable `workflow.json`, `stages.json`, `summary.md`, and `nodes/<nodeId>/` attempt evidence, with bounded redaction and truncation. It does not contain credentials, Result MCP sockets, in-memory drafts, or the complete temporary CLI tree. See [Runner diagnostics](../base-action/diagnostics.md#artifact-layers).

## Hosted acceptance

The existing hosted records predate the v2 cutover and do not validate the declarative runtime now selected by this workflow. The final acceptance slice must record new automatic and explicit review run URLs, publication receipts, stale/idempotency behavior, diagnostics/redaction, and backend-specific evidence before making a hosted-acceptance claim.
