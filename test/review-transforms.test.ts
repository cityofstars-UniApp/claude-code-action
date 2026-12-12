import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  prReviewReportContract,
  PR_REVIEW_REPORT_CONTRACT_ID,
} from "../src/mcp/result-contracts";
import { NodeResultStore } from "../src/flows/node-result-store";
import {
  computeNormalizedCandidateId,
  MAX_ACCEPTED_REVIEW_FINDINGS,
  MAX_NORMALIZED_REVIEW_CANDIDATES,
  MAX_REVIEW_CANDIDATES_PER_SPECIALIST,
  NORMALIZED_CANDIDATES_CONTRACT_ID,
  REVIEW_NORMALIZER_HANDLER_ID,
  REVIEW_REPORT_COMPILER_HANDLER_ID,
  type NormalizedCandidatesResult,
  type NormalizedReviewCandidate,
  type ResolvedReviewCandidateInput,
  type ResolvedTransformResult,
  type ReviewTransformContext,
} from "../src/flows/review-transform-contracts";
import { resolveReviewCandidateInputs } from "../src/flows/review-transform-inputs";
import {
  compileReviewReport,
  normalizeReviewCandidates,
} from "../src/flows/review-transforms";
import {
  DEFAULT_TRANSFORM_HANDLERS,
  TRANSFORM_REGISTRY,
  TransformRegistry,
} from "../src/flows/transform-registry";
import {
  REVIEW_CANDIDATES_CONTRACT_ID,
  REVIEW_JUDGE_REPORT_CONTRACT_ID,
  REVIEW_SPECIALIST_ROLES,
  reviewCandidatesContract,
  type ReviewCandidateFindingItem,
  type ReviewCandidatesResult,
  type ReviewJudgeAccepted,
  type ReviewJudgeRejected,
  type ReviewJudgeReport,
  type ReviewSpecialistRole,
} from "../src/flows/review-stage-contracts";
import { buildLineRangeIndex } from "../src/shared/line-ranges";
import { canonicalWorkflowPlanJson } from "../src/flows/workflow-plan";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function storeFixture(): NodeResultStore {
  const root = mkdtempSync(join(tmpdir(), "review-transforms-"));
  roots.push(root);
  return new NodeResultStore({
    runRoot: root,
    workflowRunId: "workflow-run-1",
    workflowId: "pr-review",
    workflowVersion: 2,
  });
}

async function createSucceededNode(
  store: NodeResultStore,
  input: {
    readonly nodeId: string;
    readonly nodeType: "agent" | "reduce" | "publish";
    readonly contract: string;
    readonly outputName: string;
    readonly value: unknown;
  },
): Promise<void> {
  await store.createNode({
    nodeId: input.nodeId,
    nodeType: input.nodeType,
  });
  await store.markReady(input.nodeId, {
    evaluated: true,
    result: true,
    evaluatedAt: new Date().toISOString(),
    reason: "always",
    conditionDigest: `sha256:${"a".repeat(64)}`,
  });
  await store.beginAttempt(input.nodeId, { kind: "initial" });
  await store.finalizeSucceeded(input.nodeId, {
    attemptIndex: 1,
    outputs: [
      {
        name: input.outputName,
        contract: input.contract,
        canonical: true,
        value: input.value,
      },
    ],
  });
}

async function createSkippedNode(
  store: NodeResultStore,
  nodeId: string,
  nodeType: "agent" | "reduce" | "publish" = "agent",
): Promise<void> {
  await store.createNode({ nodeId, nodeType });
  await store.skip(nodeId, {
    evaluated: true,
    result: false,
    evaluatedAt: new Date().toISOString(),
    reason: "when",
    conditionDigest: null,
  });
}

function transformContext(
  paths: readonly string[] = ["src/a.ts"],
): ReviewTransformContext {
  return Object.freeze({
    diffLineIndex: buildLineRangeIndex(
      Object.fromEntries(
        paths.map((path) => [path, [{ start: 1, end: 2_000 }]]),
      ),
    ),
  });
}

function finding(
  role: ReviewSpecialistRole,
  overrides: Partial<ReviewCandidateFindingItem> = {},
): ReviewCandidateFindingItem {
  return Object.freeze({
    kind: "finding",
    path: "src/a.ts",
    line: 10,
    lineEnd: 10,
    severity: "high",
    category: role,
    title: `${role} finding`,
    body: "The changed behavior fails for a concrete input.",
    evidence: ["src/a.ts:10"],
    confidence: 0.9,
    ...overrides,
  });
}

