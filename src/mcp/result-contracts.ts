import { posix } from "node:path";
import { z } from "zod";
import { redactSecrets, sanitizeContent } from "../github/utils/sanitizer";
import { rangesContainLine, type LineRangeIndex } from "../shared/line-ranges";
import {
  MAX_FINDING_CHARS,
  MAX_PR_AGENT_REVIEW_FINDINGS,
  MAX_PUBLICATION_BODY_CHARS,
  MAX_REPORT_CHARS,
  MAX_SUMMARY_CHARS,
} from "../shared/pr-review-limits";

export const RESULT_ERROR_CODES = [
  "invalid-request",
  "invalid-item",
  "unknown-result",
  "request-conflict",
  "forbidden",
  "missing-result",
  "locked-result",
  "limit-exceeded",
  "internal-error",
] as const;

export type ResultErrorCode = (typeof RESULT_ERROR_CODES)[number];

export interface ResultIssue {
  readonly path: string;
  readonly message: string;
}

export interface ValidationFailure {
  readonly ok: false;
  readonly code: ResultErrorCode;
  readonly message: string;
  readonly issues: readonly ResultIssue[];
}

export interface ValidationSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

export class ResultServiceError extends Error {
  readonly code: ResultErrorCode;
  readonly issues: readonly ResultIssue[];

  constructor(
    code: ResultErrorCode,
    message: string,
    issues: readonly ResultIssue[] = [],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ResultServiceError";
    this.code = code;
    this.issues = Object.freeze(
      issues.map((issue) => Object.freeze({ ...issue })),
    );
  }
}

export interface ResultItemKindDescriptor {
  readonly kind: string;
  readonly fields: readonly string[];
}

/** The same variants supply Host instructions and whole-draft count checks. */
export function agentVariant<S extends z.AnyZodObject>(
  schema: S,
  example: z.input<S>,
  options?: { min?: number; max?: number; untaggedKind?: string },
) {
  const tag = schema.shape.kind;
  if (
    tag !== undefined &&
    (!(tag instanceof z.ZodLiteral) || typeof tag.value !== "string")
  ) {
    throw new Error("Agent variant requires a literal kind.");
  }
  const discriminator: string | null = tag?.value ?? null;
  const kind = discriminator ?? options?.untaggedKind;
  if (!kind || !schema.safeParse(example).success)
    throw new Error("Invalid Agent variant metadata.");
  const min = options?.min ?? 1;
  const max = options?.max ?? 1;
  return Object.freeze({
    kind,
    discriminator,
    min,
    max,
    example: Object.freeze(example) as Readonly<Record<string, unknown>>,
    optionalFields: Object.freeze(
      Object.keys(schema.shape).filter((key) => schema.shape[key].isOptional()),
    ),
    fields: Object.freeze(
      Object.keys(schema.shape).filter((key) => key !== "kind"),
    ),
    countRule: `${kind}: ${min === max ? "exactly " + min : min + " to " + max}`,
    countError(count: number) {
      if (count < min) return "missing-result" as const;
      if (count > max)
        return max === 1
          ? ("invalid-item" as const)
          : ("limit-exceeded" as const);
      return undefined;
    },
  });
}

export type AgentVariant = ReturnType<typeof agentVariant>;
export interface AgentResultDescriptor {
  readonly id: string;
  readonly itemKinds: readonly AgentVariant[];
  readonly rules: Readonly<Record<string, string>>;
  readonly wholeRule: string;
  readonly description: string;
}

export function agentDescriptor(
  id: string,
  description: string,
  itemKinds: readonly AgentVariant[],
  rules: Readonly<Record<string, string>>,
): AgentResultDescriptor {
  return Object.freeze({
    id,
    description,
    itemKinds: Object.freeze(itemKinds),
    rules: Object.freeze(rules),
    wholeRule: itemKinds.map((v) => v.countRule).join(", "),
  });
}

export interface ResultContractDescriptor {
  readonly id: string;
  readonly itemKinds: readonly ResultItemKindDescriptor[];
  readonly wholeRule: string;
  readonly description: string;
}

export interface ResultContract<TItem, TResult, TItemContext, TResultContext> {
  readonly id: string;
  readonly descriptor: ResultContractDescriptor | AgentResultDescriptor;
  readonly schema: z.ZodType<TItem>;
  validateItem(item: unknown, context: TItemContext): ValidationResult<TItem>;
  validateResult(
    items: readonly TItem[],
    context: TResultContext,
  ): ValidationResult<TResult> | Promise<ValidationResult<TResult>>;
}

