import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { buildReviewDiffContext } from "../src/flows/review-diff-context";
import { rangesContainLine } from "../src/shared/line-ranges";

test("the PR publisher enforces compact review diff membership", () => {
  const source = readFileSync(
    resolve(import.meta.dir, "../src/github/pr-agent-review.ts"),
    "utf8",
  );

  expect(source).toContain("buildLineRangeIndex(snapshot.lineRanges)");
  expect(source).toContain("rangesContainLine(ranges, finding.line)");
  expect(source).not.toMatch(/\.flatMap\(\(\{\s*start,\s*end\s*\}\)/);
  expect(source).not.toMatch(/for \(let line = start; line <= end;/);
});

test("line membership uses compact ranges", () => {
  const context = buildReviewDiffContext({
    "src/app.ts": [{ start: 10, end: 20 }],
  });

  expect(context.diffLineIndex.get("src/app.ts")).toEqual([
    { start: 10, end: 20 },
  ]);
  expect(
    rangesContainLine(context.diffLineIndex.get("src/app.ts") ?? [], 20),
  ).toBe(true);
});