function candidatesResult(
  role: ReviewSpecialistRole,
  findings: readonly ReviewCandidateFindingItem[],
  summary = `${role} summary`,
): ReviewCandidatesResult {
  return Object.freeze({
    summary,
    findings: Object.freeze(findings),
  });
}

function specialistRef(
  role: ReviewSpecialistRole,
  output = "findings",
): string {
  return `results.review-${role}.${output}`;
}

function resolvedCandidate(
  role: ReviewSpecialistRole,
  value: ReviewCandidatesResult | null,
  options: Partial<ResolvedReviewCandidateInput> = {},
): ResolvedReviewCandidateInput {
  const ref = options.ref ?? specialistRef(role);
  const [, nodeId, outputName] = ref.split(".");
  return Object.freeze({
    ref,
    role,
    nodeId: options.nodeId ?? nodeId!,
    nodeType: options.nodeType ?? "agent",
    outputName: options.outputName ?? outputName!,
    contractId: options.contractId ?? REVIEW_CANDIDATES_CONTRACT_ID,
    status: options.status ?? (value === null ? "skipped" : "succeeded"),
    value,
  });
}

function resolvedValue(input: {
  readonly ref: string;
  readonly nodeType: "agent" | "reduce" | "publish";
  readonly contract: string;
  readonly value: unknown;
}): ResolvedTransformResult {
  const [, nodeId, outputName] = input.ref.split(".");
  return Object.freeze({
    ref: input.ref,
    nodeId: nodeId!,
    nodeType: input.nodeType,
    outputName: outputName!,
    contractId: input.contract,
    status: "succeeded",
    value: input.value,
  });
}

function normalize(
  candidates: readonly unknown[],
  context = transformContext(),
): NormalizedCandidatesResult {
  return normalizeReviewCandidates({ candidates }, context);
}

function findingsFor(
  role: ReviewSpecialistRole,
  count: number,
): ReviewCandidateFindingItem[] {
  return Array.from({ length: count }, (_, index) =>
    finding(role, {
      path: `src/${role}-${index + 1}.ts`,
      line: index + 1,
      lineEnd: index + 1,
      title: `${role} finding ${index + 1}`,
      body: `The ${role} defect occurs for input ${index + 1}.`,
      evidence: [`src/${role}-${index + 1}.ts:${index + 1}`],
    }),
  );
}

function diffPathsFor(
  results: readonly {
    readonly role: ReviewSpecialistRole;
    readonly count: number;
  }[],
): string[] {
  return results.flatMap(({ role, count }) =>
    Array.from({ length: count }, (_, index) => `src/${role}-${index + 1}.ts`),
  );
}

