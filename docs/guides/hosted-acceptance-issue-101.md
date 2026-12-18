# Hosted acceptance: Issue #101 declarative workflows

> Historical evidence from before the current backend contract. See [the current backend index](../base-action/backend/README.md) for supported execution paths.

> Historical acceptance. The automatic review samples below predate the current [Issue #153](https://github.com/cityofstars-UniApp/claude-code-action/issues/153) requirement for successful `CI All` tied to the initial PR opening. See [the current review workflow](../workflows/pr-review-multi.md).

This page records Issue #101 acceptance evidence. It distinguishes GitHub-hosted Codex and CodeBuddy evidence, real WSL CodeBuddy evidence, and unit-only Claude coverage. Local fixtures and skipped jobs are not presented as hosted runs.

## Accepted baseline

| Control                   | Value                                                                 |
| :------------------------ | :-------------------------------------------------------------------- |
| Repository                | `cityofstars-UniApp/claude-code-action`                               |
| Base branch               | `codex`                                                               |
| Runtime merge             | PR #121, `0e699b0530b3892ea3eac2c9058ee648393a58ed`                   |
| Final reusable caller pin | PR #125 merge, `58ef293971cb9dfc72174b8296c1deef4cd21e52`             |
| Final review baseline     | PR #126 merge, `57dd4bf022f868fbd13cfbc9c7eefe3961f86275`             |
| Hosted backend            | Codex and CodeBuddy, using the repository's configured routes         |
| CodeBuddy hosted review   | PR #129 explicit review at `0ebc24a5f3b9641149745ab3b673289b6eeaf4fa` |
| Managed Linux acceptance  | CodeBuddy CLI `2.188.1`, native model `deepseek-v4.1-flash`           |
| Claude boundary           | Unit/integration coverage only; no hosted Claude claim for Issue #101 |
| Artifact retention        | Seven days, matching the workflow upload contract                     |

## Acceptance matrix

| Area                             | Required evidence                                                                                                                                          | Status           | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| :------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automatic opened review          | `pull_request.opened` completes Router, selected specialists, Normalize, Judge, compiler, and publication                                                  | Pass             | Temporary PR [#123](https://github.com/cityofstars-UniApp/claude-code-action/pull/123), [run 49001539446](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49001539446), [review 6314391447](https://github.com/cityofstars-UniApp/claude-code-action/pull/123#pullrequestreview-6314391447), success at `5c03f8e99194a817b593c87f3605e1e9bb856002`                                                                                                                                                                                                          |
| Opened-review publication        | One host-owned `COMMENTED` review at the opening head, with legal inline findings and the intentional defect identified                                    | Pass             | Four inline comments; review 6314391447 reports the intentional one-line off-by-one defect. No approval, change request, merge, commit, or branch write.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Explicit `@agent review-pr`      | A leading PR conversation command routes to the declarative `pr-review` graph and publishes successfully                                                   | Pass             | PR [#125](https://github.com/cityofstars-UniApp/claude-code-action/pull/125), [run 49019747905](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49019747905), [trigger comment 7658864733](https://github.com/cityofstars-UniApp/claude-code-action/pull/125#issuecomment-7658864733), [review 6315238729](https://github.com/cityofstars-UniApp/claude-code-action/pull/125#pullrequestreview-6315238729), success                                                                                                                                         |
| Ordinary declarative comment     | A leading `@agent hello` PR comment routes to the declarative `comment` graph, completes read-only head inspection, and publishes one validated bot reply  | Pass             | PR [#128](https://github.com/cityofstars-UniApp/claude-code-action/pull/128), [trigger comment 7661189765](https://github.com/cityofstars-UniApp/claude-code-action/pull/128#issuecomment-7661189765), [run 49034814124](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49034814124), [bot reply 7661210770](https://github.com/cityofstars-UniApp/claude-code-action/pull/128#issuecomment-7661210770), success; diagnostics artifact ID `16642686115` / `agent-diagnostics-codex-49034814124-1`; firewall artifact ID `16642099860`; expires 2026-12-19. |
| Final no-finding review          | The full graph can finish with an empty accepted set and publish a formal summary review                                                                   | Pass             | PR [#126](https://github.com/cityofstars-UniApp/claude-code-action/pull/126), [run 49024216126](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49024216126), [review 6315342932](https://github.com/cityofstars-UniApp/claude-code-action/pull/126#pullrequestreview-6315342932), success at `6f7cb400024225590f276334e7fe81c52f8cb60e`                                                                                                                                                                                                                    |
| Hosted idempotent replay         | Re-delivery reuses the existing review marker and performs no second write                                                                                 | Pass             | Temporary PR [#127](https://github.com/cityofstars-UniApp/claude-code-action/pull/127), run 49025315721 attempt 2: `publish-review/publication.json` reports `status="existing"` and `createAttempts=0`; review 6315408120 is unchanged and the GitHub review count remains exactly one.                                                                                                                                                                                                                                                                                          |
| Hosted stale-head zero write     | A queued event for an older head fails before model execution, with no new review or branch write                                                          | Pass             | PR #127 run 49025315721 attempt 3 failed before model execution with `PR agent review: The queued event refers to an older pull request head or base; prepare it again.` The head remained `7e2c9db5a4c187dfb56fa7a413cb0fc8824ad9a3`, the review count stayed one, and no review or branch write occurred.                                                                                                                                                                                                                                                                       |
| Diagnostics and redaction        | Bounded artifacts retain workflow, node, route, control-plane, and publication evidence without credentials, headers, prompts, or response bodies          | Pass             | PR #123 artifact `agent-diagnostics-codex-49001539446-1` (ID `16629219496`) is complete with 699 redactions and no credential-pattern matches. It also records publication and the successful terminal stages.                                                                                                                                                                                                                                                                                                                                                                    |
| CodeBuddy hosted explicit review | A CodeBuddy-managed explicit `@agent review-pr` run completes every selected review stage and publishes one `COMMENTED` review with a legal inline finding | Pass             | PR [#129](https://github.com/cityofstars-UniApp/claude-code-action/pull/129), [trigger comment 7679222017](https://github.com/cityofstars-UniApp/claude-code-action/pull/129#issuecomment-7679222017), [run 49155894125](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49155894125), [review 6321992598](https://github.com/cityofstars-UniApp/claude-code-action/pull/129#pullrequestreview-6321992598), artifact `agent-diagnostics-codebuddy-49155894125-1`, success at `0ebc24a5f3b9641149745ab3b673289b6eeaf4fa`.                                    |
| Real CodeBuddy Linux execution   | Production `runWorkflowEntrypoint` reaches every review stage through real CodeBuddy CLI, install, Bubblewrap, and Result MCP                              | Pass in WSL      | `test/codebuddy-wsl-acceptance.test.ts`: 1 pass, 0 fail, 175 assertions, 555.57 seconds. Router, selected specialists, Normalize, Judge, compiler, and publisher all succeeded with at least one controlled finding reaching publication.                                                                                                                                                                                                                                                                                                                                         |
| CodeBuddy credential isolation   | Only the selected backend's required values enter the managed CLI; Git/GitHub workflow credentials and other backend keys are absent                       | Pass in WSL      | The harness injects sentinels for `GITHUB_TOKEN`, `DEFAULT_WORKFLOW_TOKEN`, Codex role keys, and Claude role keys, then asserts none enter the isolated Agent environments. The selected CodeBuddy runtime values remain host-provided.                                                                                                                                                                                                                                                                                                                                           |
| CodeBuddy snapshot immutability  | All snapshot mounts are read-only and the snapshot fingerprint and modes remain unchanged                                                                  | Pass in WSL      | Every attempt uses read-only `head`, `base`, `diff`, or `context` mounts. The harness compares contents before and after execution, verifies the source file remains `0444`, and the fake publication path has no branch or commit operation.                                                                                                                                                                                                                                                                                                                                     |
| Claude acceptance boundary       | Claude unit/integration behavior remains covered without a hosted acceptance claim                                                                         | Unit/integration | Claude role routing and managed adapter contracts are exercised by deterministic tests. No Issue #101 hosted Claude review run is claimed.                                                                                                                                                                                                                                                                                                                                                                                                                                        |

There are no pending acceptance rows in this matrix.

## Hosted review details

### Opened review: PR #123

The repository opened a temporary one-line defect PR to exercise `pull_request.opened`. [Run 49001539446](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49001539446) completed all stages and published one formal `COMMENTED` review at head `5c03f8e99194a817b593c87f3605e1e9bb856002`. The review has four inline comments and identifies the intentional off-by-one defect. The PR was closed without merge after acceptance.

### Explicit command: PR #125

Trigger comment `7658864733` contained the approved `@agent review-pr` command. [Run 49019747905](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49019747905) completed and published [review 6315238729](https://github.com/cityofstars-UniApp/claude-code-action/pull/125#pullrequestreview-6315238729). This proves the live trigger router, declarative review graph, Result MCP lifecycle, and host publication path for the explicit command.

### CodeBuddy explicit command: PR #129

Trigger comment `7679222017` contained `@agent review-pr`. [Run 49155894125](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49155894125) selected CodeBuddy; the Claude and Codex steps were skipped and `Run CodeBuddy` succeeded. The full v2 graph ran Router, four selected specialists, Normalize, Judge, compiler, and publisher with backend `codebuddy` and model `deepseek-v4.1-flash`. It published [review 6321992598](https://github.com/cityofstars-UniApp/claude-code-action/pull/129#pullrequestreview-6321992598) as `COMMENTED` at head `0ebc24a5f3b9641149745ab3b673289b6eeaf4fa`, with one valid RIGHT-side inline finding. The diagnostics summary reports 1,777 redactions, `Result MCP: finalize=14`, and a complete artifact; the publication receipt records one create attempt and a host-owned marker. A credential-pattern scan of the downloaded artifact found no GitHub, Anthropic, AWS, Slack, private-key, workflow-key, or authorization-header matches.

### Ordinary comment flow: PR #128

[Trigger comment 7661189765](https://github.com/cityofstars-UniApp/claude-code-action/pull/128#issuecomment-7661189765) used the declarative ordinary `@agent hello` path. [Run 49034814124](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49034814124) succeeded and published [bot reply 7661210770](https://github.com/cityofstars-UniApp/claude-code-action/pull/128#issuecomment-7661210770). Diagnostics artifact ID `16642686115` is `agent-diagnostics-codex-49034814124-1`; firewall artifact ID `16642099860`; both expire 2026-12-19.

### Final no-finding review: PR #126

[Run 49024216126](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49024216126) completed the full graph and published [review 6315342932](https://github.com/cityofstars-UniApp/claude-code-action/pull/126#pullrequestreview-6315342932) at head `6f7cb400024225590f276334e7fe81c52f8cb60e`. The accepted finding set was empty, so this is not claimed as an inline-finding run. It proves the summary-only publication path and final all-green review behavior.

## Idempotency and stale-head evidence

PR #127 provided the controlled replay and stale-head probe. Its initial head was `d1d41a21ec0b3724ad5b58922436021d1159acf7`.

1. Run 49025315721 attempt 1 succeeded and published exactly one `COMMENTED` review, review `6315408120`. The accepted finding set was empty, so no inline finding is claimed for this PR.
2. The same run re-delivered in attempt 2. Artifact `agent-diagnostics-codex-49025315721-2` records `status="existing"` and `createAttempts=0` in `publish-review/publication.json`. The review ID remained `6315408120` and GitHub still contained exactly one review. `PUBLICATION_PAYLOAD_CHANGED` is expected: the model-produced report digest changed across reruns while the trigger and head marker identity stayed fixed.
3. The branch head advanced to `7e2c9db5a4c187dfb56fa7a413cb0fc8824ad9a3`. Attempt 3 failed before model execution with the exact log line `PR agent review: The queued event refers to an older pull request head or base; prepare it again.` The head did not move, the review count stayed at one, and no new review or branch write occurred.

PR #127 was closed without merge. Its remote and local branches and worktree were deleted; the run and review records remain audit evidence.

## Diagnostics inventory

| Run                                | Agent diagnostics                                                                                                  | Firewall artifact                                                                                           |
| :--------------------------------- | :----------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| PR #123, run 49001539446           | ID `16629219496`, `agent-diagnostics-codex-49001539446-1`, 42,293 bytes                                            | ID `16628714914`                                                                                            |
| PR #125, run 49019747905           | ID `16636144931`, `agent-diagnostics-codex-49019747905-1`, 38,093 bytes                                            | ID `16637236405`                                                                                            |
| PR #126, run 49024216126           | ID `16637204453`, `agent-diagnostics-codex-49024216126-1`, 22,018 bytes                                            | ID `16637044613`                                                                                            |
| PR #127, run 49025315721 attempt 2 | `agent-diagnostics-codex-49025315721-2`; publication output records `existing` and zero create attempts            | [Run attempt](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/49025315721/attempts/2) |
| PR #128, run 49034814124           | ID `16642686115`, `agent-diagnostics-codex-49034814124-1`                                                          | ID `16642099860`, expires 2026-12-19                                                                        |
| PR #129, run 49155894125           | ID `16694644587`, `agent-diagnostics-codebuddy-49155894125-1`, 211,130 bytes, 1,777 redactions, expires 2026-12-20 | ID `16694963414`                                                                                            |

Known artifact downloads use `https://api.github.com/repos/cityofstars-UniApp/claude-code-action/actions/artifacts/<ID>/zip`. Artifacts are subject to the repository's seven-day retention policy.

The diagnostic summary, stages, node metadata, Result MCP control-plane events, and publication receipt are designed to omit item bodies, prompts, headers, questions, responses, and credentials. The acceptance artifact tree was complete and the redaction pass reported no credential-pattern matches.

## CodeBuddy acceptance

### GitHub-hosted explicit review

The run in the matrix above is authoritative for CodeBuddy GitHub publication. Its artifact records backend `codebuddy`, model `deepseek-v4.1-flash`, `runtime=linux-bubblewrap`, `workflowVersion=2`, all selected agent nodes succeeded, three unselected specialists were skipped by `when`, and publication status `published`.

### WSL real-model harness

The opt-in harness is [test/codebuddy-wsl-acceptance.test.ts](../../test/codebuddy-wsl-acceptance.test.ts). It is skipped by default and runs only when `RUN_REAL_CODEBUDDY_ACCEPTANCE=1` on Linux. The WSL run used `REQUIRE_LINUX_ISOLATION=1`, `CODEBUDDY_INTERNET_ENVIRONMENT=internal`, and the existing user-level `CODEBUDDY_API_KEY` passed in-process. The key was never printed or committed.

The final run produced:

```text
1 pass
0 fail
175 expect() calls
555.57s
```

The harness drives production `runWorkflowEntrypoint` and `runManagedAgent` boundaries with a controlled local snapshot and fake GitHub publication/lock. It wraps the real `spawnIsolatedCli` implementation while preserving live CodeBuddy execution, records the environment passed to each spawn, and verifies CodeBuddy CLI `2.188.1`, native model `deepseek-v4.1-flash`, run-level route evidence, successful real model output from every selected Agent stage, at least one controlled finding through Judge/compiler/publication, a snapshot fingerprint captured before the run and unchanged afterward, and absence of GitHub, default workflow, Codex, Claude, CodeBuddy auth/config, and other unrelated credentials from every recorded spawn environment.

## Scope boundaries

- GitHub-hosted acceptance covers the Codex-managed ordinary comment, automatic opened review, and explicit review paths, plus one CodeBuddy-managed explicit `@agent review-pr` publication. CodeBuddy automatic opened review is not repeated because opened and explicit commands converge on the same server-owned `pr-review` graph; Codex proves the opened trigger path and the CodeBuddy run proves hosted backend execution and publication.
- Claude has no hosted acceptance claim in this record; its coverage remains unit/integration focused.
- PRs #123 and #127 were temporary probes closed without merge. PR #125 provides the final reusable caller pin, and PR #126 provides the final-review baseline.
- GitHub review and artifact records are authoritative for hosted facts. This page does not infer success from local fixtures or skipped tests.
- The later CI-success gate and workflow_run trigger acceptance is recorded separately in [Hosted acceptance: Issue #16](hosted-acceptance-issue-16.md).
