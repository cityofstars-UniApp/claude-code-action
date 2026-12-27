import { z } from "zod";

import { redactSecrets, sanitizeContent } from "../github/utils/sanitizer";
import { CONTEXT_MOUNT_TARGET } from "../../base-action/src/runtime/context-mount";
import {
  rangesContainLine,
  type LineRange,
  type LineRangeIndex,
} from "../shared/line-ranges";
import {
  MAX_FINDING_CHARS,
  MAX_SUMMARY_CHARS,
} from "../shared/pr-review-limits";
import {
  agentDescriptor,
  agentVariant,
  type ResultContract,
  type ResultIssue,
  type ValidationResult,
} from "../mcp/result-contracts";

export const REVIEW_SPECIALIST_ROLES = [
  "correctness",
  "compatibility",
  "tests",
  "security",
  "performance",
  "documentation",
  "duplication",
] as const;
export type ReviewSpecialistRole = (typeof REVIEW_SPECIALIST_ROLES)[number];

export const REVIEW_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

export const REVIEW_RISKS = ["low", "medium", "high"] as const;
export type ReviewRisk = (typeof REVIEW_RISKS)[number];

export const REVIEW_BUDGETS = ["low", "medium", "high"] as const;
export type ReviewBudget = (typeof REVIEW_BUDGETS)[number];

export const REVIEW_REJECTION_REASONS = [
  "not_introduced",
  "no_evidence",
  "speculative",
  "style_or_ci",
  "duplicate",
  "low_impact",
  "intentional",
  "wrong_location",
  "unverifiable",
  "out_of_scope",
] as const;
export type ReviewRejectionReason = (typeof REVIEW_REJECTION_REASONS)[number];

export const REVIEW_PLAN_CONTRACT_ID = "review-selection@1";
export const REVIEW_CANDIDATES_CONTRACT_ID = "review-candidates@1";
export const REVIEW_JUDGE_REPORT_CONTRACT_ID = "review-judge-report@1";
export const MAX_CANDIDATES_PER_SPECIALIST = 20;
export const MAX_JUDGE_CANDIDATES =
  REVIEW_SPECIALIST_ROLES.length * MAX_CANDIDATES_PER_SPECIALIST;

/** The contract and Host Normalizer share this exact RIGHT-side range check. */
export function reviewLineRangeIsVisible(
  ranges: readonly LineRange[],
  line: number,
  lineEnd: number,
): boolean {
  return rangesContainLine(ranges, line) && rangesContainLine(ranges, lineEnd);
}

export interface ReviewPlanRole {
  readonly role: ReviewSpecialistRole;
  readonly mandatory: boolean;
  readonly reason: string;
  readonly budget: ReviewBudget;
}

export interface ReviewPlan {
  readonly version: 1;
  readonly decision: "run" | "skip";
  readonly risk: ReviewRisk;
  readonly roles: readonly ReviewPlanRole[];
  readonly judgeRequired: boolean;
  readonly context: {
    readonly mode: "diff" | "repository";
    readonly needsBase: boolean;
    readonly reason: string;
  };
  readonly skipReason: string | null;
}

export interface ReviewPlanItem {
  readonly kind: "plan";
  readonly plan: ReviewPlan;
}

export type ReviewSelection = Readonly<Record<ReviewSpecialistRole, boolean>>;

export interface ReviewCandidateSummaryItem {
  readonly kind: "summary";
  readonly summary: string;
}

export interface ReviewCandidateFindingItem {
  readonly kind: "finding";
  readonly path: string;
  readonly line: number;
  readonly lineEnd: number;
  readonly severity: ReviewSeverity;
  readonly category: ReviewSpecialistRole;
  readonly title: string;
  readonly body: string;
  readonly evidence: readonly string[];
  readonly confidence: number;
}

export type ReviewCandidateItem =
  | ReviewCandidateSummaryItem
  | ReviewCandidateFindingItem;

export interface ReviewCandidatesResult {
  readonly summary: string;
  readonly findings: readonly ReviewCandidateFindingItem[];
}

export interface ReviewCandidateValidationContext {
  readonly role: ReviewSpecialistRole;
  readonly diffLineIndex: LineRangeIndex;
}

