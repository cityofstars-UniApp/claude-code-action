import { z } from "zod";

import {
  prReviewReportContract,
  type PrReviewReportItem,
  type PrReviewReportResult,
} from "../mcp/result-contracts";
import {
  MAX_FINDING_CHARS,
  MAX_SUMMARY_CHARS,
} from "../shared/pr-review-limits";
import {
  nodeIdSchema,
  nodeStatusSchema,
  nodeTypeSchema,
  outputNameSchema,
} from "./node-meta";
import {
  computeNormalizedCandidateId,
  computeSourceCandidateId,
  MAX_ACCEPTED_REVIEW_FINDINGS,
  MAX_NORMALIZED_REVIEW_CANDIDATES,
  MAX_REVIEW_CANDIDATES_PER_SPECIALIST,
  NORMALIZED_CANDIDATES_CONTRACT_ID,
  normalizeReviewTransformText,
  parseNormalizedCandidatesInput,
  parseNormalizedCandidatesResult,
  ReviewTransformError,
  safeTransformIssues,
  safeTransformZodIssue,
  compareReviewRoles,
  compareReviewText,
  type NormalizedCandidatesResult,
  type NormalizedReviewCandidate,
  type ResolvedReviewCandidateInput,
  type ResolvedTransformResult,
  type ReviewTransformContext,
} from "./review-transform-contracts";
import {
  REVIEW_CANDIDATES_CONTRACT_ID,
  REVIEW_JUDGE_REPORT_CONTRACT_ID as STAGE_REVIEW_JUDGE_REPORT_CONTRACT_ID,
  REVIEW_REJECTION_REASONS,
  REVIEW_SEVERITIES,
  REVIEW_SPECIALIST_ROLES,
  reviewCandidatesContract,
  reviewLineRangeIsVisible,
  type ReviewCandidatesResult,
  type ReviewCandidateFindingItem,
  type ReviewJudgeAccepted,
  type ReviewSpecialistRole,
} from "./review-stage-contracts";
import { wholeResultRefSchema } from "./workflow-schema";

const resolvedResultSchema = z
  .object({
    ref: z.string().min(1).max(192),
    nodeId: nodeIdSchema,
    nodeType: nodeTypeSchema,
    outputName: outputNameSchema,
    contractId: z.string().min(1).max(128),
    status: nodeStatusSchema,
    value: z.unknown(),
  })
  .strict();

const resolvedCandidateSchema = z
  .object({
    ref: z.string().min(1).max(192),
    nodeId: nodeIdSchema,
    nodeType: nodeTypeSchema,
    outputName: outputNameSchema,
    contractId: z.string().min(1).max(128),
    status: nodeStatusSchema,
    value: z.unknown(),
    role: z.enum(REVIEW_SPECIALIST_ROLES),
  })
  .strict();

const normalizerInputSchema = z
  .object({
    candidates: z.array(z.unknown()).min(1).max(REVIEW_SPECIALIST_ROLES.length),
  })
  .strict();

const rawReviewCandidatesEnvelopeSchema = z
  .object({
    summary: z.unknown(),
    findings: z
      .array(z.unknown())
      .max(MAX_REVIEW_CANDIDATES_PER_SPECIALIST + 1),
  })
  .strict();

const rawReviewCandidateFindingSchema = z
  .object({
    kind: z.literal("finding"),
    path: z.string().min(1),
    line: z.number(),
    lineEnd: z.number(),
    severity: z.enum(REVIEW_SEVERITIES),
    category: z.enum(REVIEW_SPECIALIST_ROLES),
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(MAX_FINDING_CHARS),
    evidence: z.array(z.string().min(1).max(512)).min(1).max(12),
    confidence: z.number().min(0).max(1),
  })
  .strict();

const compilerInputSchema = z
  .object({
    report: z.unknown(),
    candidates: z.unknown(),
  })
  .strict();

const positiveLineSchema = z
  .number()
  .refine(
    (value) => Number.isSafeInteger(value) && value > 0,
    "expected a positive safe integer",
  );
const confidenceSchema = z.number().min(0).max(1);
const evidenceSchema = z.array(z.string().min(1).max(512)).min(1).max(12);

