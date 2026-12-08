import { describe, expect, test } from "bun:test";

import {
  COMMENT_REPLY_CONTRACT_ID,
  PR_REVIEW_REPORT_CONTRACT_ID,
  commentReplyContract,
  parseLegacyPrReviewReport,
  prReviewReportContract,
  type PrReviewReportItem,
  type PrReviewReportResult,
} from "../src/mcp/result-contracts";
import { buildReviewDiffContext } from "../src/flows/review-diff-context";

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
      expect(item.issues.length).toBeGreaterThan(0);
    }
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.code).toBe("invalid-item");
  });
});

describe("pr-review-report@1", () => {
  const diffContext = buildReviewDiffContext({
    "src/app.ts": [{ start: 1, end: 3 }],
  });

  test("validates summary and finding items", async () => {
    const summary = { kind: "summary", body: "Needs one fix." } as const;
    const finding = {
      kind: "finding",
      path: "src/app.ts",
      line: 2,
      body: "Handle the null case.",
    } as const;
    const item = prReviewReportContract.validateItem(finding, diffContext);
    const full = await prReviewReportContract.validateResult(
      [summary, finding],
      diffContext,
    );

    expect(PR_REVIEW_REPORT_CONTRACT_ID).toBe("pr-review-report@1");
    expect(item).toEqual({ ok: true, value: finding });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.value.summary).toEqual(summary);
      expect(full.value.findings).toEqual([finding]);
    }
  });

  test("rejects missing and unsafe repository paths", () => {
    const cases = [
      { kind: "finding", path: "", line: 1, body: "x" },
      { kind: "finding", path: "../secret", line: 10, body: "x" },
      { kind: "finding", path: "/etc/passwd", line: 10, body: "x" },
    ];

    for (const value of cases) {
      const result = prReviewReportContract.validateItem(value, undefined);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid-item");
    }

    expect(
      prReviewReportContract.validateItem(
        { kind: "finding", path: "src/not-in-diff.ts", line: 999, body: "x" },
        undefined,
      ),
    ).toEqual({
      ok: true,
      value: {
        kind: "finding",
        path: "src/not-in-diff.ts",
        line: 999,
        body: "x",
      },
    });
  });

  test("rejects a finding line outside the supplied review diff", () => {
    const finding = prReviewReportContract.validateItem(
      { kind: "finding", path: "src/app.ts", line: 4, body: "x" },
      diffContext,
    );

    expect(finding).toEqual({
      ok: false,
      code: "invalid-item",
      message: "The review finding is not valid.",
      issues: [
        {
          path: "item.line",
          message:
            "the finding line is not a RIGHT-side line in the review diff",
        },
      ],
    });
  });

  test("preserves the positive safe integer line validator", () => {
    const invalidLine = prReviewReportContract.validateItem(
      { kind: "finding", path: "src/app.ts", line: 0, body: "x" },
      undefined,
    );
    expect(invalidLine).toEqual({
      ok: false,
      code: "invalid-item",
      message: "The review item is not valid.",
      issues: [
        { path: "item.line", message: "expected a positive safe integer" },
      ],
    });
  });
  test("requires exactly one summary and accepts zero findings", async () => {
    const summary = { kind: "summary", body: "No findings." } as const;
    const missing = await prReviewReportContract.validateResult([], undefined);
    const valid = await prReviewReportContract.validateResult(
      [summary],
      undefined,
    );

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
    const result = await prReviewReportContract.validateResult(
      items,
      undefined,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const value: PrReviewReportResult = result.value;
      expect(value.findings).toHaveLength(1);
    }
  });
});
test("enforces publisher limits before finalization", async () => {
  const sanitizedEmpty = prReviewReportContract.validateItem(
    { kind: "summary", body: "<!-- hidden -->" },
    undefined,
  );
  const oversizedSummary = prReviewReportContract.validateItem(
    { kind: "summary", body: "x".repeat(16_001) },
    undefined,
  );
  const oversizedFinding = prReviewReportContract.validateItem(
    {
      kind: "finding",
      path: "src/app.ts",
      line: 10,
      body: "x".repeat(8_001),
    },
    undefined,
  );
  const findings = Array.from({ length: 26 }, (_, index) => ({
    kind: "finding" as const,
    path: "src/app.ts",
    line: 10,
    body: `finding ${index}`,
  }));
  const tooMany = await prReviewReportContract.validateResult(
    [{ kind: "summary", body: "summary" }, ...findings],
    undefined,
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
    undefined,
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

test("descriptors are derived from the same item schemas used by validators", () => {
  const cases = [
    {
      contract: commentReplyContract,
      item: { kind: "reply", body: "reply" },
    },
    {
      contract: prReviewReportContract,
      item: { kind: "summary", body: "summary" },
    },
    {
      contract: prReviewReportContract,
      item: {
        kind: "finding",
        path: "src/app.ts",
        line: 1,
        body: "finding",
      },
    },
  ] as const;

  for (const { contract, item } of cases) {
    expect(contract.schema.safeParse(item).success).toBe(true);
    expect(contract.descriptor.id).toBe(contract.id);
    const kind = contract.descriptor.itemKinds.find(
      (descriptor) => descriptor.kind === item.kind,
    );
    expect(kind?.fields).toEqual(
      Object.keys(item).filter((field) => field !== "kind"),
    );
  }
});

test("legacy final text delegates field and aggregate limits to the same contract", async () => {
  const report = {
    summary: "Summary with canonical limits.",
    findings: [{ path: "src/app.ts", line: 10, body: "One finding." }],
  };
  const legacy = await parseLegacyPrReviewReport(
    JSON.stringify(report, null, 2),
  );
  const finding = report.findings[0]!;
  const managedItems = [
    { kind: "summary", body: report.summary },
    { kind: "finding", ...finding },
  ] as const;
  const managed = await prReviewReportContract.validateResult(
    managedItems,
    undefined,
  );

  expect(legacy.ok).toBe(true);
  expect(managed.ok).toBe(true);
  if (legacy.ok && managed.ok) {
    expect(legacy.value).toEqual(managed.value);
  }
});

test("legacy final text keeps a bounded raw JSON transport size", async () => {
  const result = await parseLegacyPrReviewReport("x".repeat(100_001));

  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe("invalid-item");
    expect(result.message).toBe("The final review report is too large.");
  }
});

test("legacy final text rejects a root-level extra field", async () => {
  const result = await parseLegacyPrReviewReport(
    JSON.stringify({
      summary: "Summary",
      findings: [],
      unexpected: true,
    }),
  );

  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe("invalid-item");
});

test("legacy final text rejects finding extra fields including a legacy kind", async () => {
  const withKind = await parseLegacyPrReviewReport(
    JSON.stringify({
      summary: "Summary",
      findings: [
        {
          path: "src/app.ts",
          line: 1,
          body: "Finding",
          kind: "finding",
          unexpected: true,
        },
      ],
    }),
  );

  expect(withKind.ok).toBe(false);
  if (!withKind.ok) {
    expect(withKind.code).toBe("invalid-item");
    expect(withKind.issues.map(({ path }) => path)).toContain(
      "report.findings.0",
    );
  }
});