export const COMMENT_REPLY_CONTRACT_ID = "comment-reply@1";
const MAX_COMMENT_REPLY_CHARS = 65_536;
export function commentReplyFits(body: string, suffix = ""): boolean {
  return body.length + suffix.length <= MAX_COMMENT_REPLY_CHARS;
}
const COMMENT_REPLY_KIND = "reply" as const;

const commentReplyBodySchema = z.string().min(1).max(MAX_COMMENT_REPLY_CHARS);

const commentReplyItemShape = {
  kind: z.literal(COMMENT_REPLY_KIND),
  body: commentReplyBodySchema,
} as const;

const commentReplyItemSchema = z.object(commentReplyItemShape).strict();

function itemKindDescriptor(
  kind: string,
  shape: Readonly<Record<string, z.ZodTypeAny>>,
): ResultItemKindDescriptor {
  return Object.freeze({
    kind,
    fields: Object.freeze(
      Object.keys(shape).filter((field) => field !== "kind"),
    ),
  });
}

function zodIssues(error: z.ZodError, prefix: string): ResultIssue[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map(String)].join("."),
    message: issue.message,
  }));
}

export interface CommentReplyItem {
  readonly kind: "reply";
  readonly body: string;
}

export interface CommentReplyResult {
  readonly reply: CommentReplyItem;
}

const replyVariant = agentVariant(commentReplyItemSchema, {
  kind: COMMENT_REPLY_KIND,
  body: "The parser still accepts the original timeout key.",
});

export const commentReplyContract: ResultContract<
  CommentReplyItem,
  CommentReplyResult,
  string | undefined,
  undefined
> = Object.freeze({
  id: COMMENT_REPLY_CONTRACT_ID,
  descriptor: agentDescriptor(
    COMMENT_REPLY_CONTRACT_ID,
    "Reply to the triggering comment.",
    [replyVariant],
    {
      publicationBody: `Use non-empty text after sanitization. Body plus the reserved Host suffix must fit ${MAX_COMMENT_REPLY_CHARS} characters. Never include Host markers.`,
    },
  ),
  schema: commentReplyItemSchema,
  validateItem(
    item: unknown,
    suffix?: string,
  ): ValidationResult<CommentReplyItem> {
    const parsed = commentReplyItemSchema.safeParse(item);
    if (!parsed.success) {
      return invalidItem(
        "The comment reply is not valid.",
        zodIssues(parsed.error, "item"),
      );
    }
    const issues: ResultIssue[] = [];
    const body = normalizePublicationBody(
      parsed.data.body,
      "item.body",
      issues,
    );
    const reservedMarker = /<!--\s*agent-(?:issue-reply|implementation)\b/i;
    if (typeof body === "string" && !commentReplyFits(body, suffix)) {
      issues.push({
        path: "item.body",
        message: "The reply and Host marker exceed the comment limit.",
      });
    }
    if (
      reservedMarker.test(parsed.data.body) ||
      (typeof body === "string" && reservedMarker.test(body))
    ) {
      issues.push({
        path: "item.body",
        message: "The reply contains a reserved Host marker.",
      });
    }
    if (issues.length > 0) {
      return invalidItem("The comment reply is not valid.", issues);
    }
    return {
      ok: true,
      value: Object.freeze({ kind: COMMENT_REPLY_KIND, body: body as string }),
    };
  },
  validateResult(
    items: readonly CommentReplyItem[],
  ): ValidationResult<CommentReplyResult> {
    const code = replyVariant.countError(items.length);
    if (code) {
      return {
        ok: false,
        code,
        message:
          items.length === 0
            ? "A comment reply must be submitted before the result can be finalized."
            : "Exactly one comment reply may be submitted.",
        issues: Object.freeze([
          Object.freeze({
            path: "items",
            message: `expected one reply, received ${items.length}`,
          }),
        ]),
      };
    }
    return { ok: true, value: Object.freeze({ reply: items[0]! }) };
  },
});

export const PR_REVIEW_REPORT_CONTRACT_ID = "pr-review-report@1";

export interface PrReviewSummaryItem {
  readonly kind: "summary";
  readonly body: string;
}

export interface PrReviewFindingItem {
  readonly kind: "finding";
  readonly path: string;
  readonly line: number;
  readonly body: string;
}

export type PrReviewReportItem = PrReviewSummaryItem | PrReviewFindingItem;

export interface PrReviewReportResult {
  readonly summary: PrReviewSummaryItem;
  readonly findings: readonly PrReviewFindingItem[];
}

/** Repository-relative paths mapped to commentable RIGHT-side diff ranges. */
export type DiffLineIndex = LineRangeIndex;

export interface PrReviewValidationContext {
  /** When supplied, every finding must point at a known RIGHT-side line. */
  readonly diffLineIndex?: DiffLineIndex;
}

