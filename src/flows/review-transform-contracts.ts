import { createHash } from "node:crypto";

import { z } from "zod";

import { redactSecrets, sanitizeContent } from "../github/utils/sanitizer";
import {
  MAX_FINDING_CHARS,
  MAX_PR_AGENT_REVIEW_FINDINGS,
  MAX_SUMMARY_CHARS,
} from "../shared/pr-review-limits";
import type { LineRangeIndex } from "../shared/line-ranges";
import type { NodeMeta, NodeType } from "./node-meta";
import {
  REVIEW_SPECIALIST_ROLES,
  REVIEW_SEVERITIES,
  type ReviewCandidatesResult,
  type ReviewSeverity,
  type ReviewSpecialistRole,
} from "./review-stage-contracts";
import { deepFreezeWorkflowPlan } from "./workflow-plan";

export const REVIEW_NORMALIZER_HANDLER_ID = "review-normalizer@1" as const;
export const REVIEW_REPORT_COMPILER_HANDLER_ID =
  "review-report-compiler@1" as const;
export const NORMALIZED_CANDIDATES_CONTRACT_ID =
  "normalized-candidates@1" as const;
export const MAX_REVIEW_CANDIDATES_PER_SPECIALIST = 20;
export const MAX_NORMALIZED_REVIEW_CANDIDATES =
  REVIEW_SPECIALIST_ROLES.length * MAX_REVIEW_CANDIDATES_PER_SPECIALIST;
export const MAX_ACCEPTED_REVIEW_FINDINGS = MAX_PR_AGENT_REVIEW_FINDINGS;

export const TRANSFORM_ERROR_CODES = [
  "TRANSFORM_INPUT_CONTRACT_MISMATCH",
  "TRANSFORM_INPUT_UNAVAILABLE",
  "TRANSFORM_INVARIANT_VIOLATION",
  "TRANSFORM_OUTPUT_INVALID",
  "TRANSFORM_LIMIT_EXCEEDED",
  "TRANSFORM_CONTEXT_INVALID",
] as const;
export type TransformErrorCode = (typeof TRANSFORM_ERROR_CODES)[number];

export interface TransformIssue {
  readonly path: string;
  readonly message: string;
}

export class ReviewTransformError extends Error {
  readonly code: TransformErrorCode;
  readonly path: string;
  readonly issues: readonly TransformIssue[];
  readonly retryable = false as const;

  constructor(
    code: TransformErrorCode,
    path: string,
    message: string,
    issues: readonly TransformIssue[] = [],
  ) {
    super(message);
    this.name = "ReviewTransformError";
    this.code = code;
    this.path = path;
    this.issues = Object.freeze(
      issues.map((issue) => Object.freeze({ ...issue })),
    );
  }
}

function safeIssuePath(path: readonly (string | number)[]): string {
  const joined = path.join(".");
  return /^[A-Za-z0-9_.-]+$/.test(joined) ? joined : "input";
}

function safeZodMessage(issue: z.ZodIssue): string {
  switch (issue.code) {
    case z.ZodIssueCode.custom: {
      const message = normalizeReviewTransformText(issue.message).slice(0, 200);
      return message.length > 0 ? message : "value does not match the contract";
    }
    case z.ZodIssueCode.invalid_type:
      return "expected the required type";
    case z.ZodIssueCode.invalid_literal:
      return "value does not match the required literal";
    case z.ZodIssueCode.unrecognized_keys:
      return "object contains unsupported fields";
    case z.ZodIssueCode.invalid_union:
      return "value does not match any allowed shape";
    case z.ZodIssueCode.invalid_enum_value:
      return "value is not an allowed option";
    case z.ZodIssueCode.invalid_string:
      return "string format is invalid";
    case z.ZodIssueCode.too_small:
      return "value is below the allowed limit";
    case z.ZodIssueCode.too_big:
      return "value exceeds the allowed limit";
    case z.ZodIssueCode.not_multiple_of:
      return "value is not a permitted multiple";
    case z.ZodIssueCode.not_finite:
      return "value must be finite";
    default:
      return "value does not match the contract";
  }
}

