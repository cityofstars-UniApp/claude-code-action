import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  annotateAgentDiagnostics,
  publishAgentDiagnostics,
} from "../src/agent-execution";

const roots: string[] = [];
const previousOutput = process.env.GITHUB_OUTPUT;
const previousSummary = process.env.GITHUB_STEP_SUMMARY;

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  if (previousOutput === undefined) delete process.env.GITHUB_OUTPUT;
  else process.env.GITHUB_OUTPUT = previousOutput;
  if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
  else process.env.GITHUB_STEP_SUMMARY = previousSummary;
});

test("publishes a diagnostic directory and appends a separated Step Summary", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-execution-diagnostics-"));
  roots.push(root);
  const outputFile = join(root, "output");
  const stepSummary = join(root, "step-summary");
  const diagnosticSummary = join(root, "summary.md");
  writeFileSync(outputFile, "");
  writeFileSync(stepSummary, "existing summary");
  writeFileSync(
    diagnosticSummary,
    "# Agent diagnostics\n\n- Status: failure\n",
  );
  process.env.GITHUB_OUTPUT = outputFile;
  process.env.GITHUB_STEP_SUMMARY = stepSummary;

  publishAgentDiagnostics({
    directory: join(root, "agent-diagnostics"),
    summaryFile: diagnosticSummary,
  });

  expect(readFileSync(outputFile, "utf8")).toContain("diagnostic_dir<<");
  expect(readFileSync(stepSummary, "utf8")).toBe(
    "existing summary\n# Agent diagnostics\n\n- Status: failure\n",
  );
});

test("annotates a successful backend result with host publication failure", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-publication-failure-"));
  roots.push(root);
  const summary = join(root, "summary.md");
  const result = join(root, "result.json");
  writeFileSync(summary, "# Agent diagnostics\n\n- Status: success\n");
  writeFileSync(result, JSON.stringify({ status: "success", finalText: "ok" }));

  annotateAgentDiagnostics(
    { directory: root, summaryFile: summary },
    {
      status: "stale",
      phase: "publish",
      errorCode: "PUBLICATION_ERROR",
      errorMessage:
        "The pull request head changed after the review context was prepared. token ghp_" +
        "a".repeat(36),
    },
  );

  expect(readFileSync(summary, "utf8")).toContain(
    "## Host publication\n\n- Status: stale",
  );
  expect(readFileSync(summary, "utf8")).not.toContain("ghp_");
  const annotated = JSON.parse(readFileSync(result, "utf8"));
  expect(annotated.status).toBe("success");
  expect(annotated.publication).toEqual({
    status: "stale",
    phase: "publish",
    errorCode: "PUBLICATION_ERROR",
    errorMessage:
      "The pull request head changed after the review context was prepared. token [REDACTED_GITHUB_TOKEN]",
  });
  expect(
    JSON.parse(readFileSync(join(root, "publication.json"), "utf8")),
  ).toEqual(annotated.publication);
});
