# Hosted acceptance: multi-reviewer PR review

> **Historical status:** This page records the pre-v2 `pr-review-multi` flow. Those run URLs are not acceptance evidence for the current declarative `pr-review` graph; the final acceptance slice must record new hosted runs and artifacts.

## Controls

| Control             | Value                                                                                                                    |
| :------------------ | :----------------------------------------------------------------------------------------------------------------------- |
| Repository          | `cityofstars-UniApp/claude-code-action`                                                                                  |
| Base branch         | `codex`                                                                                                                  |
| Runtime commit      | `2d47ab15c06cc44c24a9b805205381b966e39701`                                                                               |
| Backend             | `codex`                                                                                                                  |
| Main model          | `opencode/deepseek-v4.1-flash`                                                                                           |
| Route               | Loopback Responses gateway to `opencode.ai`                                                                              |
| Diagnostic mode     | `summary`                                                                                                                |
| Explicit-command PR | [#93](https://github.com/cityofstars-UniApp/claude-code-action/pull/93), head `dab483ae951083e657e49e4d4034bcb28a95c40c` |
| Automatic-review PR | [#96](https://github.com/cityofstars-UniApp/claude-code-action/pull/96), head `691d7ef94a0493942688c12a5ebaf359c31b1b02` |

Both PRs contain the same deliberate `clampToRange()` defect and were closed without merging after acceptance.

## Matrix

| Area                            | Required evidence                                                                  | Status | Evidence                                                                                                                                                                                                                    |
| :------------------------------ | :--------------------------------------------------------------------------------- | :----- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Explicit `@agent review-pr`     | Command routes to `pr-review-multi` and completes all stages                       | Pass   | [run 48259665330](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48259665330), 3m54s                                                                                                                 |
| Automatic `pull_request.opened` | Opened PR routes to `pr-review-multi` and completes all stages                     | Pass   | [run 48261050370](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48261050370), 3m9s                                                                                                                  |
| Router                          | Selects correctness and tests from changed-file evidence                           | Pass   | Both runs recorded `roles=correctness,tests`; explicit run used repository context                                                                                                                                          |
| Specialists                     | Independent correctness and tests stages submit Result MCP findings                | Pass   | Explicit run: correctness 5/5 and tests 11/11 gateway requests returned 2xx                                                                                                                                                 |
| Judge                           | Reads normalized candidates and accepts only existing candidates                   | Pass   | [review 6256530241](https://github.com/cityofstars-UniApp/claude-code-action/pull/93#pullrequestreview-6256530241) accepted the correctness and test-gap candidates                                                         |
| Publication                     | Host publishes one `COMMENTED` review as `github-actions[bot]` at the opening head | Pass   | [review 6256635557](https://github.com/cityofstars-UniApp/claude-code-action/pull/96#pullrequestreview-6256635557), commit `691d7ef94a0493942688c12a5ebaf359c31b1b02`                                                       |
| Inline findings                 | Findings point to valid RIGHT-side diff lines                                      | Pass   | [correctness finding](https://github.com/cityofstars-UniApp/claude-code-action/pull/96#discussion_r4853641229), [test-gap finding](https://github.com/cityofstars-UniApp/claude-code-action/pull/96#discussion_r4853641244) |
| Read-only delivery              | No approval, change request, merge, branch write, or target-head movement          | Pass   | Review state is `COMMENTED`; both PRs remained draft and were closed unmerged                                                                                                                                               |
| Diagnostics and redaction       | Stage diagnostics exist and expose only sanitized route metadata                   | Pass   | Artifacts `agent-diagnostics-codex-48259665330-1` and `agent-diagnostics-codex-48261050370-1`; no credentials recorded                                                                                                      |

## Gateway routes

The explicit-command run produced 23 successful `POST /v1/responses` requests:

| Stage       | Requests | Backend / role / provider / model / host                      | Result |
| :---------- | -------: | :------------------------------------------------------------ | :----- |
| Router      |        2 | `codex / main / opencode / deepseek-v4.1-flash / opencode.ai` | 2xx    |
| Correctness |        5 | `codex / main / opencode / deepseek-v4.1-flash / opencode.ai` | 2xx    |
| Tests       |       11 | `codex / main / opencode / deepseek-v4.1-flash / opencode.ai` | 2xx    |
| Judge       |        5 | `codex / main / opencode / deepseek-v4.1-flash / opencode.ai` | 2xx    |

The automatic run produced 21 successful requests: Router 2, Correctness 6, Tests 7, and Judge 6.

## Artifact interpretation

The 2026-12-10 acceptance runs predate the Issue #99 diagnostic layout. Their archived artifacts prove the existing upload name, bounded stage evidence, and redaction behavior, but they do not contain the later `agent.json`, `summary.md` Agent line, or top-level `stages.json`.

Current runs write each stage to a random `agent-diagnostics-<random>/` directory with stable identities in `agent.json`, then write `<runner-temp>/agent-diagnostics/stages.json`. The GitHub Actions upload still contains only that diagnostics root. It does not include the per-stage Result MCP sockets, the in-memory ResultDraft, full `context/stage-results` or `context/candidates`, or the cleaned `agent-runs/<run-id>/` tree.

## Boundaries

- This proves both the automatic opened-PR and explicit `@agent review-pr` entry points for the Codex backend.
- Claude and CodeBuddy multi-reviewer hosted runs remain outside this acceptance record.
- The two smoke PRs contain an intentional production-like helper with no callers; they are not product changes and were not merged.
- The first pre-fix hosted attempts are intentionally excluded because the runtime did not yet use the proxy-aware GitHub transport or the final 15-minute specialist deadline.