describe("review Normalizer", () => {
  test("resolves selected results from NodeResultStore and ignores skipped or unselected specialists", async () => {
    const store = storeFixture();
    await createSucceededNode(store, {
      nodeId: "review-correctness",
      nodeType: "agent",
      contract: REVIEW_CANDIDATES_CONTRACT_ID,
      outputName: "findings",
      value: candidatesResult("correctness", [finding("correctness")]),
    });
    await createSkippedNode(store, "review-tests");

    const inputs = await resolveReviewCandidateInputs(store, [
      { role: "correctness", ref: specialistRef("correctness") },
      { role: "tests", ref: specialistRef("tests") },
      {
        role: "performance",
        ref: specialistRef("performance"),
        selected: false,
      },
    ]);
    expect(inputs.find(({ role }) => role === "performance")).toMatchObject({
      status: "skipped",
      value: null,
    });
    const normalized = normalize(inputs, transformContext(["src/a.ts"]));

    expect(normalized.reports).toEqual([
      expect.objectContaining({
        role: "correctness",
        summary: "correctness summary",
        candidateCount: 1,
      }),
    ]);
    expect(normalized.candidates).toHaveLength(1);
    expect(normalized.stats).toEqual({
      inputReports: 1,
      inputCandidates: 1,
      outputCandidates: 1,
    });
    expect(canonicalWorkflowPlanJson(normalized)).toBeString();
  });

  test("treats all-skipped and zero-finding results as valid empty output", () => {
    const allSkipped = normalize([
      resolvedCandidate("correctness", null),
      resolvedCandidate("tests", null),
    ]);
    expect(allSkipped).toEqual({
      version: 1,
      reports: [],
      candidates: [],
      stats: {
        inputReports: 0,
        inputCandidates: 0,
        outputCandidates: 0,
      },
    });

    const zeroFinding = normalize([
      resolvedCandidate(
        "correctness",
        candidatesResult("correctness", [], "No correctness finding."),
      ),
    ]);
    expect(zeroFinding.reports).toEqual([
      {
        role: "correctness",
        summary: "No correctness finding.",
        candidateCount: 0,
      },
    ]);
    expect(zeroFinding.candidates).toEqual([]);
  });

  test("enforces 20 and 140 candidate boundaries, and rejects 141", () => {
    const twenty = normalize(
      [
        resolvedCandidate(
          "correctness",
          candidatesResult("correctness", findingsFor("correctness", 20)),
        ),
      ],
      transformContext(
        diffPathsFor([
          { role: "correctness", count: MAX_REVIEW_CANDIDATES_PER_SPECIALIST },
        ]),
      ),
    );
    expect(twenty.candidates).toHaveLength(
      MAX_REVIEW_CANDIDATES_PER_SPECIALIST,
    );

    const allRoles = REVIEW_SPECIALIST_ROLES.map((role) => ({
      role,
      count: MAX_REVIEW_CANDIDATES_PER_SPECIALIST,
    }));
    const oneHundredForty = normalize(
      REVIEW_SPECIALIST_ROLES.map((role) =>
        resolvedCandidate(
          role,
          candidatesResult(
            role,
            findingsFor(role, MAX_REVIEW_CANDIDATES_PER_SPECIALIST),
          ),
        ),
      ),
      transformContext(diffPathsFor(allRoles)),
    );
    expect(oneHundredForty.candidates).toHaveLength(
      MAX_NORMALIZED_REVIEW_CANDIDATES,
    );

    const oneFortyOneRoles = REVIEW_SPECIALIST_ROLES.map((role, index) => ({
      role,
      count: index === 0 ? 21 : MAX_REVIEW_CANDIDATES_PER_SPECIALIST,
    }));
    expect(() =>
      normalize(
        REVIEW_SPECIALIST_ROLES.map((role, index) =>
          resolvedCandidate(
            role,
            candidatesResult(role, findingsFor(role, index === 0 ? 21 : 20)),
          ),
        ),
        transformContext(diffPathsFor(oneFortyOneRoles)),
      ),
    ).toThrow(expect.objectContaining({ code: "TRANSFORM_LIMIT_EXCEEDED" }));
  });

  test("keeps candidate IDs and ordering stable across reordered inputs", () => {
    const correctness = resolvedCandidate(
      "correctness",
      candidatesResult("correctness", findingsFor("correctness", 3)),
    );
    const tests = resolvedCandidate(
      "tests",
      candidatesResult("tests", findingsFor("tests", 3)),
    );
    const context = transformContext(
      diffPathsFor([
        { role: "correctness", count: 3 },
        { role: "tests", count: 3 },
      ]),
    );
    const forward = normalize([correctness, tests], context);
    const reorderedCorrectness = resolvedCandidate(
      "correctness",
      candidatesResult(
        "correctness",
        [...findingsFor("correctness", 3)].reverse(),
      ),
    );
    const reorderedTests = resolvedCandidate(
      "tests",
      candidatesResult("tests", [...findingsFor("tests", 3)].reverse()),
    );
    const reversed = normalize([reorderedTests, reorderedCorrectness], context);

    expect(reversed.reports).toEqual(forward.reports);
    expect(reversed.candidates).toEqual(forward.candidates);
    expect(reversed.candidates.map(({ role }) => role)).toEqual([
      "correctness",
      "correctness",
      "correctness",
      "tests",
      "tests",
      "tests",
    ]);
  });

  test("deduplicates equivalent findings and rejects conflicting bodies for the same ID", () => {
    const base = finding("correctness", {
      path: "src/shared.ts",
      line: 42,
      lineEnd: 42,
      title: "Preserve empty input",
      evidence: ["src/shared.ts:42", "src/caller.ts:9"],
      confidence: 0.8,
    });
    const equivalent = finding("compatibility", {
      ...base,
      category: "compatibility",
      evidence: ["src/shared.ts:42", "docs/api.md:1"],
      confidence: 0.9,
    });
    const normalized = normalize(
      [
        resolvedCandidate(
          "correctness",
          candidatesResult("correctness", [base]),
        ),
        resolvedCandidate(
          "compatibility",
          candidatesResult("compatibility", [equivalent]),
        ),
      ],
      transformContext(["src/shared.ts"]),
    );
    expect(normalized.candidates).toHaveLength(1);
    expect(normalized.candidates[0]).toEqual(
      expect.objectContaining({
        candidateId: computeNormalizedCandidateId(base),
        role: "compatibility",
        evidence: ["docs/api.md:1", "src/caller.ts:9", "src/shared.ts:42"],
      }),
    );
    expect(normalized.candidates[0]!.sourceCandidateIds).toHaveLength(2);

    expect(() =>
      normalize(
        [
          resolvedCandidate(
            "correctness",
            candidatesResult("correctness", [
              base,
              { ...base, body: "A different body claims another failure." },
            ]),
          ),
        ],
        transformContext(["src/shared.ts"]),
      ),
    ).toThrow(
      expect.objectContaining({ code: "TRANSFORM_INVARIANT_VIOLATION" }),
    );
  });

  test("rejects invalid paths, RIGHT-side ranges, and candidate role bindings", () => {
    const invalidFindings: readonly ReviewCandidateFindingItem[] = [
      finding("correctness", { path: "../outside.ts" }),
      finding("correctness", { line: 0 }),
      finding("correctness", { line: 12, lineEnd: 11 }),
      finding("correctness", { path: "src/not-in-diff.ts" }),
      finding("correctness", { line: 2_001, lineEnd: 2_001 }),
      finding("correctness", { category: "tests" }),
    ];
    for (const invalid of invalidFindings) {
      expect(() =>
        normalize([
          resolvedCandidate(
            "correctness",
            candidatesResult("correctness", [invalid]),
          ),
        ]),
      ).toThrow(
        expect.objectContaining({ code: "TRANSFORM_INPUT_CONTRACT_MISMATCH" }),
      );
    }
  });

  test("redacts candidate content and never echoes credentials in errors", () => {
    const secret = "ghp_123456789012345678901234567890123456";
    const normalized = normalize([
      resolvedCandidate(
        "correctness",
        candidatesResult(
          "correctness",
          [
            finding("correctness", {
              body: `The failure leaks ${secret} while processing input.`,
              evidence: [`src/a.ts:10 ${secret}`],
            }),
          ],
          `Summary containing ${secret}`,
        ),
      ),
    ]);
    const serializedOutput = JSON.stringify(normalized);
    expect(serializedOutput).not.toContain(secret);

    let thrown: unknown;
    try {
      normalize([
        resolvedCandidate(
          "correctness",
          candidatesResult("correctness", [
            finding("correctness", {
              path: "../credential-leak.ts",
              body: `Authorization: Bearer ${secret}`,
            }),
          ]),
        ),
      ]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: "TRANSFORM_INPUT_CONTRACT_MISMATCH",
    });
    expect(JSON.stringify(thrown)).not.toContain(secret);

    thrown = undefined;
    try {
      normalize([
        resolvedCandidate(
          "correctness",
          candidatesResult("correctness", [
            {
              ...finding("correctness"),
              [`raw prompt ${secret}`]: secret,
            } as ReviewCandidateFindingItem,
          ]),
        ),
      ]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: "TRANSFORM_INPUT_CONTRACT_MISMATCH",
    });
    expect(JSON.stringify(thrown)).not.toContain(secret);
  });

  test("rejects missing, ambiguous, and contract-mismatched specialist outputs", async () => {
    const store = storeFixture();
    await expect(
      resolveReviewCandidateInputs(store, [
        { role: "correctness", ref: specialistRef("correctness") },
      ]),
    ).rejects.toMatchObject({ code: "TRANSFORM_INPUT_UNAVAILABLE" });

    expect(() =>
      normalize([
        resolvedCandidate("correctness", candidatesResult("correctness", []), {
          contractId: "other-contract@1",
        }),
      ]),
    ).toThrow(
      expect.objectContaining({ code: "TRANSFORM_INPUT_CONTRACT_MISMATCH" }),
    );

    await createSucceededNode(store, {
      nodeId: "review-correctness",
      nodeType: "agent",
      contract: REVIEW_CANDIDATES_CONTRACT_ID,
      outputName: "findings",
      value: candidatesResult("correctness", []),
    });
    await createSucceededNode(store, {
      nodeId: "review-tests",
      nodeType: "agent",
      contract: REVIEW_CANDIDATES_CONTRACT_ID,
      outputName: "findings",
      value: candidatesResult("tests", []),
    });
    await expect(
      resolveReviewCandidateInputs(store, [
        { role: "correctness", ref: specialistRef("correctness") },
        { role: "correctness", ref: specialistRef("tests") },
      ]),
    ).rejects.toMatchObject({ code: "TRANSFORM_INVARIANT_VIOLATION" });

    await createSucceededNode(store, {
      nodeId: "review-contract-mismatch",
      nodeType: "agent",
      contract: "other-contract@1",
      outputName: "findings",
      value: candidatesResult("compatibility", []),
    });
    await expect(
      resolveReviewCandidateInputs(store, [
        {
          role: "compatibility",
          ref: "results.review-contract-mismatch.findings",
        },
      ]),
    ).rejects.toMatchObject({
      code: "TRANSFORM_INPUT_CONTRACT_MISMATCH",
    });

    await createSucceededNode(store, {
      nodeId: "review-missing-output",
      nodeType: "agent",
      contract: REVIEW_CANDIDATES_CONTRACT_ID,
      outputName: "other",
      value: candidatesResult("security", []),
    });
    await expect(
      resolveReviewCandidateInputs(store, [
        { role: "security", ref: "results.review-missing-output.findings" },
      ]),
    ).rejects.toMatchObject({ code: "TRANSFORM_INVARIANT_VIOLATION" });
  });
});

