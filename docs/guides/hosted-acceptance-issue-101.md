# Issue #101 hosted acceptance

> **Status: PENDING.** This page defines the final acceptance matrix. No hosted run, artifact, review, or receipt is accepted until the controller records its actual URL and inspection result here. Local fixtures and prior pre-v2 runs are not substitutes.

## Controlled fixture

The acceptance PR adds [`test/fixtures/pr-review-acceptance.ts`](../../test/fixtures/pr-review-acceptance.ts). Its only purposeful defect is that `average([])` divides by zero. The final evidence update must demonstrate that the review path identifies this boundary without repairing it in this PR.

## Controls

| Control                     | Value                                                          |
| :-------------------------- | :------------------------------------------------------------- |
| Repository                  | `cityofstars-UniApp/claude-code-action`                        |
| Base branch                 | `codex`                                                        |
| Acceptance PR               | PENDING                                                        |
| Final caller pin            | PENDING at evidence time                                       |
| Internal Action runtime pin | `2446890604425b151fe1c112f77602dd54af2735`                     |
| Automatic trigger           | `pull_request.opened`                                          |
| Explicit trigger            | PR conversation comment beginning `@agent review-pr`           |
| Diagnostics modes           | `summary` and controlled `full` artifact inspection            |
| Publication contract        | One host-owned `COMMENT` review per trigger/head, never writes |

## Acceptance matrix

| Area                            | Required evidence                                                                  | Status  | Evidence |
| :------------------------------ | :--------------------------------------------------------------------------------- | :------ | :------- |
| Automatic opened review         | Run URL, pipeline conclusion, one formal `COMMENT` review on the expected head     | PENDING |          |
| Explicit `@agent review-pr`     | Run URL and one formal `COMMENT` review for the comment-triggered head             | PENDING |          |
| Boundary-defect detection       | Published review identifies the empty-array division boundary                      | PENDING |          |
| Publication receipt/idempotency | Receipt status is `published`; duplicate delivery converges to `existing`          | PENDING |          |
| Stale head / zero write         | Head mismatch produces `skipped-stale` and no review/comment write                 | PENDING |          |
| Diagnostics and redaction       | Artifact exists, summary/full files are bounded, and no secret/body leakage occurs | PENDING |          |
| No-write assertion              | Acceptance PR head and branch are unchanged after review/publication               | PENDING |          |
| CodeBuddy multi-review          | Real CodeBuddy multi-review evidence from WSL or hosted execution                  | PENDING |          |
| Claude coverage                 | Unit-only coverage is recorded without claiming hosted acceptance                  | PENDING |          |

## Required hosted evidence

The final evidence commit must replace every `PENDING` cell with actual evidence from the controller. Each row must identify the run URL, relevant artifact name or receipt, expected observation, and zero-write assertion. Do not infer success from a local test, a skipped job, an empty artifact, or a previous runtime revision.

## Acceptance boundary

This page is complete only when every required row has accepted evidence and the final PR remains merge-ready with `Fixes #101`. Until then, the page and PR remain pending.
