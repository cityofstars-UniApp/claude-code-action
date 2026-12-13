import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const prompt = readFileSync(
  join(import.meta.dir, "..", "config", "prompts", "pr-review", "judge.md"),
  "utf8",
);

test("Judge prompt specifies the Result MCP item wrapper and one-shot submission", () => {
  expect(prompt).toContain("`submit_result.item` is exactly");
  expect(prompt).toContain('{"kind":"report","report":<the full report>}');
  expect(prompt).toContain("Do not submit the raw report object as `item`");
  expect(prompt).toContain(
    "Make exactly one successful `submit_result` call, then stop",
  );
});

test("Judge prompt requires exact candidate IDs exactly once", () => {
  expect(prompt).toContain(
    "Every normalized `candidateId` in `/agent/context/nodes/normalize-candidates/candidates.json` must be adjudicated exactly once.",
  );
  expect(prompt).toContain("accepted[].candidateIds");
  expect(prompt).toContain("rejected[].candidateId");
  expect(prompt).toContain("Never use `sourceCandidateIds`");
});

test("Judge prompt permits adjudicated rewrites only within the accepted candidate anchor", () => {
  expect(prompt).toContain(
    "You may rewrite `title`, `body`, `severity`, `evidence`, and `confidence`",
  );
  expect(prompt).toContain(
    "you may not change the anchor location/category or introduce a finding outside the referenced candidates",
  );
});

test("Judge prompt includes a complete compact wrapped JSON example", () => {
  const blocks = [...prompt.matchAll(/```json\n([\s\S]*?)\n```/g)].map(
    (match) => match[1]!,
  );
  const wrapped = blocks
    .flatMap((block) => {
      try {
        return [JSON.parse(block) as Record<string, any>];
      } catch {
        return [];
      }
    })
    .find((value) => value.requestId === "judge-report-1");

  expect(wrapped?.item?.kind).toBe("report");
  expect(wrapped?.item?.report?.version).toBe(1);
  expect(wrapped?.item?.report?.accepted?.[0]?.candidateIds).toEqual([
    "candidate-1",
  ]);
  expect(wrapped?.item?.report?.rejected?.[0]?.candidateId).toBe("candidate-2");
  expect(wrapped?.version).toBeUndefined();
});