const PR_REVIEW_SUMMARY_KIND = "summary" as const;
const PR_REVIEW_FINDING_KIND = "finding" as const;

const prReviewSummaryItemShape = {
  kind: z.literal(PR_REVIEW_SUMMARY_KIND),
  body: z.string().min(1).max(MAX_SUMMARY_CHARS),
} as const;

const prReviewFindingItemShape = {
  kind: z.literal(PR_REVIEW_FINDING_KIND),
  path: z.string().min(1),
  line: z
    .number()
    .refine(
      (value) => Number.isSafeInteger(value) && value > 0,
      "expected a positive safe integer",
    ),
  body: z.string().min(1).max(MAX_FINDING_CHARS),
} as const;

const prReviewSummaryItemSchema = z.object(prReviewSummaryItemShape).strict();
const prReviewFindingItemSchema = z.object(prReviewFindingItemShape).strict();
const prReviewReportItemSchema = z.discriminatedUnion("kind", [
  prReviewSummaryItemSchema,
  prReviewFindingItemSchema,
]);

const legacyPrReviewFindingEnvelopeSchema = z
  .object({
    path: z.unknown(),
    line: z.unknown(),
    body: z.unknown(),
  })
  .strict();

const legacyPrReviewReportEnvelopeSchema = z
  .object({
    summary: z.unknown(),
    findings: z.array(legacyPrReviewFindingEnvelopeSchema),
  })
  .strict();

export const prReviewReportContract: ResultContract<
  PrReviewReportItem,
  PrReviewReportResult,
  PrReviewValidationContext | undefined,
  PrReviewValidationContext | undefined
> = Object.freeze({
  id: PR_REVIEW_REPORT_CONTRACT_ID,
  descriptor: Object.freeze({
    id: PR_REVIEW_REPORT_CONTRACT_ID,
    itemKinds: Object.freeze([
      itemKindDescriptor(PR_REVIEW_SUMMARY_KIND, prReviewSummaryItemShape),
      itemKindDescriptor(PR_REVIEW_FINDING_KIND, prReviewFindingItemShape),
    ]),
    wholeRule:
      "Requires one summary and zero or more findings with valid right-side diff anchors.",
    description:
      "A review summary and line-anchored findings for a pull request COMMENT review.",
  }),
  schema: prReviewReportItemSchema,
  validateItem(
    item: unknown,
    context: PrReviewValidationContext = {},
  ): ValidationResult<PrReviewReportItem> {
    const parsed = prReviewReportItemSchema.safeParse(item);
    if (!parsed.success) {
      return invalidItem(
        "The review item is not valid.",
        zodIssues(parsed.error, "item"),
      );
    }
    const issues: ResultIssue[] = [];
    if (parsed.data.kind === PR_REVIEW_SUMMARY_KIND) {
      const summaryBody = normalizePublicationBody(
        parsed.data.body,
        "item.body",
        issues,
      );
      if (issues.length > 0) {
        return invalidItem("The review summary is not valid.", issues);
      }
      return {
        ok: true,
        value: Object.freeze({
          kind: PR_REVIEW_SUMMARY_KIND,
          body: summaryBody as string,
        }),
      };
    }

    if (parsed.data.kind === PR_REVIEW_FINDING_KIND) {
      assertRepositoryPath(parsed.data.path, "item.path", issues);
      const findingBody = normalizePublicationBody(
        parsed.data.body,
        "item.body",
        issues,
      );
      if (issues.length === 0 && context?.diffLineIndex !== undefined) {
        const ranges = context.diffLineIndex.get(parsed.data.path);
        if (ranges === undefined) {
          issues.push({
            path: "item.path",
            message: "the finding path is not present in the review diff",
          });
        } else if (!rangesContainLine(ranges, parsed.data.line)) {
          issues.push({
            path: "item.line",
            message:
              "the finding line is not a RIGHT-side line in the review diff",
          });
        }
      }
      if (issues.length > 0) {
        return invalidItem("The review finding is not valid.", issues);
      }
      return {
        ok: true,
        value: Object.freeze({
          kind: PR_REVIEW_FINDING_KIND,
          path: parsed.data.path,
          line: parsed.data.line,
          body: findingBody as string,
        }),
      };
    }
    issues.push({
      path: "item.kind",
      message: "expected 'summary' or 'finding'",
    });
    return invalidItem("The review item is not valid.", issues);
  },
  validateResult(
    items: readonly PrReviewReportItem[],
  ): ValidationResult<PrReviewReportResult> {
    const summaries = items.filter(
      (item): item is PrReviewSummaryItem => item.kind === "summary",
    );
    if (summaries.length !== 1) {
      return {
        ok: false,
        code: summaries.length === 0 ? "missing-result" : "invalid-item",
        message:
          summaries.length === 0
            ? "A review summary must be submitted before the result can be finalized."
            : "Exactly one review summary may be submitted.",
        issues: Object.freeze([
          Object.freeze({
            path: "items.summary",
            message: `expected one summary, received ${summaries.length}`,
          }),
        ]),
      };
    }
    const findings = items.filter(
      (item): item is PrReviewFindingItem => item.kind === "finding",
    );
    const summary = summaries[0]!;
    const bodyLength =
      summary.body.length +
      findings.reduce((total, finding) => total + finding.body.length, 0);
    const reportLength = JSON.stringify({
      summary: summary.body,
      findings: findings.map(({ path, line, body }) => ({ path, line, body })),
    }).length;
    if (
      findings.length > MAX_PR_AGENT_REVIEW_FINDINGS ||
      bodyLength > MAX_PUBLICATION_BODY_CHARS ||
      reportLength > MAX_REPORT_CHARS
    ) {
      return invalidResult(
        "The review report exceeds a publication limit.",
        "items",
        `expected at most ${MAX_PR_AGENT_REVIEW_FINDINGS} findings and bounded publication text`,
      );
    }
    return {
      ok: true,
      value: Object.freeze({ summary, findings: Object.freeze(findings) }),
    };
  },
});

