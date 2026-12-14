import { expect, test } from "bun:test";

function normalizePositiveScores(scores: readonly number[]): number[] {
  return [...scores].filter((score) => score >= 0).sort((a, b) => a - b);
}

test("keeps non-negative scores in ascending order", () => {
  expect(normalizePositiveScores([3, -1, 1, 2])).toEqual([1, 2, 3]);
});
