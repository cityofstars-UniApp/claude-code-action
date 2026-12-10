# Issue #6 hosted acceptance

This page records the controlled GitHub-hosted acceptance for the managed `comment` and earlier single-stage `pr-review` flows. Local fixtures and skipped jobs are not counted as hosted evidence. The later multi-reviewer Codex acceptance is recorded in [Hosted acceptance: multi-reviewer PR review](hosted-acceptance-pr-review-multi.md).

## Controls

| Control                  | Value                                                                   |
| :----------------------- | :---------------------------------------------------------------------- |
| Repository               | `cityofstars-UniApp/claude-code-action`                                 |
| Base branch              | `codex`                                                                 |
| Acceptance PR            | [#90](https://github.com/cityofstars-UniApp/claude-code-action/pull/90) |
| Actor ID                 | `147187107`                                                             |
| Managed runtime pin R7   | `72b9760b632243a805129a132894abf62246d1dc`                              |
| Reusable workflow pin P' | `cb87d67788bfdca3adb9b3558772abff2b589f1c`                              |
| `AGENT_BACKEND`          | `codex`                                                                 |
| `AGENT_DIAGNOSTIC_MODE`  | `summary`                                                               |
| `AGENT_TIMEOUT_SECONDS`  | `2400`                                                                  |

## Matrix

| Area                               | Required evidence                                                                                              | Status | Evidence                                                                                                                                                                                                      |
| :--------------------------------- | :------------------------------------------------------------------------------------------------------------- | :----- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex connectivity                 | Managed Codex installs, authenticates, routes, and returns `SMOKE_OK`                                          | Pass   | [run 48064523967](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064523967), artifact `agent-diagnostics-codex-48064523967-1`                                                        |
| CodeBuddy connectivity             | Managed CodeBuddy installs, authenticates, routes, and returns `SMOKE_OK`                                      | Pass   | [run 48064543390](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064543390), artifact `agent-diagnostics-codebuddy-48064543390-1`                                                    |
| Codex subagent                     | `spawn_agent` produces a completed child and both probe markers                                                | Pass   | [full-diagnostics run 48065146894](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48065146894), host markers `CODEX_MAIN_PROBE_A` and `CODEX_SUBAGENT_PROBE_B`                         |
| Issue comment — Codex              | Issue #6 receives one host-validated Codex reply                                                               | Pass   | [run 48064616032](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064616032); [reply](https://github.com/cityofstars-UniApp/claude-code-action/issues/6#issuecomment-7517627428)      |
| Issue comment — CodeBuddy          | Issue #6 receives one host-validated CodeBuddy reply                                                           | Pass   | [run 48064683648](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064683648); [reply](https://github.com/cityofstars-UniApp/claude-code-action/issues/6#issuecomment-7517639190)      |
| Automatic PR review — Codex        | This acceptance PR receives the automatic read-only Codex review                                               | Pass   | [run 48064468283](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064468283); [review](https://github.com/cityofstars-UniApp/claude-code-action/pull/90#pullrequestreview-6240970329) |
| PR conversation mention — Codex    | An `@agent` PR conversation comment receives a host-validated PR conversation reply                            | Pass   | [run 48064778914](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064778914); [reply](https://github.com/cityofstars-UniApp/claude-code-action/pull/90#issuecomment-7517651289)       |
| Inline review-thread reply — Codex | An `@agent` reply in a review thread receives a host-validated thread reply                                    | Pass   | [run 48064951740](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064951740); [reply](https://github.com/cityofstars-UniApp/claude-code-action/pull/90#discussion_r4841091390)        |
| Reusable read-only task            | Local reusable workflow runs Codex with read-only permissions                                                  | Pass   | [run 48064831325](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48064831325), result `REUSABLE_CODEX_OK`                                                                              |
| Stale-head negative                | A model-stage head advance prevents publication                                                                | Pass   | [run 48066859784](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/48066859784): source head advanced after host start, zero `STALE_SHOULD_NOT_PUBLISH_3` bot replies                    |
| Artifact and redaction             | Diagnostics exist and no raw host-process stderr, Authorization value, npm token, or URL userinfo is persisted | Pass   | 10 diagnostic artifacts, 77 files, 10 `host.log` files; 0 raw-stderr/credential-marker matches                                                                                                                |

## Diagnostic artifacts

- `16169236420` `agent-diagnostics-codex-48064523967-1`
- `16169547364` `agent-diagnostics-codebuddy-48064543390-1`
- `16170171937` `agent-diagnostics-codex-48065146894-1`
- `16169577612` `agent-diagnostics-codex-48064616032-1`
- `16169577733` `agent-diagnostics-codebuddy-48064683648-1`
- `16169880613` `agent-diagnostics-codex-48064468283-1`
- `16170320998` `agent-diagnostics-codex-48064778914-1`
- `16169607855` `agent-diagnostics-codex-48064951740-1`
- `16170350281` `agent-diagnostics-codex-48064831325-1`
- `16169817574` `agent-diagnostics-codex-48066859784-1`

### Artifact interpretation

These runs predate Issue #99's stable diagnostic identity files. Their artifact IDs and file counts remain valid evidence for upload and redaction, but they do not demonstrate the later `agent.json` metadata, Agent line in `summary.md`, or `stages.json` index.

The current upload root is still `${{ runner.temp }}/agent-diagnostics`, and workflows retain the existing artifact names and seven-day retention. Archived diagnostics contain bounded per-Agent outputs, not the Result MCP sockets, in-memory ResultDraft, complete `context/stage-results` or `context/candidates`, or complete temporary `agent-runs/<run-id>/` trees.

## Boundaries

- Codex covers connectivity, native subagent delegation, Issue comment, automatic review, PR conversation mention, inline review-thread reply, reusable read-only task, and stale-head zero-write behavior.
- CodeBuddy covers connectivity and the Issue #6 public comment. CodeBuddy automatic opened-review cannot be produced a second time from the same `pull_request.opened` event path in this PR, so it is recorded as **not covered** rather than fabricated.
- The same-PR automatic review is Codex. Claude remains paused under Issue #84 and Issue #81 permissions are out of scope.

## Execution notes

The first two stale-head probes advanced the branch before the host fixed its source snapshot and were not counted. The third probe advanced the head only after the host process had started; no bot reply or other publication was written.