function acceptedFor(
  candidate: NormalizedReviewCandidate,
  candidateIds: readonly string[] = [candidate.candidateId],
): ReviewJudgeAccepted {
  return Object.freeze({
    candidateIds: Object.freeze([...candidateIds]),
    path: candidate.path,
    line: candidate.line,
    lineEnd: candidate.lineEnd,
    severity: candidate.severity,
    category: candidate.role,
    title: candidate.title,
    body: candidate.body,
    evidence: Object.freeze([...candidate.evidence]),
    confidence: candidate.confidence,
  });
}

function rejectedFor(
  candidate: NormalizedReviewCandidate,
  reason: ReviewJudgeRejected["reason"] = "low_impact",
): ReviewJudgeRejected {
  return Object.freeze({
    candidateId: candidate.candidateId,
    reason,
    detail: "The candidate does not require author action.",
  });
}

function judgeReport(input: {
  readonly summary?: string;
  readonly accepted?: readonly ReviewJudgeAccepted[];
  readonly rejected?: readonly ReviewJudgeRejected[];
}): ReviewJudgeReport {
  return Object.freeze({
    version: 1,
    summary: input.summary ?? "Final review summary.",
    accepted: Object.freeze([...(input.accepted ?? [])]),
    rejected: Object.freeze([...(input.rejected ?? [])]),
    coverage: Object.freeze({
      degraded: false,
      missingRoles: Object.freeze([]),
      notes: "",
    }),
  });
}

