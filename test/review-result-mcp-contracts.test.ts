import { describe, expect, test } from "bun:test";

import { ResultDraft } from "../src/mcp/result-draft";
import { buildReviewDiffContext } from "../src/flows/review-diff-context";
import {
  MAX_CANDIDATES_PER_SPECIALIST,
  MAX_JUDGE_CANDIDATES,
  reviewCandidatesContract,
  reviewJudgeReportContract,
  type ReviewCandidateItem,
  type ReviewCandidatesResult,
  type ReviewCandidateValidationContext,
  type ReviewJudgeCandidate,
  type ReviewJudgeReport,
  type ReviewJudgeReportItem,
  type ReviewJudgeValidationContext,
} from "../src/flows/review-stage-contracts";

const diffContext = buildReviewDiffContext({
  "src/example.ts": [{ start: 1, end: 200 }],
});

function specialistFinding(index: number) {
  return Object.freeze({
    kind: "finding" as const,
    path: "src/example.ts",
    line: index,
    lineEnd: index,
    severity: "high" as const,
    category: "correctness" as const,
    title: `Finding ${index}`,
    body: `The changed path fails for input ${index}.`,
    evidence: [`src/example.ts:${index}`],
    confidence: 0.9,
  });
}

function specialistDraft() {
  const context: ReviewCandidateValidationContext = {
    role: "correctness",
    diffLineIndex: diffContext.diffLineIndex,
  };
  return new ResultDraft<
    ReviewCandidateItem,
    ReviewCandidatesResult,
    ReviewCandidateValidationContext,
    ReviewCandidateValidationContext
  >({
    contract: reviewCandidatesContract,
    itemContext: context,
    resultContext: context,
  });
}

function judgeCandidate(index: number): ReviewJudgeCandidate {
  return Object.freeze({
    candidateId: `candidate:${index}`,
    role: "correctness",
    path: "src/example.ts",
    line: index,
    lineEnd: index,
    severity: "high",
    title: `Candidate ${index}`,
    body: `The changed path fails for judged input ${index}.`,
    evidence: [`src/example.ts:${index}`],
    confidence: 0.9,
  });
}

function accepted(candidate: ReviewJudgeCandidate) {
  return Object.freeze({
    candidateIds: Object.freeze([candidate.candidateId]),
    path: candidate.path,
    line: candidate.line,
    lineEnd: candidate.lineEnd,
    severity: candidate.severity,
    category: candidate.role,
    title: candidate.title,
    body: candidate.body,
    evidence: candidate.evidence,
    confidence: candidate.confidence,
  });
}

function rejected(candidate: ReviewJudgeCandidate) {
  return Object.freeze({
    candidateId: candidate.candidateId,
    reason: "low_impact" as const,
    detail: "The candidate does not require author action.",
  });
}

function judgeDraft(candidates: readonly ReviewJudgeCandidate[]) {
  const context: ReviewJudgeValidationContext = {
    candidates,
    maxCandidates: MAX_JUDGE_CANDIDATES,
  };
  return new ResultDraft<
    ReviewJudgeReportItem,
    ReviewJudgeReport,
    ReviewJudgeValidationContext,
    ReviewJudgeValidationContext
  >({
    contract: reviewJudgeReportContract,
    itemContext: context,
    resultContext: context,
  });
}

describe("review Result MCP contract limits", () => {
  test("finalizes 20 specialist findings through ResultDraft", async () => {
    const draft = specialistDraft();
    draft.submitResult({
      requestId: "summary",
      item: { kind: "summary", summary: "Twenty findings." },
    });
    for (let index = 1; index <= MAX_CANDIDATES_PER_SPECIALIST; index += 1) {
      draft.submitResult({
        requestId: `finding-${index}`,
        item: specialistFinding(index),
      });
    }

    const result = await draft.finalize();
    expect(result.value.findings).toHaveLength(MAX_CANDIDATES_PER_SPECIALIST);
    expect(result.entries).toHaveLength(MAX_CANDIDATES_PER_SPECIALIST + 1);
  });

  test("rejects 21 specialist findings at ResultDraft finalize", async () => {
    const draft = specialistDraft();
    draft.submitResult({
      requestId: "summary",
      item: { kind: "summary", summary: "Too many findings." },
    });
    for (let index = 1; index <= 21; index += 1) {
      draft.submitResult({
        requestId: `finding-${index}`,
        item: specialistFinding(index),
      });
    }

    await expect(draft.finalize()).rejects.toMatchObject({
      code: "limit-exceeded",
    });
  });

  test("finalizes a Judge report referencing 140 candidates through ResultDraft", async () => {
    const candidates = Array.from(
      { length: MAX_JUDGE_CANDIDATES },
      (_, index) => judgeCandidate(index + 1),
    );
    const acceptedCandidates = candidates.slice(0, 70);
    const rejectedCandidates = candidates.slice(70);
    const report: ReviewJudgeReport = {
      version: 1,
      summary: "Validated 140 candidates.",
      accepted: acceptedCandidates.map(accepted),
      rejected: rejectedCandidates.map(rejected),
      coverage: {
        degraded: false,
        missingRoles: [],
        notes: "",
      },
    };
    const draft = judgeDraft(candidates);
    draft.submitResult({
      requestId: "judge-report",
      item: { kind: "report", report },
    });

    const finalized = await draft.finalize();
    expect(finalized.value.accepted).toHaveLength(70);
    expect(finalized.value.rejected).toHaveLength(70);
  });

  test("rejects a Judge context above the 140-candidate global limit", () => {
    const candidates = Array.from(
      { length: MAX_JUDGE_CANDIDATES + 1 },
      (_, index) => judgeCandidate(index + 1),
    );
    const report: ReviewJudgeReport = {
      version: 1,
      summary: "Too many candidates.",
      accepted: candidates.slice(0, 70).map(accepted),
      rejected: candidates.slice(70).map(rejected),
      coverage: {
        degraded: false,
        missingRoles: [],
        notes: "",
      },
    };
    const draft = judgeDraft(candidates);

    expect(() =>
      draft.submitResult({
        requestId: "judge-report",
        item: { kind: "report", report },
      }),
    ).toThrow(expect.objectContaining({ code: "invalid-item" }));
  });

  test("accepts the wrapped Judge item and rejects a raw report", () => {
    const candidate = judgeCandidate(1);
    const report: ReviewJudgeReport = {
      version: 1,
      summary: "One candidate was adjudicated.",
      accepted: [accepted(candidate)],
      rejected: [],
      coverage: {
        degraded: false,
        missingRoles: [],
        notes: "",
      },
    };
    const context: ReviewJudgeValidationContext = {
      candidates: [candidate],
      maxCandidates: MAX_JUDGE_CANDIDATES,
    };

    expect(
      reviewJudgeReportContract.validateItem(
        { kind: "report", report },
        context,
      ),
    ).toMatchObject({ ok: true });
    expect(
      reviewJudgeReportContract.validateItem(
        report as unknown as ReviewJudgeReportItem,
        context,
      ),
    ).toMatchObject({ ok: false, code: "invalid-item" });
  });
});
