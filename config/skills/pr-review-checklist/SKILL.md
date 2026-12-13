---
name: pr-review-checklist
description: Validate pull request findings and their diff anchors before submission.
---

# Pull request review checklist

1. Confirm the concern is introduced or exposed by the changed lines rather than by pre-existing code.
2. Reproduce the reasoning against a file in the mounted head snapshot.
3. Choose a path relative to the repository root and a line present on the right side of the diff.
4. Keep one finding per defect and merge overlapping reports.
5. State the failure mode, affected behavior, and a concrete correction or test.
6. Omit a finding when the evidence is speculative or the impact is only stylistic.

Submit the summary and each validated finding as separate structured result items. Do not use the CLI's final text as the publication payload.
