# Issue #6 hosted acceptance

This page records the controlled GitHub-hosted acceptance for the current managed `comment` and `pr-review` flows. Local fixtures and skipped jobs are not counted as hosted evidence.

## Matrix

| Area                               | Required evidence                                                                          | Status  | Evidence                                                                                                                                                                                                      |
| :--------------------------------- | :----------------------------------------------------------------------------------------- | :------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex connectivity                 | Managed Codex installs, authenticates, routes, and returns `SMOKE_OK`                      | Pass    | [run 48064523967](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064523967)                                                                                                          |
| CodeBuddy connectivity             | Managed CodeBuddy installs, authenticates, routes, and returns `SMOKE_OK`                  | Pass    | [run 48064543390](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064543390)                                                                                                          |
| Codex subagent                     | `spawn_agent` produces a completed child and both probe markers                            | Pass    | [full-diagnostics run 48065146894](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48065146894)                                                                                         |
| Issue comment — Codex              | Issue #6 receives one host-validated Codex reply                                           | Pass    | [run 48064616032](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064616032); [reply](https://github.com/cityofstars-UniApp/claude-code-action/issues/6#issuecomment-7517627428)      |
| Issue comment — CodeBuddy          | Issue #6 receives one host-validated CodeBuddy reply                                       | Pass    | [run 48064683648](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064683648); [reply](https://github.com/cityofstars-UniApp/claude-code-action/issues/6#issuecomment-7517639190)      |
| Automatic PR review — Codex        | This acceptance PR receives the automatic read-only Codex review                           | Pass    | [run 48064468283](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064468283); [review](https://github.com/cityofstars-UniApp/claude-code-action/pull/90#pullrequestreview-6240908889) |
| PR conversation mention — Codex    | An `@agent` PR conversation comment receives a host-validated PR conversation reply        | Pass    | [run 48064778914](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064778914); [reply](https://github.com/cityofstars-UniApp/claude-code-action/pull/90#issuecomment-7517651289)       |
| Inline review-thread reply — Codex | An `@agent` reply in a review thread receives a host-validated thread reply                | Pass    | [run 48064951740](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064951740); [reply](https://github.com/cityofstars-UniApp/claude-code-action/pull/90#discussion_r4841091390)        |
| Reusable read-only task            | Local reusable workflow runs the selected backend with read-only permissions               | Pass    | [run 48064831325](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064831325)                                                                                                          |
| Stale-head negative                | Same-SHA rerun after a model-stage head advance is `skipped-stale` or performs zero writes | Pending | —                                                                                                                                                                                                             |
| Artifact and redaction             | Diagnostic artifact exists; no raw host-process stderr or credential sentinel is persisted | Pending | —                                                                                                                                                                                                             |

## Boundaries

- Codex covers connectivity, native subagent delegation, Issue comment, automatic review, PR conversation mention, inline review-thread reply, and reusable read-only task.
- CodeBuddy covers connectivity and the Issue #6 public comment. CodeBuddy automatic opened-review cannot be produced a second time in the same PR event path; it is recorded as not covered by this acceptance PR rather than fabricated.
- The same-PR automatic review is Codex; Claude remains paused under Issue #84. Issue #81 permissions are out of scope.

## Execution notes

The first two stale-head probes advanced the branch before the host fixed its source snapshot and were not counted as negative evidence. This run advances the head only after the Codex host process has started.
