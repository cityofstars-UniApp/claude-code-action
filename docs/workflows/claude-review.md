# Automatic PR review

[Workflow YAML](../../.github/workflows/claude-review.yml)

## Trigger and runner

<!-- BEGIN GENERATED: workflow-triggers -->

| Event          | Activity types | Filters              |
| -------------- | -------------- | -------------------- |
| `pull_request` | `opened`       | All/default activity |

<!-- END GENERATED: workflow-triggers -->

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** Not declared

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job      | Runner                  | Needs | Declared permissions                           | Condition / reusable call                                                                                                                             |
| -------- | ----------------------- | ----- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review` | `ubuntu-24.04-firewall` | —     | `contents`: `read`<br>`pull-requests`: `write` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.pull_request.head.repo.full_name == github.repository` |

**Action calls**

| Job / step                              | Action reference                                                                 | Declared condition                                     |
| --------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `review` / Checkout the default branch  | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`                      | —                                                      |
| `review` / `claude`<br>Run Claude Code  | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.backend == 'claude'`             |
| `review` / `codex`<br>Run Codex         | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.backend == 'codex'`              |
| `review` / `codebuddy`<br>Run CodeBuddy | `cityofstars-UniApp/claude-code-action@72b9760b632243a805129a132894abf62246d1dc` | `steps.select.outputs.backend == 'codebuddy'`          |
| `review` / Upload agent diagnostics     | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

The job-level condition restricts automatic review to GitHub actor ID `147187107` (`Cityofstarso-O`), the same triggering actor, and same-repository pull requests. Other actors, reruns by another actor, and fork PRs stop before runner allocation. The runner uses the enforced egress policy in [`.github/egress-firewall.yaml`](../../.github/egress-firewall.yaml).

The checked-in workflow intentionally remains on single-stage `flow_id: pr-review` against its reviewed Action pin. The internal `pr-review-multi` pipeline and executable review selector are implemented in this Action revision, but routing the workflow to them requires the post-merge Action-pin uplift described in [Root Action](../actions/root-action.md#declarative-flows).

## Configuration and execution

1. Select the backend with AGENT_BACKEND. An empty value selects codex.
2. Check out the default branch at depth 1 with credential persistence disabled.
3. Call the root Action with `flow_id: pr-review` and the selected literal backend. The checked-in flow materializes read-only head and diff scopes, loads the registered test-coverage subagent and checklist, and publishes only a host-validated result.

## Results

The Action host materializes exact head and diff scopes and starts the result MCP. Codex also receives the host-owned workspace MCP; Claude and CodeBuddy use native `Glob`/`Read`/`Grep` plus the result MCP. The host publishes one freshness-checked COMMENT review with validated inline findings. Stale, invalid, missing, cancelled, and timed-out results create no review. GitHub has no atomic compare-and-write API, so a narrow race between the final freshness check and the write remains. · [Runner diagnostics](../base-action/diagnostics.md#legacy-repository-review-context)
