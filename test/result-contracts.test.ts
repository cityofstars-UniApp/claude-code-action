import { describe, expect, test } from "bun:test";

import {
  COMMENT_REPLY_CONTRACT_ID,
  PR_REVIEW_REPORT_CONTRACT_ID,
  commentReplyContract,
  createDiffLineIndex,
  prReviewReportContract,
  type PrReviewReportItem,
  type PrReviewReportResult,
} from "../src/mcp/result-contracts";

describe("comment-reply@1", () => {
  test("validates one exact reply and requires it for the full result", async () => {
    const item = { kind: "reply", body: "Thanks, this is fixed." } as const;
    const validated = commentReplyContract.validateItem(item, undefined);
    const missing = await commentReplyContract.validateResult([], undefined);

    expect(COMMENT_REPLY_CONTRACT_ID).toBe("comment-reply@1");
    expect(validated).toEqual({ ok: true, value: item });
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error("expected validation failure");
    expect(missing.code).toBe("missing-result");
  });

  test("rejects extra fields, empty bodies, oversized replies, and duplicate replies", async () => {
    const oversized = commentReplyContract.validateItem(
      { kind: "reply", body: "x".repeat(65_537) },
      undefined,
    );
    const item = commentReplyContract.validateItem(
      { kind: "reply", body: " ", unexpected: true },
      undefined,
    );
    const full = await commentReplyContract.validateResult(
      [
        { kind: "reply", body: "one" },
        { kind: "reply", body: "two" },
      ],
      undefined,
    );

    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.code).toBe("invalid-item");
    expect(item.ok).toBe(false);
    if (!item.ok) {
      expect(item.code).toBe("invalid-item");
      expect(item.issues.map(({ path }) => path)).toContain("item.body");
    }
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.code).toBe("invalid-item");
  });
});

describe("pr-review-report@1", () => {
  const diffLineIndex = createDiffLineIndex({
    "src/app.ts": [
      { start: 10, end: 10 },
      { start: 12, end: 12 },
      { start: 14, end: 14 },
    ],
  });

  test("validates summary and commentable RIGHT-side findings", async () => {
    const summary = { kind: "summary", body: "Needs one fix." } as const;
    const finding = {
      kind: "finding",
      path: "src/app.ts",
      line: 12,
      body: "Handle the null case.",
    } as const;
    const item = prReviewReportContract.validateItem(finding, {
      diffLineIndex,
    });
    const full = await prReviewReportContract.validateResult(
      [summary, finding],
      { diffLineIndex },
    );

    expect(PR_REVIEW_REPORT_CONTRACT_ID).toBe("pr-review-report@1");
    expect(item).toEqual({ ok: true, value: finding });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.value.summary).toEqual(summary);
      expect(full.value.findings).toEqual([finding]);
    }
  });

  test("rejects missing paths, non-RIGHT lines, and unsafe paths", () => {
    const cases = [
      { kind: "finding", path: "src/missing.ts", line: 1, body: "x" },
      { kind: "finding", path: "src/app.ts", line: 11, body: "x" },
      { kind: "finding", path: "../secret", line: 10, body: "x" },
      { kind: "finding", path: "/etc/passwd", line: 10, body: "x" },
    ];

    for (const value of cases) {
      const result = prReviewReportContract.validateItem(value, {
        diffLineIndex,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid-item");
    }
  });

  test("preserves the exact path and line validation issue contracts", () => {
    const unknownPath = prReviewReportContract.validateItem(
      { kind: "finding", path: "src/missing.ts", line: 10, body: "x" },
      { diffLineIndex },
    );
    expect(unknownPath).toEqual({
      ok: false,
      code: "invalid-item",
      message: "The review finding is not valid.",
      issues: [
        {
          path: "item.path",
          message: "the finding path is not present in the review diff",
        },
      ],
    });

    for (const [line, message] of [
      [11, "the finding line is not a RIGHT-side line in the review diff"],
      [15, "the finding line is not a RIGHT-side line in the review diff"],
      [0, "expected a positive safe integer"],
    ] as const) {
      const invalidLine = prReviewReportContract.validateItem(
        { kind: "finding", path: "src/app.ts", line, body: "x" },
        { diffLineIndex },
      );
      expect(invalidLine).toEqual({
        ok: false,
        code: "invalid-item",
        message: "The review finding is not valid.",
        issues: [{ path: "item.line", message }],
      });
    }
  });
  test("requires exactly one summary and accepts zero findings", async () => {
    const summary = { kind: "summary", body: "No findings." } as const;
    const missing = await prReviewReportContract.validateResult([], {});
    const valid = await prReviewReportContract.validateResult([summary], {});

    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("missing-result");
    expect(valid.ok).toBe(true);
    if (valid.ok) expect(valid.value.findings).toEqual([]);
  });

  test("full validation carries typed summary and findings", async () => {
    const items: readonly PrReviewReportItem[] = [
      { kind: "summary", body: "Summary" },
      { kind: "finding", path: "src/app.ts", line: 10, body: "Finding" },
    ];
    const result = await prReviewReportContract.validateResult(items, {});
    expect(result.ok).toBe(true);
    if (result.ok) {
      const value: PrReviewReportResult = result.value;
      expect(value.findings).toHaveLength(1);
    }
  });
});
test("enforces publisher limits before finalization", async () => {
  const diffLineIndex = createDiffLineIndex({
    "src/app.ts": [{ start: 10, end: 12 }],
  });
  const sanitizedEmpty = prReviewReportContract.validateItem(
    { kind: "summary", body: "<!-- hidden -->" },
    {},
  );
  const oversizedSummary = prReviewReportContract.validateItem(
    { kind: "summary", body: "x".repeat(16_001) },
    {},
  );
  const oversizedFinding = prReviewReportContract.validateItem(
    {
      kind: "finding",
      path: "src/app.ts",
      line: 10,
      body: "x".repeat(8_001),
    },
    { diffLineIndex },
  );
  const findings = Array.from({ length: 26 }, (_, index) => ({
    kind: "finding" as const,
    path: "src/app.ts",
    line: 10,
    body: `finding ${index}`,
  }));
  const tooMany = await prReviewReportContract.validateResult(
    [{ kind: "summary", body: "summary" }, ...findings],
    { diffLineIndex },
  );
  const aggregate = await prReviewReportContract.validateResult(
    [
      { kind: "summary", body: "x".repeat(16_000) },
      ...Array.from({ length: 15 }, (_, index) => ({
        kind: "finding" as const,
        path: "src/app.ts",
        line: 10,
        body: `${index}`.padEnd(3_000, "x"),
      })),
    ],
    { diffLineIndex },
  );

  expect(sanitizedEmpty.ok).toBe(false);
  if (!sanitizedEmpty.ok) expect(sanitizedEmpty.code).toBe("invalid-item");
  expect(oversizedSummary.ok).toBe(false);
  if (!oversizedSummary.ok) expect(oversizedSummary.code).toBe("invalid-item");
  expect(oversizedFinding.ok).toBe(false);
  if (!oversizedFinding.ok) expect(oversizedFinding.code).toBe("invalid-item");
  expect(tooMany.ok).toBe(false);
  if (!tooMany.ok) expect(tooMany.code).toBe("invalid-item");
  expect(aggregate.ok).toBe(false);
  if (!aggregate.ok) expect(aggregate.code).toBe("invalid-item");
});
