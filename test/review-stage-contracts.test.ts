import { describe, expect, test } from "bun:test";

import { buildReviewDiffContext } from "../src/flows/review-diff-context";
import {
  reviewCandidatesContract,
  reviewJudgeReportContract,
  reviewPlanContract,
  type ReviewJudgeCandidate,
} from "../src/flows/review-stage-contracts";

const diffContext = buildReviewDiffContext({
  "src/example.ts": [{ start: 10, end: 14 }],
});

const candidate: ReviewJudgeCandidate = {
  candidateId: "correctness:2",
  role: "correctness",
  path: "src/example.ts",
  line: 12,
  lineEnd: 12,
  severity: "high",
  title: "Use the wrong branch",
  body: "The false branch is returned for the success case.",
  evidence: ["src/example.ts:12"],
  confidence: 0.9,
};

function plan(
  roles: Array<{
    role: string;
    mandatory: boolean;
    reason: string;
    budget: string;
  }>,
) {
  return {
    kind: "plan",
    plan: {
      version: 1,
      decision: "run",
      risk: "medium",
      roles,
      judgeRequired: true,
      context: { mode: "repository", needsBase: false, reason: "trace" },
      skipReason: null,
    },
  };
}

describe("internal review stage contracts", () => {
  test("rejects Router plans with more than two or duplicate specialists", () => {
    const role = {
      role: "correctness",
      mandatory: true,
      reason: "runtime behavior",
      budget: "medium",
    };
    expect(
      reviewPlanContract.validateItem(
        plan([role, { ...role, role: "tests" }, { ...role, role: "security" }]),
        undefined,
      ).ok,
    ).toBe(false);
    expect(
      reviewPlanContract.validateItem(plan([role, role]), undefined).ok,
    ).toBe(false);
  });

  test("validates candidate paths, right-side lines, and category ownership", () => {
    const base = {
      kind: "finding",
      path: "src/example.ts",
      line: 12,
      lineEnd: 12,
      severity: "high",
      category: "correctness",
      title: "Incorrect result",
      body: "A concrete failure happens for positive inputs.",
      evidence: ["src/example.ts:12"],
      confidence: 0.9,
    };
    expect(
      reviewCandidatesContract.validateItem(base, {
        role: "correctness",
        diffLineIndex: diffContext.diffLineIndex,
      }).ok,
    ).toBe(true);
    for (const invalid of [
      { ...base, path: "../secret.ts" },
      { ...base, line: 7, lineEnd: 7 },
      { ...base, category: "tests" },
    ]) {
      expect(
        reviewCandidatesContract.validateItem(invalid, {
          role: "correctness",
          diffLineIndex: diffContext.diffLineIndex,
        }).ok,
      ).toBe(false);
    }
  });

  test("Judge can only adjudicate existing candidates and cannot introduce a location", () => {
    const valid = {
      kind: "report",
      report: {
        version: 1,
        summary: "One valid finding.",
        accepted: [
          {
            candidateIds: [candidate.candidateId],
            path: candidate.path,
            line: candidate.line,
            lineEnd: candidate.lineEnd,
            severity: candidate.severity,
            category: candidate.role,
            title: "Rewritten title is allowed",
            body: "Host publication uses the canonical candidate body.",
            evidence: candidate.evidence,
            confidence: candidate.confidence,
          },
        ],
        rejected: [],
        coverage: { degraded: false, missingRoles: [], notes: "" },
      },
    };
    expect(
      reviewJudgeReportContract.validateItem(valid, {
        candidates: [candidate],
        maxCandidates: 24,
      }).ok,
    ).toBe(true);

    const injected = {
      ...valid,
      report: {
        ...valid.report,
        accepted: [
          {
            ...valid.report.accepted[0],
            candidateIds: ["correctness:99"],
            path: "src/other.ts",
          },
        ],
      },
    };
    expect(
      reviewJudgeReportContract.validateItem(injected, {
        candidates: [candidate],
        maxCandidates: 24,
      }).ok,
    ).toBe(false);
  });
});