export interface ReviewJudgeCandidate {
  readonly candidateId: string;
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

export interface ReviewJudgeAccepted {
  readonly candidateIds: readonly string[];
  readonly path: string;
  readonly line: number;
  readonly lineEnd: number;
  readonly severity: ReviewSeverity;
  readonly category: ReviewSpecialistRole;
  readonly title: string;
  readonly body: string;
  readonly evidence: readonly string[];
  readonly confidence: number;
}

export interface ReviewJudgeRejected {
  readonly candidateId: string;
  readonly reason: ReviewRejectionReason;
  readonly detail: string;
}

export interface ReviewJudgeReport {
  readonly version: 1;
  readonly summary: string;
  readonly accepted: readonly ReviewJudgeAccepted[];
  readonly rejected: readonly ReviewJudgeRejected[];
  readonly coverage: {
    readonly degraded: boolean;
    readonly missingRoles: readonly ReviewSpecialistRole[];
    readonly notes: string;
  };
}

export interface ReviewJudgeReportItem {
  readonly kind: "report";
  readonly report: ReviewJudgeReport;
}

export interface ReviewJudgeValidationContext {
  readonly candidates: readonly ReviewJudgeCandidate[];
  readonly maxCandidates: number;
}

const roleSchema = z.enum(REVIEW_SPECIALIST_ROLES);
const severitySchema = z.enum(REVIEW_SEVERITIES);
const riskSchema = z.enum(REVIEW_RISKS);
const budgetSchema = z.enum(REVIEW_BUDGETS);
const rejectionReasonSchema = z.enum(REVIEW_REJECTION_REASONS);
const positiveLineSchema = z
  .number()
  .refine(
    (value) => Number.isSafeInteger(value) && value > 0,
    "expected a positive safe integer",
  );
const confidenceSchema = z.number().min(0).max(1);
const evidenceSchema = z.array(z.string().min(1).max(512)).min(1).max(12);

const reviewPlanItemSchema = z
  .object({
    kind: z.literal("plan"),
    plan: z
      .object({
        version: z.literal(1),
        decision: z.enum(["run", "skip"]),
        risk: riskSchema,
        roles: z.array(
          z
            .object({
              role: roleSchema,
              mandatory: z.boolean(),
              reason: z.string().min(1).max(512),
              budget: budgetSchema,
            })
            .strict(),
        ),
        judgeRequired: z.boolean(),
        context: z
          .object({
            mode: z.enum(["diff", "repository"]),
            needsBase: z.boolean(),
            reason: z.string().min(1).max(512),
          })
          .strict(),
        skipReason: z.string().max(1024).nullable(),
      })
      .strict(),
  })
  .strict();

const reviewCandidateSummarySchema = z
  .object({
    kind: z.literal("summary"),
    summary: z.string().min(1).max(MAX_SUMMARY_CHARS),
  })
  .strict();

const reviewCandidateFindingSchema = z
  .object({
    kind: z.literal("finding"),
    path: z.string().min(1),
    line: positiveLineSchema,
    lineEnd: positiveLineSchema,
    severity: severitySchema,
    category: roleSchema,
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(MAX_FINDING_CHARS),
    evidence: evidenceSchema,
    confidence: confidenceSchema,
  })
  .strict();

const reviewCandidateItemSchema = z.discriminatedUnion("kind", [
  reviewCandidateSummarySchema,
  reviewCandidateFindingSchema,
]);

const reviewJudgeAcceptedSchema = z
  .object({
    candidateIds: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(MAX_JUDGE_CANDIDATES),
    path: z.string().min(1),
    line: positiveLineSchema,
    lineEnd: positiveLineSchema,
    severity: severitySchema,
    category: roleSchema,
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(MAX_FINDING_CHARS),
    evidence: evidenceSchema,
    confidence: confidenceSchema,
  })
  .strict();

const reviewJudgeRejectedSchema = z
  .object({
    candidateId: z.string().min(1).max(64),
    reason: rejectionReasonSchema,
    detail: z.string().min(1).max(1024),
  })
  .strict();

const reviewJudgeReportItemSchema = z
  .object({
    kind: z.literal("report"),
    report: z
      .object({
        version: z.literal(1),
        summary: z.string().min(1).max(MAX_SUMMARY_CHARS),
        accepted: z.array(reviewJudgeAcceptedSchema).max(MAX_JUDGE_CANDIDATES),
        rejected: z.array(reviewJudgeRejectedSchema).max(MAX_JUDGE_CANDIDATES),
        coverage: z
          .object({
            degraded: z.boolean(),
            missingRoles: z
              .array(roleSchema)
              .max(REVIEW_SPECIALIST_ROLES.length),
            notes: z.string().max(2048),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

const planVariant = agentVariant(reviewPlanItemSchema, {
  kind: "plan",
  plan: {
    version: 1,
    decision: "run",
    risk: "medium",
    roles: [
      {
        role: "compatibility",
        mandatory: true,
        reason: "Public API changed.",
        budget: "medium",
      },
    ],
    judgeRequired: true,
    context: { mode: "repository", needsBase: false, reason: "Check callers." },
    skipReason: null,
  },
});
const summaryVariant = agentVariant(reviewCandidateSummarySchema, {
  kind: "summary",
  summary: "One existing caller depends on the old field.",
});
const findingExample = {
  path: "src/api.ts",
  line: 42,
  lineEnd: 42,
  severity: "high",
  category: "compatibility",
  title: "Preserve the response identifier",
  body: "Renaming id breaks the client that reads response.id to select the updated record.",
  evidence: ["src/api.ts:42", "src/client.ts:18"],
  confidence: 0.91,
} as const;
const findingVariant = agentVariant(
  reviewCandidateFindingSchema,
  {
    kind: "finding",
    ...findingExample,
    evidence: [...findingExample.evidence],
  },
  { min: 0, max: MAX_CANDIDATES_PER_SPECIALIST },
);
const reportVariant = agentVariant(reviewJudgeReportItemSchema, {
  kind: "report",
  report: {
    version: 1,
    summary: "One issue survived adjudication.",
    accepted: [
      {
        candidateIds: ["candidate-1", "candidate-2"],
        ...findingExample,
        evidence: [...findingExample.evidence],
      },
    ],
    rejected: [
      {
        candidateId: "candidate-3",
        reason: "low_impact",
        detail: "No observable failure.",
      },
    ],
    coverage: { degraded: false, missingRoles: [], notes: "" },
  },
});
const reviewTextRules = {
  summary: `Use a non-empty summary up to ${MAX_SUMMARY_CHARS} characters.`,
  finding: `For each finding use severity ${REVIEW_SEVERITIES.join("|")}, title 1–120 characters, body 1–${MAX_FINDING_CHARS} characters, evidence 1–12 non-empty references up to 512 characters each, confidence 0–1.`,
};

function zodIssues(error: z.ZodError, prefix: string): ResultIssue[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map(String)].join("."),
    message: issue.message,
  }));
}

function invalidItem(
  message: string,
  issues: readonly ResultIssue[],
): ValidationResult<never> {
  return {
    ok: false,
    code: "invalid-item",
    message,
    issues: Object.freeze(issues.map((issue) => Object.freeze({ ...issue }))),
  };
}

function normalizeText(value: string, path: string, issues: ResultIssue[]) {
  const normalized = redactSecrets(sanitizeContent(value)).trim();
  if (normalized.length === 0) {
    issues.push({
      path,
      message: "expected content after result sanitization",
    });
  }
  return normalized;
}

function isCanonicalRepositoryPath(value: string): boolean {
  return (
    value !== "" &&
    !value.includes("\\") &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:/.test(value) &&
    !value
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  );
}

export const reviewPlanContract: ResultContract<
  ReviewPlanItem,
  ReviewSelection,
  undefined,
  undefined
> = Object.freeze({
  id: REVIEW_PLAN_CONTRACT_ID,
  descriptor: agentDescriptor(
    REVIEW_PLAN_CONTRACT_ID,
    "Submit a wrapped routing plan.",
    [planVariant],
    {
      roles: `Roles must be unique: ${REVIEW_SPECIALIST_ROLES.join("|")}. Risk: ${REVIEW_RISKS.join("|")}. Budget: ${REVIEW_BUDGETS.join("|")}. Context mode: diff|repository. Use non-empty reasons up to 512 characters.`,
      decision:
        "For run, set judgeRequired=true and skipReason=null. For skip, supply skipReason (up to 1024 characters) and select no roles.",
    },
  ),
  schema: reviewPlanItemSchema,
  validateItem(item: unknown): ValidationResult<ReviewPlanItem> {
    const parsed = reviewPlanItemSchema.safeParse(item);
    if (!parsed.success) {
      return invalidItem(
        "The review plan is not valid.",
        zodIssues(parsed.error, "item"),
      );
    }
    const issues: ResultIssue[] = [];
    const plan = parsed.data.plan;
    if (plan.decision === "skip" && plan.skipReason === null) {
      issues.push({
        path: "item.plan.skipReason",
        message: "a skipped plan requires a reason",
      });
    }
    if (plan.decision === "run" && plan.skipReason !== null) {
      issues.push({
        path: "item.plan.skipReason",
        message: "a running plan must not include a skip reason",
      });
    }
    if (plan.decision === "run" && !plan.judgeRequired) {
      issues.push({
        path: "item.plan.judgeRequired",
        message: "running a review requires the Judge",
      });
    }
    const seenRoles = new Set<ReviewSpecialistRole>();
    for (const [index, role] of plan.roles.entries()) {
      if (seenRoles.has(role.role)) {
        issues.push({
          path: `item.plan.roles.${index}.role`,
          message: "selected roles must be unique",
        });
      }
      seenRoles.add(role.role);
    }
    if (issues.length > 0) {
      return invalidItem("The review plan is not valid.", issues);
    }
    return { ok: true, value: parsed.data };
  },
  validateResult(
    items: readonly ReviewPlanItem[],
  ): ValidationResult<ReviewSelection> {
    const code = planVariant.countError(items.length);
    if (code) {
      return {
        ok: false,
        code,
        message:
          items.length === 0
            ? "A review plan must be submitted before the result can be finalized."
            : "Exactly one review plan may be submitted.",
        issues: Object.freeze([]),
      };
    }
    const selected = new Set(items[0]!.plan.roles.map(({ role }) => role));
    return {
      ok: true,
      value: Object.freeze(
        Object.fromEntries(
          REVIEW_SPECIALIST_ROLES.map((role) => [role, selected.has(role)]),
        ) as Record<ReviewSpecialistRole, boolean>,
      ),
    };
  },
});

export const reviewCandidatesContract: ResultContract<
  ReviewCandidateItem,
  ReviewCandidatesResult,
  ReviewCandidateValidationContext,
  ReviewCandidateValidationContext
> = Object.freeze({
  id: REVIEW_CANDIDATES_CONTRACT_ID,
  descriptor: agentDescriptor(
    REVIEW_CANDIDATES_CONTRACT_ID,
    "Submit independent summary and finding items.",
    [summaryVariant, findingVariant],
    {
      ...reviewTextRules,
      visibleRightEndpoints:
        "Use canonical repository-relative paths. Both line and lineEnd must be positive safe integers visible on the RIGHT side of this diff, with lineEnd >= line. Keep all text non-empty after sanitization.",
    },
  ),
  schema: reviewCandidateItemSchema,
  validateItem(
    item: unknown,
    context: ReviewCandidateValidationContext,
  ): ValidationResult<ReviewCandidateItem> {
    const parsed = reviewCandidateItemSchema.safeParse(item);
    if (!parsed.success) {
      return invalidItem(
        "The specialist result item is not valid.",
        zodIssues(parsed.error, "item"),
      );
    }
    const issues: ResultIssue[] = [];
    if (parsed.data.kind === "summary") {
      const summary = normalizeText(
        parsed.data.summary,
        "item.summary",
        issues,
      );
      if (issues.length > 0) {
        return invalidItem("The specialist summary is not valid.", issues);
      }
      return {
        ok: true,
        value: Object.freeze({ kind: "summary", summary }),
      };
    }
    if (!isCanonicalRepositoryPath(parsed.data.path)) {
      issues.push({
        path: "item.path",
        message: "expected a canonical repository-relative path",
      });
    }
    if (parsed.data.lineEnd < parsed.data.line) {
      issues.push({
        path: "item.lineEnd",
        message: "lineEnd must be greater than or equal to line",
      });
    }
    if (parsed.data.category !== context.role) {
      issues.push({
        path: "item.category",
        message: `category must match the ${context.role} specialist`,
      });
    }
    if (issues.length === 0) {
      const ranges = context.diffLineIndex.get(parsed.data.path);
      if (
        ranges === undefined ||
        !reviewLineRangeIsVisible(ranges, parsed.data.line, parsed.data.lineEnd)
      ) {
        issues.push({
          path: "item.line",
          message:
            "the finding path and line range must be RIGHT-side lines in the review diff",
        });
      }
    }
    const title = normalizeText(parsed.data.title, "item.title", issues);
    const body = normalizeText(parsed.data.body, "item.body", issues);
    const evidence = parsed.data.evidence.map((entry, index) =>
      normalizeText(entry, `item.evidence.${index}`, issues),
    );
    if (issues.length > 0) {
      return invalidItem("The specialist finding is not valid.", issues);
    }
    return {
      ok: true,
      value: Object.freeze({
        kind: "finding",
        path: parsed.data.path,
        line: parsed.data.line,
        lineEnd: parsed.data.lineEnd,
        severity: parsed.data.severity,
        category: parsed.data.category,
        title,
        body,
        evidence: Object.freeze(evidence),
        confidence: parsed.data.confidence,
      }),
    };
  },
  validateResult(
    items: readonly ReviewCandidateItem[],
  ): ValidationResult<ReviewCandidatesResult> {
    const summaries = items.filter(
      (item): item is ReviewCandidateSummaryItem => item.kind === "summary",
    );
    const findings = items.filter(
      (item): item is ReviewCandidateFindingItem => item.kind === "finding",
    );
    const summaryError = summaryVariant.countError(summaries.length);
    if (summaryError) {
      return {
        ok: false,
        code: summaryError,
        message: `expected one specialist summary, received ${summaries.length}`,
        issues: Object.freeze([]),
      };
    }
    const findingError = findingVariant.countError(findings.length);
    if (findingError) {
      return {
        ok: false,
        code: findingError,
        message: `A specialist may submit at most ${MAX_CANDIDATES_PER_SPECIALIST} findings.`,
        issues: Object.freeze([]),
      };
    }
    return {
      ok: true,
      value: Object.freeze({
        summary: summaries[0]!.summary,
        findings: Object.freeze(findings),
      }),
    };
  },
});

export const reviewJudgeReportContract: ResultContract<
  ReviewJudgeReportItem,
  ReviewJudgeReport,
  ReviewJudgeValidationContext,
  ReviewJudgeValidationContext
> = Object.freeze({
  id: REVIEW_JUDGE_REPORT_CONTRACT_ID,
  descriptor: agentDescriptor(
    REVIEW_JUDGE_REPORT_CONTRACT_ID,
    "Submit a wrapped adjudication report.",
    [reportVariant],
    {
      ...reviewTextRules,
      candidateLimits: `Use 1–64 characters per candidate ID. Each of accepted, rejected and each accepted candidateIds list has at most ${MAX_JUDGE_CANDIDATES} entries. Reference at least one candidate per acceptance. Roles: ${REVIEW_SPECIALIST_ROLES.join("|")}.`,
      adjudication:
        "Adjudicate every normalized candidateId exactly once in accepted[].candidateIds or rejected[].candidateId. Never use sourceCandidateIds or invent IDs. With no candidates both arrays must be empty.",
      anchor:
        "Match path, line, lineEnd and category to one referenced candidate. You may rewrite title, body, severity, evidence and confidence.",
      reasons: `Use rejection reason ${REVIEW_REJECTION_REASONS.join("|")} and detail of 1–1024 characters. Use unique missingRoles and notes up to 2048 characters.`,
    },
  ),
  schema: reviewJudgeReportItemSchema,
  validateItem(
    item: unknown,
    context: ReviewJudgeValidationContext,
  ): ValidationResult<ReviewJudgeReportItem> {
    const parsed = reviewJudgeReportItemSchema.safeParse(item);
    if (!parsed.success) {
      return invalidItem(
        "The Judge report is not valid.",
        zodIssues(parsed.error, "item"),
      );
    }
    const report = parsed.data.report;
    if (context.candidates.length > context.maxCandidates) {
      return invalidItem("The Judge candidate budget was exceeded.", [
        {
          path: "item.report",
          message: `expected at most ${context.maxCandidates} candidates`,
        },
      ]);
    }
    const byId = new Map(
      context.candidates.map((candidate) => [candidate.candidateId, candidate]),
    );
    const referenced = new Set<string>();
    const issues: ResultIssue[] = [];
    for (const [index, accepted] of report.accepted.entries()) {
      const candidates: ReviewJudgeCandidate[] = [];
      for (const [idIndex, candidateId] of accepted.candidateIds.entries()) {
        if (referenced.has(candidateId)) {
          issues.push({
            path: `item.report.accepted.${index}.candidateIds.${idIndex}`,
            message: "candidate IDs must be adjudicated exactly once",
          });
          continue;
        }
        referenced.add(candidateId);
        const candidate = byId.get(candidateId);
        if (candidate === undefined) {
          issues.push({
            path: `item.report.accepted.${index}.candidateIds.${idIndex}`,
            message: `candidate ID does not exist in ${CONTEXT_MOUNT_TARGET}`,
          });
          continue;
        }
        candidates.push(candidate);
      }
      if (candidates.length === 0) continue;
      if (
        !candidates.some(
          (candidate) =>
            candidate.path === accepted.path &&
            candidate.line === accepted.line &&
            candidate.lineEnd === accepted.lineEnd &&
            candidate.role === accepted.category,
        )
      ) {
        issues.push({
          path: `item.report.accepted.${index}`,
          message:
            "accepted location and category must identify an existing candidate",
        });
      }
    }
    for (const [index, rejected] of report.rejected.entries()) {
      if (referenced.has(rejected.candidateId)) {
        issues.push({
          path: `item.report.rejected.${index}.candidateId`,
          message: "candidate IDs must be adjudicated exactly once",
        });
        continue;
      }
      referenced.add(rejected.candidateId);
      if (!byId.has(rejected.candidateId)) {
        issues.push({
          path: `item.report.rejected.${index}.candidateId`,
          message: `candidate ID does not exist in ${CONTEXT_MOUNT_TARGET}`,
        });
      }
    }
    for (const candidateId of byId.keys()) {
      if (!referenced.has(candidateId)) {
        issues.push({
          path: "item.report",
          message: `candidate ${candidateId} was not adjudicated`,
        });
      }
    }
    const missing = new Set(report.coverage.missingRoles);
    if (missing.size !== report.coverage.missingRoles.length) {
      issues.push({
        path: "item.report.coverage.missingRoles",
        message: "missing roles must be unique",
      });
    }
    const summary = normalizeText(
      report.summary,
      "item.report.summary",
      issues,
    );
    if (issues.length > 0) {
      return invalidItem("The Judge report is not valid.", issues);
    }
    return {
      ok: true,
      value: Object.freeze({
        kind: "report" as const,
        report: Object.freeze({
          ...report,
          summary,
          coverage: Object.freeze({
            ...report.coverage,
            missingRoles: Object.freeze([...report.coverage.missingRoles]),
          }),
        }),
      }),
    };
  },
  validateResult(
    items: readonly ReviewJudgeReportItem[],
  ): ValidationResult<ReviewJudgeReport> {
    const code = reportVariant.countError(items.length);
    if (code) {
      return {
        ok: false,
        code,
        message:
          items.length === 0
            ? "A Judge report must be submitted before the result can be finalized."
            : "Exactly one Judge report may be submitted.",
        issues: Object.freeze([]),
      };
    }
    return {
      ok: true,
      value: items[0]!.report,
    };
  },
});
