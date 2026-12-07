import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { buildReviewDiffContext } from "../src/flows/review-diff-context";
import { prReviewReportContract } from "../src/mcp/result-contracts";

test("runFlow wires the compact review diff-context entry", () => {
  const source = readFileSync(
    resolve(import.meta.dir, "../src/flows/run-flow.ts"),
    "utf8",
  );

  expect(source).toContain("buildReviewDiffContext(reviewSnapshot.lineRanges)");
  expect(source).not.toMatch(/\.flatMap\(\(\{\s*start,\s*end\s*\}\)/);
  expect(source).not.toMatch(/for \(let line = start; line <= end;/);
});

test("the production builder exposes a compact contract context", () => {
  const context = buildReviewDiffContext({
    "src/app.ts": [{ start: 10, end: 20 }],
  });

  expect(context.diffLineIndex.get("src/app.ts")).toEqual([
    { start: 10, end: 20 },
  ]);
  expect(
    prReviewReportContract.validateItem(
      { kind: "finding", path: "src/app.ts", line: 20, body: "valid" },
      context,
    ).ok,
  ).toBe(true);
});