function compilerInput(
  normalized: NormalizedCandidatesResult,
  report: ReviewJudgeReport,
): {
  readonly report: ResolvedTransformResult;
  readonly candidates: ResolvedTransformResult;
} {
  return Object.freeze({
    report: resolvedValue({
      ref: "results.judge.report",
      nodeType: "agent",
      contract: REVIEW_JUDGE_REPORT_CONTRACT_ID,
      value: report,
    }),
    candidates: resolvedValue({
      ref: "results.normalize-candidates.candidates",
      nodeType: "reduce",
      contract: NORMALIZED_CANDIDATES_CONTRACT_ID,
      value: normalized,
    }),
  });
}

describe("review report compiler", () => {
  test("accepts existing candidates, honors merge and Judge order, and omits rejected findings", async () => {
    const normalized = normalize(
      [
        resolvedCandidate(
          "correctness",
          candidatesResult("correctness", findingsFor("correctness", 4)),
        ),
      ],
      transformContext(diffPathsFor([{ role: "correctness", count: 4 }])),
    );
    const [first, second, rejected, last] = normalized.candidates;
    const report = judgeReport({
      summary: "Two findings require action.",
      accepted: [
        acceptedFor(last!),
        acceptedFor(first!, [first!.candidateId, second!.candidateId]),
      ],
      rejected: [rejectedFor(rejected!)],
    });

    const output = await compileReviewReport(
      compilerInput(normalized, report),
      transformContext(diffPathsFor([{ role: "correctness", count: 4 }])),
    );
    expect(output.summary).toEqual({
      kind: "summary",
      body: "Two findings require action.",
    });
    expect(output.findings).toHaveLength(2);
    expect(output.findings[0]!.body).toStartWith(
      `${last!.severity}: ${last!.title}`,
    );
    expect(output.findings[1]!.body).toStartWith(
      `${first!.severity}: ${first!.title}`,
    );
    expect(
      output.findings.map((finding) => finding.body).join("\n"),
    ).not.toContain(rejected!.title);
    const outputItems = [output.summary, ...output.findings];
    expect(
      prReviewReportContract.validateResult(outputItems, {
        diffLineIndex: transformContext(
          diffPathsFor([{ role: "correctness", count: 4 }]),
        ).diffLineIndex,
      }),
    ).toMatchObject({ ok: true });
    expect(canonicalWorkflowPlanJson(output)).toBeString();
  });

  test("accepts Judge field rewrites when an accepted anchor matches a referenced candidate", async () => {
    const context = transformContext(
      diffPathsFor([{ role: "correctness", count: 2 }]),
    );
    const normalized = normalize(
      [
        resolvedCandidate(
          "correctness",
          candidatesResult("correctness", findingsFor("correctness", 2)),
        ),
      ],
      context,
    );
    const [first, second] = normalized.candidates;
    const rewritten = {
      ...acceptedFor(first!, [first!.candidateId, second!.candidateId]),
      severity: "low" as const,
      title: "Rewritten publication title",
      body: "The Judge rewrote the impact and trigger for the same anchor.",
      evidence: ["src/correctness-1.ts:1", "src/correctness-2.ts:2"],
      confidence: 0.42,
    };

    const output = await compileReviewReport(
      compilerInput(normalized, judgeReport({ accepted: [rewritten] })),
      context,
    );

    expect(output.findings).toHaveLength(1);
    expect(output.findings[0]).toMatchObject({
      kind: "finding",
      path: first!.path,
      line: first!.line,
    });
    expect(output.findings[0]!.body).toContain(
      "low: Rewritten publication title",
    );
    expect(output.findings[0]!.body).toContain(
      "The Judge rewrote the impact and trigger for the same anchor.",
    );
    expect(output.findings[0]!.body).toContain(
      "src/correctness-1.ts:1, src/correctness-2.ts:2",
    );
    expect(
      prReviewReportContract.validateResult(
        [output.summary, ...output.findings],
        { diffLineIndex: context.diffLineIndex },
      ),
    ).toMatchObject({ ok: true });
  });

  test("rejects unknown, duplicate, invented, and incorrectly ordered Judge fields", async () => {
    const normalized = normalize(
      [
        resolvedCandidate(
          "correctness",
          candidatesResult("correctness", findingsFor("correctness", 2)),
        ),
      ],
      transformContext(diffPathsFor([{ role: "correctness", count: 2 }])),
    );
    const [first, second] = normalized.candidates;
    const valid = acceptedFor(first!);
    const context = transformContext(
      diffPathsFor([{ role: "correctness", count: 2 }]),
    );
    const invalidReports = [
      judgeReport({
        accepted: [
          {
            ...valid,
            candidateIds: [
              first!.candidateId,
              "review:ffffffffffffffffffffffffffffffff",
            ],
          },
          acceptedFor(second!),
        ],
      }),
      judgeReport({
        accepted: [valid, acceptedFor(second!)],
        rejected: [rejectedFor(first!)],
      }),
      judgeReport({
        accepted: [{ ...valid, path: second!.path }],
        rejected: [rejectedFor(second!)],
      }),
      judgeReport({
        accepted: [
          {
            ...valid,
            line: second!.line,
            lineEnd: second!.lineEnd,
          },
        ],
        rejected: [rejectedFor(second!)],
      }),
      judgeReport({
        accepted: [{ ...valid, lineEnd: second!.lineEnd }],
        rejected: [rejectedFor(second!)],
      }),
      judgeReport({
        accepted: [{ ...valid, category: "tests" }],
        rejected: [rejectedFor(second!)],
      }),
      judgeReport({
        accepted: [
          acceptedFor(second!, [second!.candidateId, first!.candidateId]),
        ],
      }),
      judgeReport({ accepted: [valid] }),
    ];

    for (const report of invalidReports) {
      await expect(
        compileReviewReport(compilerInput(normalized, report), context),
      ).rejects.toMatchObject({
        code: "TRANSFORM_INVARIANT_VIOLATION",
      });
    }
  });

  test("rejects more accepted findings than the publisher limit", async () => {
    const normalized = normalize(
      [
        resolvedCandidate(
          "correctness",
          candidatesResult("correctness", findingsFor("correctness", 13)),
        ),
        resolvedCandidate(
          "tests",
          candidatesResult("tests", findingsFor("tests", 13)),
        ),
      ],
      transformContext(
        diffPathsFor([
          { role: "correctness", count: 13 },
          { role: "tests", count: 13 },
        ]),
      ),
    );
    expect(normalized.candidates.length).toBe(MAX_ACCEPTED_REVIEW_FINDINGS + 1);
    const context = transformContext(
      diffPathsFor([
        { role: "correctness", count: 13 },
        { role: "tests", count: 13 },
      ]),
    );
    const atLimitReport = judgeReport({
      accepted: normalized.candidates
        .slice(0, MAX_ACCEPTED_REVIEW_FINDINGS)
        .map((candidate) => acceptedFor(candidate)),
      rejected: [rejectedFor(normalized.candidates.at(-1)!)],
    });
    const atLimit = await compileReviewReport(
      compilerInput(normalized, atLimitReport),
      context,
    );
    expect(atLimit.findings).toHaveLength(MAX_ACCEPTED_REVIEW_FINDINGS);

    const overLimitReport = judgeReport({
      accepted: normalized.candidates.map((candidate) =>
        acceptedFor(candidate),
      ),
    });
    await expect(
      compileReviewReport(compilerInput(normalized, overLimitReport), context),
    ).rejects.toMatchObject({ code: "TRANSFORM_LIMIT_EXCEEDED" });
  });

  test("rechecks normalized candidate paths immediately before compilation", async () => {
    const normalized = normalize([
      resolvedCandidate(
        "correctness",
        candidatesResult("correctness", [finding("correctness")]),
      ),
    ]);
    const candidate = {
      ...normalized.candidates[0]!,
      path: "src/tampered.ts",
      candidateId: "",
    };
    candidate.candidateId = computeNormalizedCandidateId(candidate);
    const tampered: NormalizedCandidatesResult = {
      ...normalized,
      candidates: [candidate],
    };
    const report = judgeReport({ accepted: [acceptedFor(candidate)] });

    await expect(
      compileReviewReport(compilerInput(tampered, report), transformContext()),
    ).rejects.toMatchObject({ code: "TRANSFORM_INVARIANT_VIOLATION" });
  });

  test("revalidates tampered line ranges against the immutable diff before compilation", async () => {
    const normalized = normalize([
      resolvedCandidate(
        "correctness",
        candidatesResult("correctness", [finding("correctness")]),
      ),
    ]);
    const candidate = {
      ...normalized.candidates[0]!,
      lineEnd: 2_001,
      candidateId: "",
    };
    candidate.candidateId = computeNormalizedCandidateId(candidate);
    const tampered: NormalizedCandidatesResult = {
      ...normalized,
      candidates: [candidate],
    };

    await expect(
      compileReviewReport(
        compilerInput(
          tampered,
          judgeReport({ accepted: [acceptedFor(candidate)] }),
        ),
        transformContext(),
      ),
    ).rejects.toMatchObject({ code: "TRANSFORM_INVARIANT_VIOLATION" });
  });

  test("compiles summary-only output without invoking any GitHub publication", async () => {
    const normalized = normalize([
      resolvedCandidate(
        "correctness",
        candidatesResult("correctness", [], "No actionable findings."),
      ),
    ]);
    const report = judgeReport({ summary: "No actionable findings." });
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const output = await compileReviewReport(
        compilerInput(normalized, report),
        transformContext(),
      );
      expect(output).toEqual({
        summary: {
          kind: "summary",
          body: "No actionable findings.",
        },
        findings: [],
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("redacts Judge text and does not echo rejected or invented content", async () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const normalized = normalize([
      resolvedCandidate(
        "correctness",
        candidatesResult("correctness", [finding("correctness")]),
      ),
    ]);
    const candidate = normalized.candidates[0]!;
    const rewritten = await compileReviewReport(
      compilerInput(
        normalized,
        judgeReport({
          summary: `Final summary ${secret}`,
          accepted: [
            { ...acceptedFor(candidate), body: `Rewritten ${secret}` },
          ],
        }),
      ),
      transformContext(),
    );
    expect(JSON.stringify(rewritten)).not.toContain(secret);

    let thrown: unknown;
    try {
      await compileReviewReport(
        compilerInput(
          normalized,
          judgeReport({
            accepted: [
              {
                ...acceptedFor(candidate),
                path: "src/invented.ts",
                body: `Invented ${secret}`,
              },
            ],
          }),
        ),
        transformContext(),
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "TRANSFORM_INVARIANT_VIOLATION" });
    expect(JSON.stringify(thrown)).not.toContain(secret);
  });

  test("keeps the specialist Result MCP contract aligned at 20 findings", async () => {
    const itemsFor = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        finding("correctness", {
          line: index + 1,
          lineEnd: index + 1,
          title: `contract finding ${index + 1}`,
        }),
      );
    const context = {
      role: "correctness" as const,
      diffLineIndex: transformContext().diffLineIndex,
    };
    const twenty = await reviewCandidatesContract.validateResult(
      [
        { kind: "summary", summary: "contract summary" } as const,
        ...itemsFor(MAX_REVIEW_CANDIDATES_PER_SPECIALIST),
      ],
      context,
    );
    expect(twenty).toMatchObject({ ok: true });
    if (twenty.ok) expect(twenty.value.findings).toHaveLength(20);

    const twentyOne = await reviewCandidatesContract.validateResult(
      [
        { kind: "summary", summary: "contract summary" } as const,
        ...itemsFor(MAX_REVIEW_CANDIDATES_PER_SPECIALIST + 1),
      ],
      context,
    );
    expect(twentyOne).toMatchObject({ ok: false, code: "limit-exceeded" });
  });
});

describe("transform registry", () => {
  test("registers the two supported handlers and executes the Normalizer", async () => {
    expect(TRANSFORM_REGISTRY.has(REVIEW_NORMALIZER_HANDLER_ID)).toBe(true);
    expect(TRANSFORM_REGISTRY.has(REVIEW_REPORT_COMPILER_HANDLER_ID)).toBe(
      true,
    );
    expect(
      TRANSFORM_REGISTRY.get(REVIEW_REPORT_COMPILER_HANDLER_ID),
    ).toMatchObject({
      inputContracts: {
        report: REVIEW_JUDGE_REPORT_CONTRACT_ID,
        candidates: NORMALIZED_CANDIDATES_CONTRACT_ID,
      },
      outputContract: PR_REVIEW_REPORT_CONTRACT_ID,
    });
    const output = await TRANSFORM_REGISTRY.execute(
      REVIEW_NORMALIZER_HANDLER_ID,
      {
        candidates: [
          resolvedCandidate(
            "correctness",
            candidatesResult("correctness", [], "No findings."),
          ),
        ],
      },
      transformContext(),
    );
    expect(output).toMatchObject({
      version: 1,
      reports: [
        { role: "correctness", summary: "No findings.", candidateCount: 0 },
      ],
      candidates: [],
    });
  });

  test("fails closed for unsupported handlers and mismatched contracts", async () => {
    expect(
      () =>
        new TransformRegistry({
          handlers: [
            {
              id: "unsupported-handler@1",
              inputContracts: {},
              outputContract: PR_REVIEW_REPORT_CONTRACT_ID,
              execute: () => undefined,
            },
          ],
        }),
    ).toThrow(
      expect.objectContaining({ code: "TRANSFORM_INPUT_CONTRACT_MISMATCH" }),
    );

    const normalizer = DEFAULT_TRANSFORM_HANDLERS.find(
      ({ id }) => id === REVIEW_NORMALIZER_HANDLER_ID,
    )!;
    expect(
      () =>
        new TransformRegistry({
          handlers: [
            {
              ...normalizer,
              outputContract: PR_REVIEW_REPORT_CONTRACT_ID,
            },
          ],
        }),
    ).toThrow(
      expect.objectContaining({ code: "TRANSFORM_INPUT_CONTRACT_MISMATCH" }),
    );

    await expect(
      TRANSFORM_REGISTRY.execute("unknown-handler@1", {}, transformContext()),
    ).rejects.toMatchObject({ code: "TRANSFORM_INPUT_CONTRACT_MISMATCH" });

    await expect(
      TRANSFORM_REGISTRY.execute(
        REVIEW_NORMALIZER_HANDLER_ID,
        { candidates: [resolvedCandidate("correctness", null)] },
        { diffLineIndex: {} } as never,
      ),
    ).rejects.toMatchObject({ code: "TRANSFORM_CONTEXT_INVALID" });
  });
});