export function safeTransformZodIssue(
  issue: z.ZodIssue,
  prefix: string,
): TransformIssue {
  return Object.freeze({
    path: safeIssuePath([prefix, ...issue.path.map(String)]),
    message: safeZodMessage(issue),
  });
}

export function safeTransformIssues(
  issues: readonly TransformIssue[],
  prefix: string,
): readonly TransformIssue[] {
  return Object.freeze(
    issues.slice(0, 16).map((issue) =>
      Object.freeze({
        path: safeIssuePath([
          prefix,
          ...issue.path.split(".").filter((part) => part.length > 0),
        ]),
        message: "value does not match the contract",
      }),
    ),
  );
}

export interface ResolvedTransformResult<T = unknown> {
  readonly ref: string;
  readonly nodeId: string;
  readonly nodeType: NodeType;
  readonly outputName: string;
  readonly contractId: string;
  readonly status: NodeMeta["status"];
  readonly value: T | null;
}

export interface ResolvedReviewCandidateInput
  extends ResolvedTransformResult<ReviewCandidatesResult> {
  readonly role: ReviewSpecialistRole;
}

export interface ReviewSpecialistBinding {
  readonly role: ReviewSpecialistRole;
  readonly ref: string;
  /** False means Router did not select this specialist; no node is required. */
  readonly selected?: boolean;
}

export interface ReviewTransformContext {
  readonly diffLineIndex: LineRangeIndex;
}

export interface NormalizedReviewCandidate {
  readonly candidateId: string;
  readonly sourceCandidateIds: readonly string[];
  readonly role: ReviewSpecialistRole;
  readonly path: string;
  readonly line: number;
  readonly lineEnd: number;
  readonly severity: ReviewSeverity;
  readonly title: string;
  readonly body: string;
  readonly evidence: readonly string[];
  readonly confidence: number;
}

export interface NormalizedReviewReport {
  readonly role: ReviewSpecialistRole;
  readonly summary: string;
  readonly candidateCount: number;
}

export interface NormalizedCandidatesResult {
  readonly version: 1;
  readonly reports: readonly NormalizedReviewReport[];
  readonly candidates: readonly NormalizedReviewCandidate[];
  readonly stats: {
    readonly inputReports: number;
    readonly inputCandidates: number;
    readonly outputCandidates: number;
  };
}

const roleOrder = new Map<ReviewSpecialistRole, number>(
  REVIEW_SPECIALIST_ROLES.map((role, index) => [role, index]),
);
const candidateIdPattern = /^review:[a-f0-9]{32}$/;
const sourceCandidateIdPattern = /^[a-z][a-z0-9-]*:[a-f0-9]{32}$/;

export function compareReviewText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareReviewRoles(
  left: ReviewSpecialistRole,
  right: ReviewSpecialistRole,
): number {
  return roleOrder.get(left)! - roleOrder.get(right)!;
}

export function normalizeReviewTransformText(value: string): string {
  return redactSecrets(sanitizeContent(value)).trim();
}

function isCanonicalRepositoryPath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes("\\") &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:/.test(value) &&
    !value
      .split("/")
      .some((part) => part.length === 0 || part === "." || part === "..")
  );
}

