import { posix } from "node:path";
import { redactSecrets, sanitizeContent } from "../github/utils/sanitizer";
import {
  normalizeLineRanges,
  rangesContainLine,
  type LineRange,
} from "../shared/line-ranges";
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

export interface ResultContract<TItem, TResult, TItemContext, TResultContext> {
  readonly id: string;
  validateItem(item: unknown, context: TItemContext): ValidationResult<TItem>;
  validateResult(
    items: readonly TItem[],
    context: TResultContext,
  ): ValidationResult<TResult> | Promise<ValidationResult<TResult>>;
}

export const COMMENT_REPLY_CONTRACT_ID = "comment-reply@1";
const MAX_COMMENT_REPLY_CHARS = 65_536;

export interface CommentReplyItem {
  readonly kind: "reply";
  readonly body: string;
}

export interface CommentReplyResult {
  readonly reply: CommentReplyItem;
}

export const commentReplyContract: ResultContract<
  CommentReplyItem,
  CommentReplyResult,
  undefined,
  undefined
> = Object.freeze({
  id: COMMENT_REPLY_CONTRACT_ID,
  validateItem(item: unknown): ValidationResult<CommentReplyItem> {
    const issues: ResultIssue[] = [];
    const record = asRecord(item, "item", issues);
    assertExactKeys(record, ["kind", "body"], "item", issues);
    assertLiteral(record.kind, "reply", "item.kind", issues);
    assertNonEmptyString(record.body, "item.body", issues);
    assertMaxStringLength(
      record.body,
      MAX_COMMENT_REPLY_CHARS,
      "item.body",
      issues,
    );
    const body = normalizePublicationBody(record.body, "item.body", issues);
    if (issues.length > 0) {
      return invalidItem("The comment reply is not valid.", issues);
    }
    return {
      ok: true,
      value: Object.freeze({ kind: "reply", body: body as string }),
    };
  },
  validateResult(
    items: readonly CommentReplyItem[],
  ): ValidationResult<CommentReplyResult> {
    if (items.length !== 1) {
      return {
        ok: false,
        code: items.length === 0 ? "missing-result" : "invalid-item",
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

export type { LineRange } from "../shared/line-ranges";

/** Repository-relative paths mapped to commentable RIGHT-side diff ranges. */
export type DiffLineIndex = ReadonlyMap<string, readonly LineRange[]>;

export interface PrReviewValidationContext {
  /** When supplied, every finding must point at a known RIGHT-side line. */
  readonly diffLineIndex?: DiffLineIndex;
}

/**
 * Builds a compact index without enumerating individual diff lines. Every
 * snapshot path remains present, including paths with no commentable lines.
 */
export function createDiffLineIndex(
  lineRanges: Readonly<Record<string, readonly LineRange[]>>,
): DiffLineIndex {
  const index = new Map<string, readonly LineRange[]>();
  for (const [path, ranges] of Object.entries(lineRanges)) {
    index.set(path, normalizeLineRanges(ranges));
  }
  return index;
}
export const prReviewReportContract: ResultContract<
  PrReviewReportItem,
  PrReviewReportResult,
  PrReviewValidationContext,
  PrReviewValidationContext
> = Object.freeze({
  id: PR_REVIEW_REPORT_CONTRACT_ID,
  validateItem(
    item: unknown,
    context: PrReviewValidationContext = {},
  ): ValidationResult<PrReviewReportItem> {
    const issues: ResultIssue[] = [];
    const record = asRecord(item, "item", issues);
    if (record.kind === "summary") {
      assertExactKeys(record, ["kind", "body"], "item", issues);
      assertNonEmptyString(record.body, "item.body", issues);
      assertMaxStringLength(
        record.body,
        MAX_SUMMARY_CHARS,
        "item.body",
        issues,
      );
      const summaryBody = normalizePublicationBody(
        record.body,
        "item.body",
        issues,
      );
      if (issues.length > 0) {
        return invalidItem("The review summary is not valid.", issues);
      }
      return {
        ok: true,
        value: Object.freeze({
          kind: "summary",
          body: summaryBody as string,
        }),
      };
    }

    if (record.kind === "finding") {
      assertExactKeys(record, ["kind", "path", "line", "body"], "item", issues);
      assertRepositoryPath(record.path, "item.path", issues);
      assertPositiveInteger(record.line, "item.line", issues);
      assertNonEmptyString(record.body, "item.body", issues);
      assertMaxStringLength(
        record.body,
        MAX_FINDING_CHARS,
        "item.body",
        issues,
      );
      const findingBody = normalizePublicationBody(
        record.body,
        "item.body",
        issues,
      );
      if (
        issues.length === 0 &&
        context.diffLineIndex !== undefined &&
        typeof record.path === "string"
      ) {
        const ranges = context.diffLineIndex.get(record.path);
        if (ranges === undefined) {
          issues.push({
            path: "item.path",
            message: "the finding path is not present in the review diff",
          });
        } else if (!rangesContainLine(ranges, record.line as number)) {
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
          kind: "finding",
          path: record.path as string,
          line: record.line as number,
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

function assertMaxStringLength(
  value: unknown,
  max: number,
  path: string,
  issues: ResultIssue[],
): void {
  if (typeof value === "string" && value.length > max) {
    issues.push({ path, message: `expected at most ${max} characters` });
  }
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

function asRecord(
  value: unknown,
  path: string,
  issues: ResultIssue[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push({ path, message: "expected an object" });
    return {};
  }
  return value as Record<string, unknown>;
}

function assertExactKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ResultIssue[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      issues.push({ path: `${path}.${key}`, message: "unknown field" });
    }
  }
}

function assertLiteral(
  value: unknown,
  expected: string,
  path: string,
  issues: ResultIssue[],
): void {
  if (value !== expected) {
    issues.push({ path, message: `expected '${expected}'` });
  }
}

function assertNonEmptyString(
  value: unknown,
  path: string,
  issues: ResultIssue[],
): void {
  if (typeof value !== "string" || value.trim() === "") {
    issues.push({ path, message: "expected a non-empty string" });
  }
}

function assertPositiveInteger(
  value: unknown,
  path: string,
  issues: ResultIssue[],
): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    issues.push({ path, message: "expected a positive safe integer" });
  }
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
