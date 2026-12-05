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

| Job      | Runner                  | Needs | Declared permissions                           | Condition / reusable call                                                |
| -------- | ----------------------- | ----- | ---------------------------------------------- | ------------------------------------------------------------------------ |
| `review` | `ubuntu-24.04-firewall` | —     | `contents`: `read`<br>`pull-requests`: `write` | if: `github.event.pull_request.head.repo.full_name == github.repository` |

**Action calls**

| Job / step                              | Action reference                                                                 | Declared condition                                     |
| --------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `review` / Checkout the default branch  | `actions/checkout@v6`                                                            | —                                                      |
| `review` / `claude`<br>Run Claude Code  | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `steps.select.outputs.backend == 'claude'`             |
| `review` / `codex`<br>Run Codex         | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `steps.select.outputs.backend == 'codex'`              |
| `review` / `codebuddy`<br>Run CodeBuddy | `cityofstars-UniApp/claude-code-action@d3198dd13c92199165fd55b01be79868d38d241d` | `steps.select.outputs.backend == 'codebuddy'`          |
| `review` / Upload agent diagnostics     | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02`               | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

The job-level condition restricts automatic review to same-repository pull requests. The runner uses the enforced egress policy in [`.github/egress-firewall.yaml`](../../.github/egress-firewall.yaml).

## Configuration and execution

1. Select the backend with the repository variable `AGENT_BACKEND`. An empty value selects `codex`. The selector accepts `claude`, `codex`, and `codebuddy`.
2. Check out the default branch at depth 1 with credential persistence disabled.
3. Call the fork's root Action at the pinned full commit shown in the generated job table, with the selected literal backend, `managed_pr: review`, and `managed_cli: "true"`. The Action builds the review prompt from the event and PR data. Leave `prompt` empty. [Backend configuration](claude.md#settings-and-action-calls)

## Results

The CLI starts in an isolated empty workspace. The Action host validates the report and publishes the summary and eligible inline findings with the job token. Comments appear as `github-actions[bot]`. A hardened hosted Codex run published one COMMENT review with an inline finding at the opening head. A stale-head run created no review and recorded `status: stale`, phase `publish`, and the rejection reason in `publication.json`. GitHub has no atomic compare-and-write API, so the host performs an immediate pre-write head check; a narrow race between that check and the write remains best-effort. Claude PR publication remains pending. [Managed PR modes](../actions/root-action.md#managed-pr-modes)