const judgeAcceptedSchema = z
  .object({
    candidateIds: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(MAX_NORMALIZED_REVIEW_CANDIDATES),
    path: z.string().min(1),
    line: positiveLineSchema,
    lineEnd: positiveLineSchema,
    severity: z.enum(REVIEW_SEVERITIES),
    category: z.enum(REVIEW_SPECIALIST_ROLES),
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(MAX_FINDING_CHARS),
    evidence: evidenceSchema,
    confidence: confidenceSchema,
  })
  .strict();

const judgeReportEnvelopeSchema = z
  .object({
    kind: z.literal("report"),
    report: z
      .object({
        version: z.literal(1),
        summary: z.string().min(1).max(MAX_SUMMARY_CHARS),
        accepted: z
          .array(judgeAcceptedSchema)
          .max(MAX_NORMALIZED_REVIEW_CANDIDATES),
        rejected: z
          .array(
            z
              .object({
                candidateId: z.string().min(1).max(64),
                reason: z.enum(REVIEW_REJECTION_REASONS),
                detail: z.string().min(1).max(1024),
              })
              .strict(),
          )
          .max(MAX_NORMALIZED_REVIEW_CANDIDATES),
        coverage: z
          .object({
            degraded: z.boolean(),
            missingRoles: z
              .array(z.enum(REVIEW_SPECIALIST_ROLES))
              .max(REVIEW_SPECIALIST_ROLES.length),
            notes: z.string().max(2048),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

interface CandidateDraft {
  readonly candidate: NormalizedReviewCandidate;
  readonly sourceId: string;
}

interface CandidateGroup {
  readonly candidateId: string;
  readonly drafts: readonly CandidateDraft[];
}

function issueFromZod(
  error: z.ZodError,
  prefix: string,
): readonly { readonly path: string; readonly message: string }[] {
  return error.issues
    .slice(0, 16)
    .map((issue) => safeTransformZodIssue(issue, prefix));
}

function inputMismatch(
  path: string,
  message: string,
  issues: readonly { readonly path: string; readonly message: string }[] = [],
): never {
  throw new ReviewTransformError(
    "TRANSFORM_INPUT_CONTRACT_MISMATCH",
    path,
    message,
    issues,
  );
}

function invariant(path: string, message: string): never {
  throw new ReviewTransformError(
    "TRANSFORM_INVARIANT_VIOLATION",
    path,
    message,
  );
}

function requireTransformContext(context: ReviewTransformContext): void {
  if (
    typeof context !== "object" ||
    context === null ||
    !(context.diffLineIndex instanceof Map)
  ) {
    throw new ReviewTransformError(
      "TRANSFORM_CONTEXT_INVALID",
      "context",
      "The transform context is invalid.",
    );
  }
}

function parseResolvedResult(
  value: unknown,
  path: string,
): ResolvedTransformResult {
  const parsed = resolvedResultSchema.safeParse(value);
  if (!parsed.success)
    inputMismatch(
      path,
      "A resolved transform input is invalid.",
      issueFromZod(parsed.error, path),
    );
  const result = parsed.data;
  if (!wholeResultRefSchema.safeParse(result.ref).success) {
    inputMismatch(path, "A transform input reference is invalid.");
  }
  const parts = result.ref.split(".");
  if (parts[1] !== result.nodeId || parts[2] !== result.outputName) {
    invariant(path, "A transform input reference does not match its identity.");
  }
  return Object.freeze({
    ref: result.ref,
    nodeId: result.nodeId,
    nodeType: result.nodeType,
    outputName: result.outputName,
    contractId: result.contractId,
    status: result.status,
    value: result.value,
  });
}

function parseResolvedCandidate(
  value: unknown,
  path: string,
): ResolvedReviewCandidateInput {
  const parsed = resolvedCandidateSchema.safeParse(value);
  if (!parsed.success)
    inputMismatch(
      path,
      "A resolved specialist input is invalid.",
      issueFromZod(parsed.error, path),
    );
  const result = parseResolvedResult(
    {
      ref: parsed.data.ref,
      nodeId: parsed.data.nodeId,
      nodeType: parsed.data.nodeType,
      outputName: parsed.data.outputName,
      contractId: parsed.data.contractId,
      status: parsed.data.status,
      value: parsed.data.value,
    },
    path,
  );
  return Object.freeze({
    ...result,
    role: parsed.data.role,
    value: result.value as ReviewCandidatesResult | null,
  });
}

function requireSucceededResult<T>(
  input: ResolvedTransformResult<T>,
  expectedContract: string,
  expectedNodeType: "agent" | "reduce",
  path: string,
): T {
  if (input.status !== "succeeded") {
    throw new ReviewTransformError(
      "TRANSFORM_INPUT_UNAVAILABLE",
      path,
      "A required transform input is not successfully finalized.",
    );
  }
  if (input.contractId !== expectedContract) {
    inputMismatch(path, "A transform input has an unexpected contract.");
  }
  if (input.nodeType !== expectedNodeType) {
    invariant(path, "A transform input comes from an unexpected node type.");
  }
  if (input.value === null) {
    inputMismatch(path, "A succeeded transform input has no value.");
  }
  return input.value as T;
}

function validateCandidateResult(
  value: unknown,
  role: ReviewSpecialistRole,
  context: ReviewTransformContext,
): {
  readonly summary: string;
  readonly findings: readonly ReviewCandidateFindingItem[];
} {
  const envelope = rawReviewCandidatesEnvelopeSchema.safeParse(value);
  if (!envelope.success) {
    inputMismatch(
      "candidates",
      "A specialist candidate result is not valid.",
      issueFromZod(envelope.error, "candidates"),
    );
  }
  if (envelope.data.findings.length > MAX_REVIEW_CANDIDATES_PER_SPECIALIST) {
    throw new ReviewTransformError(
      "TRANSFORM_LIMIT_EXCEEDED",
      "candidates",
      "A specialist exceeded the per-specialist candidate limit.",
    );
  }
  const summary = reviewCandidatesContract.validateItem(
    { kind: "summary", summary: envelope.data.summary },
    { role, diffLineIndex: context.diffLineIndex },
  );
  if (!summary.ok) {
    inputMismatch(
      "candidates.summary",
      "A specialist summary is not valid.",
      safeTransformIssues(summary.issues, "candidates.summary"),
    );
  }
  const findings: ReviewCandidateFindingItem[] = [];
  for (const [index, raw] of envelope.data.findings.entries()) {
    const parsed = rawReviewCandidateFindingSchema.safeParse(raw);
    if (!parsed.success) {
      inputMismatch(
        `candidates.findings.${index}`,
        "A specialist finding is not valid.",
        issueFromZod(parsed.error, `candidates.findings.${index}`),
      );
    }
    const finding = reviewCandidatesContract.validateItem(parsed.data, {
      role,
      diffLineIndex: context.diffLineIndex,
    });
    if (!finding.ok) {
      inputMismatch(
        `candidates.findings.${index}`,
        "A specialist finding failed Host validation.",
        safeTransformIssues(finding.issues, `candidates.findings.${index}`),
      );
    }
    if (finding.value.kind !== "finding")
      invariant("candidates.findings", "A validated finding changed kind.");
    findings.push(finding.value);
  }
  if (summary.value.kind !== "summary")
    invariant("candidates.summary", "A validated summary changed kind.");
  return Object.freeze({
    summary: summary.value.summary,
    findings: Object.freeze(findings),
  });
}

function compareDraftPrimary(
  left: CandidateDraft,
  right: CandidateDraft,
): number {
  if (left.candidate.confidence !== right.candidate.confidence)
    return right.candidate.confidence - left.candidate.confidence;
  if (left.candidate.evidence.length !== right.candidate.evidence.length)
    return right.candidate.evidence.length - left.candidate.evidence.length;
  const roleDifference = compareReviewRoles(
    left.candidate.role,
    right.candidate.role,
  );
  if (roleDifference !== 0) return roleDifference;
  const sourceDifference = compareReviewText(left.sourceId, right.sourceId);
  if (sourceDifference !== 0) return sourceDifference;
  return compareReviewText(
    JSON.stringify(left.candidate),
    JSON.stringify(right.candidate),
  );
}

function finalizeCandidateGroup(
  group: CandidateGroup,
): NormalizedReviewCandidate {
  const first = group.drafts[0]!;
  if (
    group.drafts.some((draft) => draft.candidate.body !== first.candidate.body)
  ) {
    invariant(
      "candidates",
      "The same candidate ID resolved to conflicting candidate bodies.",
    );
  }
  const primary = [...group.drafts].sort(compareDraftPrimary)[0]!;
  const evidence = [
    ...new Set(group.drafts.flatMap(({ candidate }) => candidate.evidence)),
  ]
    .sort(compareReviewText)
    .slice(0, 12);
  const sourceCandidateIds = [
    ...new Set(group.drafts.map(({ sourceId }) => sourceId)),
  ].sort(compareReviewText);
  return Object.freeze({
    ...primary.candidate,
    candidateId: group.candidateId,
    sourceCandidateIds: Object.freeze(sourceCandidateIds),
    evidence: Object.freeze(evidence),
  });
}

export function normalizeReviewCandidates(
  input: unknown,
  context: ReviewTransformContext,
): NormalizedCandidatesResult {
  requireTransformContext(context);
  const parsed = normalizerInputSchema.safeParse(input);
  if (!parsed.success) {
    inputMismatch(
      "input",
      "The review Normalizer input is invalid.",
      issueFromZod(parsed.error, "input"),
    );
  }
  const seenRoles = new Set<ReviewSpecialistRole>();
  const seenRefs = new Set<string>();
  const seenNodes = new Set<string>();
  const reports: Array<{
    readonly role: ReviewSpecialistRole;
    readonly summary: string;
  }> = [];
  const groups = new Map<string, CandidateGroup>();
  let inputCandidates = 0;

  for (const [index, raw] of parsed.data.candidates.entries()) {
    const resolved = parseResolvedCandidate(raw, `input.candidates.${index}`);
    if (
      seenRoles.has(resolved.role) ||
      seenRefs.has(resolved.ref) ||
      seenNodes.has(resolved.nodeId)
    ) {
      invariant(
        "candidates",
        "Specialist bindings must use unique roles, nodes, and references.",
      );
    }
    seenRoles.add(resolved.role);
    seenRefs.add(resolved.ref);
    seenNodes.add(resolved.nodeId);
    if (resolved.status === "skipped") {
      if (resolved.value !== null) {
        inputMismatch(
          `input.candidates.${index}.value`,
          "A skipped specialist must resolve to null.",
        );
      }
      continue;
    }
    const result = requireSucceededResult(
      resolved,
      REVIEW_CANDIDATES_CONTRACT_ID,
      "agent",
      `input.candidates.${index}`,
    );
    const candidateResult = validateCandidateResult(
      result,
      resolved.role,
      context,
    );
    inputCandidates += candidateResult.findings.length;
    reports.push(
      Object.freeze({
        role: resolved.role,
        summary: candidateResult.summary,
      }),
    );
    for (const finding of candidateResult.findings) {
      const candidateId = computeNormalizedCandidateId(finding);
      const sourceId = computeSourceCandidateId({
        ...finding,
        role: resolved.role,
        nodeId: resolved.nodeId,
      });
      const draft = Object.freeze({
        candidate: Object.freeze({
          candidateId,
          sourceCandidateIds: Object.freeze([sourceId]),
          role: resolved.role,
          path: finding.path,
          line: finding.line,
          lineEnd: finding.lineEnd,
          severity: finding.severity,
          title: finding.title,
          body: finding.body,
          evidence: Object.freeze([...finding.evidence]),
          confidence: finding.confidence,
        }),
        sourceId,
      }) satisfies CandidateDraft;
      const group = groups.get(candidateId);
      if (group === undefined) {
        groups.set(
          candidateId,
          Object.freeze({ candidateId, drafts: [draft] }),
        );
      } else {
        groups.set(
          candidateId,
          Object.freeze({
            candidateId,
            drafts: Object.freeze([...group.drafts, draft]),
          }),
        );
      }
    }
  }

  if (inputCandidates > MAX_NORMALIZED_REVIEW_CANDIDATES) {
    throw new ReviewTransformError(
      "TRANSFORM_LIMIT_EXCEEDED",
      "candidates",
      "The review Normalizer input exceeds the global candidate limit.",
    );
  }

  const finalized = [...groups.values()].map(finalizeCandidateGroup);
  if (finalized.length > MAX_NORMALIZED_REVIEW_CANDIDATES) {
    throw new ReviewTransformError(
      "TRANSFORM_LIMIT_EXCEEDED",
      "candidates",
      "The normalized review exceeds the global candidate limit.",
    );
  }
  finalized.sort(
    (left, right) =>
      compareReviewRoles(left.role, right.role) ||
      compareReviewText(left.candidateId, right.candidateId),
  );
  reports.sort((left, right) => compareReviewRoles(left.role, right.role));
  const reportCounts = new Map<ReviewSpecialistRole, number>();
  for (const candidate of finalized) {
    reportCounts.set(
      candidate.role,
      (reportCounts.get(candidate.role) ?? 0) + 1,
    );
  }
  return parseNormalizedCandidatesResult({
    version: 1,
    reports: reports.map((report) =>
      Object.freeze({
        ...report,
        candidateCount: reportCounts.get(report.role) ?? 0,
      }),
    ),
    candidates: finalized,
    stats: {
      inputReports: reports.length,
      inputCandidates,
      outputCandidates: finalized.length,
    },
  });
}

function candidateMatchesAccepted(
  candidate: NormalizedReviewCandidate,
  accepted: ReviewJudgeAccepted,
): boolean {
  return (
    candidate.path === accepted.path &&
    candidate.line === accepted.line &&
    candidate.lineEnd === accepted.lineEnd &&
    candidate.severity === accepted.severity &&
    candidate.role === accepted.category &&
    candidate.title === accepted.title &&
    candidate.body === accepted.body &&
    candidate.confidence === accepted.confidence &&
    candidate.evidence.length === accepted.evidence.length &&
    candidate.evidence.every(
      (evidence, index) => evidence === accepted.evidence[index],
    )
  );
}

function composeFindingBody(accepted: ReviewJudgeAccepted): string {
  const body = `${accepted.severity}: ${accepted.title}\n\n${accepted.body}\n\nEvidence: ${accepted.evidence.join(", ")}`;
  if (body.length > MAX_FINDING_CHARS) {
    throw new ReviewTransformError(
      "TRANSFORM_LIMIT_EXCEEDED",
      "report.accepted",
      "An accepted finding exceeds the publication body limit.",
    );
  }
  return body;
}

export async function compileReviewReport(
  input: unknown,
  context: ReviewTransformContext,
): Promise<PrReviewReportResult> {
  requireTransformContext(context);
  const parsedInput = compilerInputSchema.safeParse(input);
  if (!parsedInput.success) {
    inputMismatch(
      "input",
      "The review report compiler input is invalid.",
      issueFromZod(parsedInput.error, "input"),
    );
  }
  const reportInput = parseResolvedResult(
    parsedInput.data.report,
    "input.report",
  );
  const candidateInput = parseResolvedResult(
    parsedInput.data.candidates,
    "input.candidates",
  );
  const reportValue = requireSucceededResult(
    reportInput,
    STAGE_REVIEW_JUDGE_REPORT_CONTRACT_ID,
    "agent",
    "input.report",
  );
  const normalizedValue = requireSucceededResult(
    candidateInput,
    NORMALIZED_CANDIDATES_CONTRACT_ID,
    "reduce",
    "input.candidates",
  );
  const candidates = parseNormalizedCandidatesInput(normalizedValue);
  for (const [index, candidate] of candidates.candidates.entries()) {
    const ranges = context.diffLineIndex.get(candidate.path);
    if (
      ranges === undefined ||
      !reviewLineRangeIsVisible(ranges, candidate.line, candidate.lineEnd)
    ) {
      throw new ReviewTransformError(
        "TRANSFORM_INVARIANT_VIOLATION",
        `input.candidates.${index}`,
        "A normalized candidate no longer matches the immutable review diff.",
      );
    }
  }
  const parsedReport = judgeReportEnvelopeSchema.safeParse({
    kind: "report",
    report: reportValue,
  });
  if (!parsedReport.success) {
    invariant(
      "report",
      "The Judge report failed its publication-time contract recheck.",
    );
  }
  const report = parsedReport.data.report;
  if (report.accepted.length > MAX_ACCEPTED_REVIEW_FINDINGS) {
    throw new ReviewTransformError(
      "TRANSFORM_LIMIT_EXCEEDED",
      "report.accepted",
      "The Judge accepted more findings than the publisher permits.",
    );
  }
  if (
    new Set(report.coverage.missingRoles).size !==
    report.coverage.missingRoles.length
  ) {
    invariant(
      "report.coverage.missingRoles",
      "Judge coverage roles must be unique.",
    );
  }

  const candidateById = new Map(
    candidates.candidates.map((candidate, index) => [
      candidate.candidateId,
      { candidate, index },
    ]),
  );
  const adjudicated = new Set<string>();
  const acceptedFindings: PrReviewReportItem[] = [];
  for (const [index, accepted] of report.accepted.entries()) {
    if (new Set(accepted.candidateIds).size !== accepted.candidateIds.length) {
      invariant(
        `report.accepted.${index}.candidateIds`,
        "Accepted candidate IDs must be unique within a group.",
      );
    }
    const referenced: NormalizedReviewCandidate[] = [];
    let priorIndex = -1;
    for (const candidateId of accepted.candidateIds) {
      if (adjudicated.has(candidateId)) {
        invariant(
          `report.accepted.${index}.candidateIds`,
          "A candidate must be adjudicated exactly once.",
        );
      }
      adjudicated.add(candidateId);
      const entry = candidateById.get(candidateId);
      if (entry === undefined) {
        invariant(
          `report.accepted.${index}.candidateIds`,
          "The Judge accepted an unknown candidate ID.",
        );
      }
      if (entry.index <= priorIndex) {
        invariant(
          `report.accepted.${index}.candidateIds`,
          "Accepted candidate IDs must be in normalized candidate order.",
        );
      }
      priorIndex = entry.index;
      referenced.push(entry.candidate);
    }
    if (
      !referenced.some((candidate) =>
        candidateMatchesAccepted(candidate, accepted),
      )
    ) {
      invariant(
        `report.accepted.${index}`,
        "Accepted fields must copy one referenced candidate without rewriting it.",
      );
    }
    acceptedFindings.push(
      Object.freeze({
        kind: "finding" as const,
        path: accepted.path,
        line: accepted.line,
        body: composeFindingBody(accepted),
      }),
    );
  }
  for (const [index, rejected] of report.rejected.entries()) {
    if (adjudicated.has(rejected.candidateId)) {
      invariant(
        `report.rejected.${index}.candidateId`,
        "A candidate must be adjudicated exactly once.",
      );
    }
    adjudicated.add(rejected.candidateId);
    if (!candidateById.has(rejected.candidateId)) {
      invariant(
        `report.rejected.${index}.candidateId`,
        "The Judge rejected an unknown candidate ID.",
      );
    }
  }
  for (const candidateId of candidateById.keys()) {
    if (!adjudicated.has(candidateId)) {
      invariant("report", "The Judge did not adjudicate every candidate.");
    }
  }

  const summaryBody = normalizeReviewTransformText(report.summary);
  if (summaryBody.length === 0) {
    invariant("report.summary", "The final review summary is empty.");
  }
  const summary = prReviewReportContract.validateItem(
    { kind: "summary", body: summaryBody },
    { diffLineIndex: context.diffLineIndex },
  );
  if (!summary.ok) {
    throw new ReviewTransformError(
      "TRANSFORM_OUTPUT_INVALID",
      "report.summary",
      "The final review summary failed publication validation.",
      safeTransformIssues(summary.issues, "report.summary"),
    );
  }
  const validatedFindings: PrReviewReportItem[] = [];
  for (const [index, finding] of acceptedFindings.entries()) {
    const validated = prReviewReportContract.validateItem(finding, {
      diffLineIndex: context.diffLineIndex,
    });
    if (!validated.ok) {
      throw new ReviewTransformError(
        "TRANSFORM_OUTPUT_INVALID",
        `report.findings.${index}`,
        "A final review finding failed publication validation.",
        safeTransformIssues(validated.issues, `report.findings.${index}`),
      );
    }
    validatedFindings.push(validated.value);
  }
  const output = await prReviewReportContract.validateResult(
    [summary.value, ...validatedFindings],
    { diffLineIndex: context.diffLineIndex },
  );
  if (!output.ok) {
    throw new ReviewTransformError(
      "TRANSFORM_OUTPUT_INVALID",
      "report",
      "The compiled review report failed its output contract.",
      safeTransformIssues(output.issues, "report"),
    );
  }
  return Object.freeze({
    summary: output.value.summary,
    findings: Object.freeze(
      output.value.findings.map((finding) => Object.freeze(finding)),
    ),
  });
}
