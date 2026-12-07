import { describe, expect, test } from "bun:test";

import { buildReviewDiffContext } from "../src/flows/review-diff-context";
import { prReviewReportContract } from "../src/mcp/result-contracts";
import {
  normalizeLineRanges,
  rangesContainLine,
  type LineRange,
} from "../src/shared/line-ranges";

describe("compact line ranges", () => {
  test("copies, sorts, coalesces, and freezes inclusive ranges", () => {
    const input: LineRange[] = [
      { start: 5, end: 6 },
      { start: 1, end: 2 },
      { start: 4, end: 4 },
      { start: 8, end: 9 },
    ];
    const original = structuredClone(input);

    const normalized = normalizeLineRanges(input);

    expect(normalized).toEqual([
      { start: 1, end: 2 },
      { start: 4, end: 6 },
      { start: 8, end: 9 },
    ]);
    expect(input).toEqual(original);
    expect(Object.isFrozen(normalized)).toBe(true);
    expect(normalized.every((range) => Object.isFrozen(range))).toBe(true);
  });

  test("rejects malformed host ranges", () => {
    const malformed = [
      { start: Number.NaN, end: 1 },
      { start: 1, end: Number.POSITIVE_INFINITY },
      { start: 1, end: Number.MAX_SAFE_INTEGER + 1 },
      { start: 2.5, end: 3 },
      { start: 3, end: 2 },
      { start: 0, end: 1 },
    ];

    for (const range of malformed) {
      expect(() => normalizeLineRanges([range])).toThrow(TypeError);
    }
  });

  test("matches a Set oracle across boundaries and gaps", () => {
    const input: LineRange[] = [
      { start: 1, end: 3 },
      { start: 8, end: 12 },
      { start: 5, end: 5 },
      { start: 4, end: 6 },
    ];
    const normalized = normalizeLineRanges(input);
    const oracle = new Set<number>();
    for (const { start, end } of input) {
      for (let line = start; line <= end; line += 1) oracle.add(line);
    }

    for (let line = -1; line <= 15; line += 1) {
      expect(rangesContainLine(normalized, line)).toBe(oracle.has(line));
    }
  });

  test("supports lines above 2^31 and the maximum safe integer", () => {
    const high = 2 ** 31 + 100;
    const normalized = normalizeLineRanges([
      { start: high, end: high + 32 },
      {
        start: Number.MAX_SAFE_INTEGER - 1,
        end: Number.MAX_SAFE_INTEGER,
      },
    ]);

    expect(rangesContainLine(normalized, high)).toBe(true);
    expect(rangesContainLine(normalized, high + 31)).toBe(true);
    expect(rangesContainLine(normalized, high + 33)).toBe(false);
    expect(rangesContainLine(normalized, Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  test("keeps every snapshot path and stores only compact ranges", () => {
    const context = buildReviewDiffContext({
      "src/large.ts": [{ start: 1, end: 10_000_000 }],
      "src/empty.ts": [],
    });
    const index = context.diffLineIndex;

    expect([...index.keys()]).toEqual(["src/large.ts", "src/empty.ts"]);
    expect(index.get("src/large.ts")).toEqual([{ start: 1, end: 10_000_000 }]);
    expect(index.get("src/empty.ts")).toEqual([]);
    expect(
      prReviewReportContract.validateItem(
        {
          kind: "finding",
          path: "src/empty.ts",
          line: 1,
          body: "invalid",
        },
        context,
      ),
    ).toEqual({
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
    expect(
      prReviewReportContract.validateItem(
        {
          kind: "finding",
          path: "src/large.ts",
          line: 10_000_000,
          body: "valid",
        },
        context,
      ).ok,
    ).toBe(true);
    expect(
      prReviewReportContract.validateItem(
        {
          kind: "finding",
          path: "src/large.ts",
          line: 10_000_001,
          body: "invalid",
        },
        context,
      ).ok,
    ).toBe(false);
  });

  test("preserves __proto__ paths from null-prototype snapshots", () => {
    const present = Object.create(null) as Record<string, readonly LineRange[]>;
    present["__proto__"] = [{ start: 1, end: 2 }];
    const presentContext = buildReviewDiffContext(present);

    expect(presentContext.diffLineIndex.has("__proto__")).toBe(true);
    expect(presentContext.diffLineIndex.get("__proto__")).toEqual([
      { start: 1, end: 2 },
    ]);
    expect(
      prReviewReportContract.validateItem(
        { kind: "finding", path: "__proto__", line: 2, body: "valid" },
        presentContext,
      ).ok,
    ).toBe(true);

    const empty = Object.create(null) as Record<string, readonly LineRange[]>;
    empty["__proto__"] = [];
    const emptyContext = buildReviewDiffContext(empty);

    expect(emptyContext.diffLineIndex.has("__proto__")).toBe(true);
    expect(
      prReviewReportContract.validateItem(
        { kind: "finding", path: "__proto__", line: 1, body: "invalid" },
        emptyContext,
      ),
    ).toEqual({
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
});
