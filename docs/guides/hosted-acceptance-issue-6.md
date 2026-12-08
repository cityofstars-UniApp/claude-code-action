# Issue #6 hosted acceptance

This page records the controlled GitHub-hosted acceptance for the current managed `comment` and `pr-review` flows. Local fixtures and skipped jobs are not counted as hosted evidence.

## Matrix

| Area                               | Required evidence                                                                                                | Status  | Evidence |
| :--------------------------------- | :--------------------------------------------------------------------------------------------------------------- | :------ | :------- |
| Codex connectivity                 | Managed Codex installs, authenticates, routes, and returns `SMOKE_OK`                                            | Pending | —        |
| CodeBuddy connectivity             | Managed CodeBuddy installs, authenticates, routes, and returns `SMOKE_OK`                                        | Pending | —        |
| Codex subagent                     | `spawn_agent` produces a completed child and both probe markers                                                  | Pending | —        |
| Issue comment — Codex              | Issue #6 receives one host-validated Codex reply                                                                 | Pending | —        |
| Issue comment — CodeBuddy          | Issue #6 receives one host-validated CodeBuddy reply                                                             | Pending | —        |
| Automatic PR review — Codex        | This acceptance PR receives the automatic read-only Codex review                                                 | Pending | —        |
| PR conversation mention — Codex    | An `@agent` PR conversation comment receives a host-validated inline reply                                       | Pending | —        |
| Inline review-thread reply — Codex | An `@agent` reply in a review thread receives a host-validated thread reply when the workflow supports the event | Pending | —        |
| Reusable read-only task            | Local reusable workflow runs the selected backend with read-only permissions                                     | Pending | —        |
| Stale-head negative                | Same-SHA rerun after a model-stage head advance is `skipped-stale` or performs zero writes                       | Pending | —        |
| Artifact and redaction             | Diagnostic artifact exists; no raw host-process stderr or credential sentinel is persisted                       | Pending | —        |

## Boundaries

- Codex covers connectivity, native subagent delegation, Issue comment, automatic review, PR conversation mention, inline review-thread reply, and reusable read-only task.
- CodeBuddy covers connectivity, the Issue #6 public comment, and reusable connectivity if the same workflow path supports it without mutating the Codex automatic-review run.
- CodeBuddy automatic opened-review is not expected to run twice in one PR workflow; if a real same-PR event cannot be produced, record it as not covered rather than fabricating evidence.
- Claude remains paused under Issue #84. Issue #81 permissions are out of scope.