/**
 * Parses the legacy final-text report envelope and delegates all field,
 * sanitization, aggregate length, path, and line validation to the one PR
 * review contract. The envelope only extracts item candidates.
 */
export async function parseLegacyPrReviewReport(
  finalText: string,
): Promise<ValidationResult<PrReviewReportResult>> {
  if (finalText.trim() === "") {
    return invalidResult(
      "The final review report is empty.",
      "report",
      "expected one complete JSON object",
    );
  }
  if (finalText.length > MAX_REPORT_CHARS) {
    return invalidResult(
      "The final review report is too large.",
      "report",
      `expected at most ${MAX_REPORT_CHARS} characters`,
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(finalText) as unknown;
  } catch {
    return invalidResult(
      "The final review report must be one complete JSON object.",
      "report",
      "expected valid JSON",
    );
  }

  const envelope = legacyPrReviewReportEnvelopeSchema.safeParse(value);
  if (!envelope.success) {
    return invalidItem(
      "The final review report is not valid.",
      zodIssues(envelope.error, "report"),
    );
  }

  const findings = envelope.data.findings.map((finding) => {
    const record = isRecord(finding) ? finding : {};
    return { ...record, kind: PR_REVIEW_FINDING_KIND };
  });
  const candidates: unknown[] = [
    { kind: PR_REVIEW_SUMMARY_KIND, body: envelope.data.summary },
    ...findings,
  ];
  const validated: PrReviewReportItem[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const result = prReviewReportContract.validateItem(candidate, {});
    if (!result.ok) {
      const prefix =
        index === 0 ? "report.summary" : `report.findings.${index - 1}`;
      return invalidItem(
        result.message,
        result.issues.map((issue) => ({
          path: `${prefix}.${issue.path}`,
          message: issue.message,
        })),
      );
    }
    validated.push(result.value);
  }
  return await prReviewReportContract.validateResult(validated, {});
}

function normalizePublicationBody(
  value: unknown,
  path: string,
  issues: ResultIssue[],
): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = redactSecrets(sanitizeContent(value)).trim();
  if (normalized.length === 0) {
    issues.push({
      path,
      message: "expected content after publication sanitization",
    });
    return undefined;
  }
  return normalized;
}

function invalidResult(
  message: string,
  path: string,
  issueMessage: string,
): ValidationFailure {
  return {
    ok: false,
    code: "invalid-item",
    message,
    issues: Object.freeze([Object.freeze({ path, message: issueMessage })]),
  };
}

function invalidItem(
  message: string,
  issues: readonly ResultIssue[],
): ValidationFailure {
  return {
    ok: false,
    code: "invalid-item",
    message,
    issues: Object.freeze(issues.map((issue) => Object.freeze({ ...issue }))),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRepositoryPath(
  value: unknown,
  path: string,
  issues: ResultIssue[],
): void {
  if (typeof value !== "string" || value === "") {
    issues.push({ path, message: "expected a repository-relative path" });
    return;
  }
  if (
    value.includes("\\") ||
    posix.isAbsolute(value) ||
    /^[A-Za-z]:/.test(value) ||
    value
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  ) {
    issues.push({
      path,
      message: "expected a canonical repository-relative path",
    });
  }
}