function normalizedTitle(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

function contentHash(values: readonly (string | number)[]): string {
  return createHash("sha256")
    .update(JSON.stringify(values), "utf8")
    .digest("hex")
    .slice(0, 32);
}

/** Stable across input order; role is intentionally excluded for cross-role dedupe. */
export function computeNormalizedCandidateId(input: {
  readonly path: string;
  readonly line: number;
  readonly lineEnd: number;
  readonly title: string;
}): string {
  return `review:${contentHash([
    input.path,
    input.line,
    input.lineEnd,
    normalizedTitle(input.title),
  ])}`;
}

/** Source IDs retain specialist/node provenance even when candidates are merged. */
export function computeSourceCandidateId(input: {
  readonly role: ReviewSpecialistRole;
  readonly nodeId: string;
  readonly path: string;
  readonly line: number;
  readonly lineEnd: number;
  readonly severity: ReviewSeverity;
  readonly title: string;
  readonly body: string;
  readonly evidence: readonly string[];
  readonly confidence: number;
}): string {
  return `${input.role}:${contentHash([
    input.nodeId,
    input.role,
    input.path,
    input.line,
    input.lineEnd,
    input.severity,
    normalizedTitle(input.title),
    input.body,
    [...input.evidence].sort(compareReviewText).join("\u0000"),
    input.confidence,
  ])}`;
}

const positiveSafeIntegerSchema = z
  .number()
  .refine(
    (value) => Number.isSafeInteger(value) && value > 0,
    "expected a positive safe integer",
  );
const nonNegativeSafeIntegerSchema = z
  .number()
  .refine(
    (value) => Number.isSafeInteger(value) && value >= 0,
    "expected a non-negative safe integer",
  );
const normalizedTextSchema = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine(
      (value) => normalizeReviewTransformText(value) === value,
      "expected normalized review text",
    );

const normalizedCandidateSchema = z
  .object({
    candidateId: z.string().regex(candidateIdPattern),
    sourceCandidateIds: z
      .array(z.string().regex(sourceCandidateIdPattern))
      .min(1),
    role: z.enum(REVIEW_SPECIALIST_ROLES),
    path: z.string().refine(isCanonicalRepositoryPath),
    line: positiveSafeIntegerSchema,
    lineEnd: positiveSafeIntegerSchema,
    severity: z.enum(REVIEW_SEVERITIES),
    title: normalizedTextSchema(120),
    body: normalizedTextSchema(MAX_FINDING_CHARS),
    evidence: z.array(normalizedTextSchema(512)).min(1).max(12),
    confidence: z.number().min(0).max(1),
  })
  .strict();

const normalizedReportSchema = z
  .object({
    role: z.enum(REVIEW_SPECIALIST_ROLES),
    summary: normalizedTextSchema(MAX_SUMMARY_CHARS),
    candidateCount: nonNegativeSafeIntegerSchema,
  })
  .strict();

const normalizedCandidatesResultSchema = z
  .object({
    version: z.literal(1),
    reports: z
      .array(normalizedReportSchema)
      .max(REVIEW_SPECIALIST_ROLES.length),
    candidates: z
      .array(normalizedCandidateSchema)
      .max(MAX_NORMALIZED_REVIEW_CANDIDATES),
    stats: z
      .object({
        inputReports: nonNegativeSafeIntegerSchema,
        inputCandidates: nonNegativeSafeIntegerSchema,
        outputCandidates: nonNegativeSafeIntegerSchema,
      })
      .strict(),
  })
  .strict()
  .superRefine((result, context) => {
    const reportRoles = new Set<ReviewSpecialistRole>();
    let priorRole = -1;
    for (const [index, report] of result.reports.entries()) {
      const order = roleOrder.get(report.role)!;
      if (order <= priorRole) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["reports", index, "role"],
          message: "reports must be unique and in canonical role order",
        });
      }
      priorRole = order;
      reportRoles.add(report.role);
    }

    const candidateIds = new Set<string>();
    const roleCounts = new Map<ReviewSpecialistRole, number>();
    let priorCandidateSort: readonly [number, string] | undefined;
    for (const [index, candidate] of result.candidates.entries()) {
      if (candidateIds.has(candidate.candidateId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["candidates", index, "candidateId"],
          message: "candidate IDs must be unique",
        });
      }
      candidateIds.add(candidate.candidateId);
      if (computeNormalizedCandidateId(candidate) !== candidate.candidateId) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["candidates", index, "candidateId"],
          message: "candidate ID does not match normalized content",
        });
      }
      if (
        new Set(candidate.sourceCandidateIds).size !==
        candidate.sourceCandidateIds.length
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["candidates", index, "sourceCandidateIds"],
          message: "source candidate IDs must be unique",
        });
      }
      if (
        [...candidate.sourceCandidateIds].sort(compareReviewText).join("\0") !==
        candidate.sourceCandidateIds.join("\0")
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["candidates", index, "sourceCandidateIds"],
          message: "source candidate IDs must be sorted",
        });
      }
      if (
        new Set(candidate.evidence).size !== candidate.evidence.length ||
        [...candidate.evidence].sort(compareReviewText).join("\0") !==
          candidate.evidence.join("\0")
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["candidates", index, "evidence"],
          message: "evidence must be unique and sorted",
        });
      }
      if (candidate.lineEnd < candidate.line) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["candidates", index, "lineEnd"],
          message: "lineEnd must be at least line",
        });
      }
      const sortKey = [
        roleOrder.get(candidate.role)!,
        candidate.candidateId,
      ] as const;
      if (
        priorCandidateSort !== undefined &&
        (sortKey[0] < priorCandidateSort[0] ||
          (sortKey[0] === priorCandidateSort[0] &&
            sortKey[1] < priorCandidateSort[1]))
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["candidates", index],
          message: "candidates must be in canonical role and ID order",
        });
      }
      priorCandidateSort = sortKey;
      roleCounts.set(candidate.role, (roleCounts.get(candidate.role) ?? 0) + 1);
    }

    for (const [role, count] of roleCounts) {
      if (count > MAX_REVIEW_CANDIDATES_PER_SPECIALIST) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["candidates"],
          message: `${role} exceeds the per-specialist candidate limit`,
        });
      }
    }
    for (const [index, report] of result.reports.entries()) {
      if (report.candidateCount !== (roleCounts.get(report.role) ?? 0)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["reports", index, "candidateCount"],
          message: "candidateCount does not match normalized candidates",
        });
      }
    }
    for (const role of roleCounts.keys()) {
      if (!reportRoles.has(role)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["reports"],
          message: `normalized candidates require a ${role} report`,
        });
      }
    }
    if (result.stats.inputReports !== result.reports.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stats", "inputReports"],
        message: "inputReports must match reports",
      });
    }
    if (
      result.stats.outputCandidates !== result.candidates.length ||
      result.stats.inputCandidates < result.stats.outputCandidates ||
      result.stats.inputCandidates > MAX_NORMALIZED_REVIEW_CANDIDATES
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stats"],
        message: "candidate statistics are inconsistent",
      });
    }
  });

export function parseNormalizedCandidatesResult(
  value: unknown,
): NormalizedCandidatesResult {
  const parsed = normalizedCandidatesResultSchema.safeParse(value);
  if (!parsed.success) {
    throw new ReviewTransformError(
      "TRANSFORM_OUTPUT_INVALID",
      "candidates",
      "The normalized candidates result is invalid.",
      parsed.error.issues
        .slice(0, 16)
        .map((issue) => safeTransformZodIssue(issue, "candidates")),
    );
  }
  return deepFreezeWorkflowPlan(parsed.data);
}

export function parseNormalizedCandidatesInput(
  value: unknown,
): NormalizedCandidatesResult {
  const parsed = normalizedCandidatesResultSchema.safeParse(value);
  if (!parsed.success) {
    throw new ReviewTransformError(
      "TRANSFORM_INPUT_CONTRACT_MISMATCH",
      "candidates",
      "The normalized candidates input is invalid.",
      parsed.error.issues
        .slice(0, 16)
        .map((issue) => safeTransformZodIssue(issue, "candidates")),
    );
  }
  return deepFreezeWorkflowPlan(parsed.data);
}
