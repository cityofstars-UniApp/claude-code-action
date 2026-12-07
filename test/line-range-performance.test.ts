import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

test("validates a large compact range in a bounded child process", () => {
  const contextUrl = pathToFileURL(
    resolve(import.meta.dir, "../src/flows/review-diff-context.ts"),
  ).href;
  const contractUrl = pathToFileURL(
    resolve(import.meta.dir, "../src/mcp/result-contracts.ts"),
  ).href;
  const script = `
    const { buildReviewDiffContext } = await import(${JSON.stringify(contextUrl)});
    const { prReviewReportContract } = await import(${JSON.stringify(contractUrl)});
    const context = buildReviewDiffContext({
      "src/large.ts": [{ start: 1, end: 1_000_000_000 }],
    });
    const ranges = context.diffLineIndex.get("src/large.ts");
    if (!ranges || ranges.length !== 1 || ranges[0].start !== 1 || ranges[0].end !== 1_000_000_000) {
      process.exit(2);
    }
    const valid = prReviewReportContract.validateItem(
      { kind: "finding", path: "src/large.ts", line: 999_999_999, body: "valid" },
      context,
    );
    if (!valid.ok) process.exit(3);
    const invalid = prReviewReportContract.validateItem(
      { kind: "finding", path: "src/large.ts", line: 1_000_000_001, body: "invalid" },
      context,
    );
    if (invalid.ok) process.exit(4);
    console.log("COMPACT_RANGE_OK");
  `;
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: resolve(import.meta.dir, ".."),
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: 3_000,
    windowsHide: true,
  });

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe("COMPACT_RANGE_OK");
}, 10_000);
