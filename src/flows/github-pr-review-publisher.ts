import { createHash } from "node:crypto";

import { z } from "zod";

import { redactSecrets, sanitizeContent } from "../github/utils/sanitizer";
import {
  PR_REVIEW_REPORT_CONTRACT_ID,
  prReviewReportContract,
  type PrReviewReportItem,
  type PrReviewReportResult,
} from "../mcp/result-contracts";
import { rangesContainLine, type LineRangeIndex } from "../shared/line-ranges";
import { retryWithBackoff, type RetryOptions } from "../utils/retry";
import { canonicalWorkflowPlanJson } from "./workflow-plan";
import type { NodeOutputInput } from "./node-result-store";
import type {
  WorkflowPublishExecutionRequest,
  WorkflowPublishExecutor,
} from "./workflow-runtime";

export const GITHUB_PR_REVIEW_PUBLISH_ID = "github-pr-review" as const;
export const PUBLICATION_RESULT_CONTRACT_ID = "publication-result@1" as const;
export const GITHUB_PR_REVIEW_MARKER_PREFIX = "agent-publication" as const;

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._:@/-]{1,200}$/;
const SAFE_WORKFLOW_TOKEN_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_SHA_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_REPOSITORY_PART = /^[A-Za-z0-9_.-]+$/;
const SAFE_AUTHOR_LOGIN = /^[A-Za-z0-9_.-]+(?:\[bot\])?$/;
const MODEL_MARKER_PATTERN = /<!--\s*agent-publication\b/i;
const MAX_WARNINGS = 10;
const PUBLICATION_MARKER_MAX_CHARS = 1_024;
const COMPACT_COMPONENT_MAX_CHARS = 64;

export const GITHUB_PR_REVIEW_DEFAULT_RETRY_OPTIONS = Object.freeze({
  maxAttempts: 2,
  initialDelayMs: 5_000,
  maxDelayMs: 20_000,
  backoffFactor: 2,
});

export type GitHubPrReviewPublicationStatus =
  | "published"
  | "existing"
  | "skipped-stale";

export type GitHubPrReviewPublicationErrorCode =
  | "PUBLICATION_INPUT_INVALID"
  | "PUBLICATION_CONTRACT_MISMATCH"
  | "PUBLICATION_LINE_INVALID"
  | "PUBLICATION_TARGET_INVALID"
  | "PUBLICATION_PR_NOT_OPEN"
  | "PUBLICATION_REPOSITORY_CHANGED"
  | "PUBLICATION_BASE_CHANGED"
  | "PUBLICATION_HEAD_CHANGED"
  | "PUBLICATION_FORBIDDEN"
  | "PUBLICATION_RATE_LIMITED"
  | "PUBLICATION_API_ERROR"
  | "PUBLICATION_RESPONSE_INVALID"
  | "PUBLICATION_RESPONSE_AMBIGUOUS"
  | "PUBLICATION_IDEMPOTENCY_LOOKUP_FAILED"
  | "PUBLICATION_IDEMPOTENCY_CONFLICT"
  | "PUBLICATION_PAYLOAD_CHANGED"
  | "PUBLICATION_MARKER_INVALID"
  | "PUBLICATION_LOCK_UNAVAILABLE"
  | "PUBLICATION_LOCK_RELEASE_FAILED"
  | "PUBLICATION_CONCURRENCY_UNAVAILABLE"
  | "PUBLICATION_CONCURRENCY_KEY_INVALID"
  | "PUBLICATION_CONCURRENCY_KEY_MISMATCH"
  | "PUBLICATION_ABORTED";

export class GitHubPrReviewPublicationError extends Error {
  readonly code: GitHubPrReviewPublicationErrorCode;
  readonly retryable: boolean;

  constructor(
    code: GitHubPrReviewPublicationErrorCode,
    message: string,
    retryable = false,
  ) {
    super(message);
    this.name = "GitHubPrReviewPublicationError";
    this.code = code;
    this.retryable = retryable;
  }
}

export class GitHubPrReviewClientError extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly retryable: boolean | null;
  readonly ambiguous: boolean | null;

  constructor(
    message: string,
    options: {
      readonly status?: number | null;
      readonly code?: string | null;
      readonly retryable?: boolean | null;
      readonly ambiguous?: boolean | null;
    } = {},
  ) {
    super(message);
    this.name = "GitHubPrReviewClientError";
    this.status = options.status ?? null;
    this.code = options.code ?? null;
    this.retryable = options.retryable ?? null;
    this.ambiguous = options.ambiguous ?? null;
  }
}

export interface GitHubPrReviewRepositoryRef {
  readonly id: number;
  readonly fullName: string;
}

export interface GitHubPrReviewTrigger {
  readonly kind: "opened" | "comment" | "review" | "manual";
  readonly identity: string;
  /** Allow an existing marker from another workflow run to satisfy this trigger. */
  readonly stableAcrossRuns?: boolean;
}

export interface GitHubPrReviewTarget {
  readonly repository: GitHubPrReviewRepositoryRef;
  readonly baseRepository: GitHubPrReviewRepositoryRef;
  readonly headRepository: GitHubPrReviewRepositoryRef;
  readonly pullRequestNumber: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly trigger: GitHubPrReviewTrigger;
  readonly workflowRunId: string;
  readonly expectedReviewAuthorLogin: string;
}

export interface GitHubPrReviewPullRequestState {
  readonly repository: GitHubPrReviewRepositoryRef;
  readonly baseRepository: GitHubPrReviewRepositoryRef;
  readonly headRepository: GitHubPrReviewRepositoryRef;
  readonly pullRequestNumber: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
}

export interface GitHubPrReviewInlineComment {
  readonly path: string;
  readonly line: number;
  readonly side: "RIGHT";
  readonly body: string;
}

export interface GitHubPrReviewCreateRequest {
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly pullRequestNumber: number;
  readonly commitId: string;
  readonly event: "COMMENT";
  readonly body: string;
  readonly comments: readonly GitHubPrReviewInlineComment[];
  readonly signal?: AbortSignal;
}

export interface GitHubPrReviewAuthor {
  readonly login: string;
  readonly id: number | null;
  readonly type: string;
}

export interface GitHubPrReviewRecord {
  readonly id: number;
  readonly url: string;
  readonly commitId: string;
  readonly state:
    | "COMMENT"
    | "APPROVED"
    | "CHANGES_REQUESTED"
    | "PENDING"
    | "DISMISSED";
  readonly author: GitHubPrReviewAuthor;
  readonly body: string;
}

export interface GitHubPrReviewClient {
  getPullRequest(input: {
    readonly repositoryFullName: string;
    readonly pullRequestNumber: number;
    readonly signal?: AbortSignal;
  }): Promise<GitHubPrReviewPullRequestState>;
  listReviews(input: {
    readonly repositoryFullName: string;
    readonly pullRequestNumber: number;
    readonly signal?: AbortSignal;
  }): Promise<readonly GitHubPrReviewRecord[]>;
  createReview(
    input: GitHubPrReviewCreateRequest,
  ): Promise<GitHubPrReviewRecord>;
}

export interface GitHubPrReviewReportInput {
  readonly contractId: string;
  readonly digest: string;
  readonly value: unknown;
}

export interface GitHubPrReviewWorkflowIdentity {
  readonly id: string;
  readonly version: number;
}

export interface GitHubPrReviewPublishInput {
  readonly report: GitHubPrReviewReportInput;
  readonly workflow: GitHubPrReviewWorkflowIdentity;
  readonly attemptIndex: number;
  readonly signal?: AbortSignal;
}

export interface GitHubPrReviewPublicationReceipt {
  readonly version: 1;
  readonly provider: "github";
  readonly status: GitHubPrReviewPublicationStatus;
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly pullRequestNumber: number;
  readonly publicationKey: string;
  readonly marker: string;
  readonly reportDigest: string;
  readonly commitId: string;
  readonly baseSha: string;
  readonly event: "COMMENT";
  readonly findingCount: number;
  readonly reviewId: number | null;
  readonly reviewUrl: string | null;
  readonly reviewCommitId: string | null;
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly workflowRunId: string;
  readonly attemptIndex: number;
  readonly triggerKind: GitHubPrReviewTrigger["kind"];
  readonly triggerIdentity: string;
  readonly createAttempts: number;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly errorCode: GitHubPrReviewPublicationErrorCode | null;
  readonly warnings: readonly string[];
}

export const githubPrReviewPublicationReceiptSchema = z.strictObject({
  version: z.literal(1),
  provider: z.literal("github"),
  status: z.enum(["published", "existing", "skipped-stale"]),
  repositoryId: z.number().int().positive(),
  repositoryFullName: z.string().min(3).max(201),
  pullRequestNumber: z.number().int().positive(),
  publicationKey: z.string().regex(SHA256_PATTERN),
  marker: z.string().min(1).max(PUBLICATION_MARKER_MAX_CHARS),
  reportDigest: z.string().regex(SHA256_PATTERN),
  commitId: z.string().min(1).max(100),
  baseSha: z.string().min(1).max(100),
  event: z.literal("COMMENT"),
  findingCount: z.number().int().nonnegative(),
  reviewId: z.number().int().positive().nullable(),
  reviewUrl: z.string().url().nullable(),
  reviewCommitId: z.string().min(1).max(100).nullable(),
  workflowId: z.string().min(1).max(100),
  workflowVersion: z.number().int().positive(),
  workflowRunId: z.string().min(1).max(200),
  attemptIndex: z.number().int().positive(),
  triggerKind: z.enum(["opened", "comment", "review", "manual"]),
  triggerIdentity: z.string().min(1).max(200),
  createAttempts: z.number().int().nonnegative(),
  startedAt: z.string().datetime({ offset: true }),
  completedAt: z.string().datetime({ offset: true }),
  errorCode: z.string().min(1).max(100).nullable(),
  warnings: z.array(z.string().min(1).max(200)).max(MAX_WARNINGS),
});

export interface GitHubPrReviewLockLease {
  release(): Promise<void>;
}

/** Required Host lease shared across runners; an in-process mutex is insufficient. */
export interface GitHubPrReviewCrossProcessLock {
  acquire(input: {
    readonly publicationKey: string;
    readonly signal?: AbortSignal;
  }): Promise<GitHubPrReviewLockLease>;
}

export interface GitHubPrReviewPublisherOptions {
  readonly lock: GitHubPrReviewCrossProcessLock;
  readonly clock?: {
    now(): Date;
  };
  readonly retry?: Omit<RetryOptions, "shouldRetry">;
  /** Host-owned seam for marker-boundary tests; never sourced from model or user input. */
  readonly markerFactory?: typeof createGitHubPrReviewMarker;
}

interface ParsedReport {
  readonly value: PrReviewReportResult;
  readonly digest: string;
  readonly markerBody: string;
}

interface PublicationMarker {
  readonly operation: string;
  readonly key: string;
  readonly report: string;
  readonly workflow: string;
  readonly trigger: string;
  readonly run: string;
  readonly attempt: string;
  readonly head: string;
}

interface ExistingReview {
  readonly review: GitHubPrReviewRecord;
  readonly marker: PublicationMarker;
}

interface PublicationCoreResult {
  readonly status: "published" | "existing" | "skipped-stale";
  readonly review: GitHubPrReviewRecord | null;
  readonly errorCode: GitHubPrReviewPublicationErrorCode | null;
  readonly warnings: readonly string[];
}

const DEFAULT_CLOCK = Object.freeze({
  now: () => new Date(),
});

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function fail(
  code: GitHubPrReviewPublicationErrorCode,
  message: string,
  retryable = false,
): never {
  throw new GitHubPrReviewPublicationError(code, message, retryable);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    fail("PUBLICATION_ABORTED", "Publication was aborted.", false);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validRepositoryRef(value: GitHubPrReviewRepositoryRef): boolean {
  if (!Number.isSafeInteger(value.id) || value.id <= 0) return false;
  const parts = value.fullName.split("/");
  return (
    parts.length === 2 &&
    parts.every((part) => SAFE_REPOSITORY_PART.test(part) && part.length <= 100)
  );
}

function validTarget(target: GitHubPrReviewTarget): boolean {
  return (
    validRepositoryRef(target.repository) &&
    validRepositoryRef(target.baseRepository) &&
    validRepositoryRef(target.headRepository) &&
    Number.isSafeInteger(target.pullRequestNumber) &&
    target.pullRequestNumber > 0 &&
    SAFE_SHA_PATTERN.test(target.baseSha) &&
    SAFE_SHA_PATTERN.test(target.headSha) &&
    SAFE_TOKEN_PATTERN.test(target.trigger.identity) &&
    SAFE_TOKEN_PATTERN.test(target.workflowRunId) &&
    SAFE_AUTHOR_LOGIN.test(target.expectedReviewAuthorLogin) &&
    target.expectedReviewAuthorLogin.length <= 100
  );
}

function validWorkflowIdentity(
  workflow: GitHubPrReviewWorkflowIdentity,
): boolean {
  return (
    SAFE_WORKFLOW_TOKEN_PATTERN.test(workflow.id) &&
    Number.isSafeInteger(workflow.version) &&
    workflow.version > 0
  );
}

function validPullRequestState(value: GitHubPrReviewPullRequestState): boolean {
  return (
    validRepositoryRef(value.repository) &&
    validRepositoryRef(value.baseRepository) &&
    validRepositoryRef(value.headRepository) &&
    Number.isSafeInteger(value.pullRequestNumber) &&
    value.pullRequestNumber > 0 &&
    SAFE_SHA_PATTERN.test(value.baseSha) &&
    SAFE_SHA_PATTERN.test(value.headSha) &&
    (value.state === "open" || value.state === "closed") &&
    typeof value.merged === "boolean"
  );
}

function validReviewRecord(value: GitHubPrReviewRecord): boolean {
  return (
    Number.isSafeInteger(value.id) &&
    value.id > 0 &&
    value.url.startsWith("https://") &&
    SAFE_SHA_PATTERN.test(value.commitId) &&
    (value.state === "COMMENT" ||
      value.state === "APPROVED" ||
      value.state === "CHANGES_REQUESTED" ||
      value.state === "PENDING" ||
      value.state === "DISMISSED") &&
    typeof value.author === "object" &&
    value.author !== null &&
    SAFE_AUTHOR_LOGIN.test(value.author.login) &&
    value.author.login.length <= 100 &&
    (value.author.id === null ||
      (Number.isSafeInteger(value.author.id) && value.author.id > 0)) &&
    typeof value.author.type === "string" &&
    value.author.type.length > 0 &&
    value.author.type.length <= 50 &&
    typeof value.body === "string"
  );
}

function sameRepository(
  left: GitHubPrReviewRepositoryRef,
  right: GitHubPrReviewRepositoryRef,
): boolean {
  return left.id === right.id && left.fullName === right.fullName;
}

function staleCode(
  target: GitHubPrReviewTarget,
  state: GitHubPrReviewPullRequestState,
): GitHubPrReviewPublicationErrorCode | null {
  if (
    state.repository.id !== target.repository.id ||
    state.repository.fullName !== target.repository.fullName ||
    !sameRepository(state.baseRepository, target.baseRepository) ||
    !sameRepository(state.headRepository, target.headRepository) ||
    state.pullRequestNumber !== target.pullRequestNumber
  ) {
    return "PUBLICATION_REPOSITORY_CHANGED";
  }
  if (state.state !== "open" || state.merged) {
    return "PUBLICATION_PR_NOT_OPEN";
  }
  if (state.baseSha !== target.baseSha) {
    return "PUBLICATION_BASE_CHANGED";
  }
  if (state.headSha !== target.headSha) {
    return "PUBLICATION_HEAD_CHANGED";
  }
  return null;
}

function safePublicationBody(value: string, path: string): string {
  if (value.length === 0 || MODEL_MARKER_PATTERN.test(value)) {
    fail("PUBLICATION_INPUT_INVALID", `${path} contains a reserved marker.`);
  }
  if (
    sanitizeContent(value) !== value ||
    redactSecrets(value) !== value ||
    /(?:\r\n|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f])/.test(value)
  ) {
    fail(
      "PUBLICATION_INPUT_INVALID",
      `${path} contains unsafe or unsanitized publication text.`,
    );
  }
  return value;
}

function parseMarker(body: string): PublicationMarker | null {
  const match = body.match(/<!--\s*agent-publication\s+([^>]*?)\s*-->\s*$/i);
  if (match === null) return null;
  const fields = new Map<string, string>();
  for (const token of match[1]!.trim().split(/\s+/)) {
    const separator = token.indexOf("=");
    if (separator <= 0 || separator === token.length - 1) return null;
    const name = token.slice(0, separator);
    const value = token.slice(separator + 1);
    if (fields.has(name)) return null;
    fields.set(name, value);
  }
  const operation = fields.get("operation");
  const key = fields.get("key");
  const report = fields.get("report");
  const workflow = fields.get("workflow");
  const trigger = fields.get("trigger");
  const run = fields.get("run");
  const attempt = fields.get("attempt");
  const head = fields.get("head");
  if (
    operation === undefined ||
    key === undefined ||
    report === undefined ||
    workflow === undefined ||
    trigger === undefined ||
    run === undefined ||
    attempt === undefined ||
    head === undefined ||
    !SHA256_PATTERN.test(key) ||
    !SHA256_PATTERN.test(report)
  ) {
    return null;
  }
  return Object.freeze({
    operation,
    key,
    report,
    workflow,
    trigger,
    run,
    attempt,
    head,
  });
}

export function isPublishedOpeningReview(
  body: string,
  pullRequestId: number,
  headSha: string,
): boolean {
  const marker = parseMarker(body);
  return (
    marker?.operation === GITHUB_PR_REVIEW_PUBLISH_ID &&
    marker.workflow === "pr-review" &&
    marker.trigger ===
      `opened:${compactMarkerComponent(`pull-request-opened:${pullRequestId}`)}` &&
    marker.head === headSha
  );
}

async function validateReport(
  input: GitHubPrReviewReportInput,
  lineRanges: LineRangeIndex,
): Promise<ParsedReport> {
  if (input.contractId !== PR_REVIEW_REPORT_CONTRACT_ID) {
    fail(
      "PUBLICATION_CONTRACT_MISMATCH",
      `Expected ${PR_REVIEW_REPORT_CONTRACT_ID}, received ${input.contractId}.`,
    );
  }
  if (!SHA256_PATTERN.test(input.digest)) {
    fail("PUBLICATION_INPUT_INVALID", "The report digest is invalid.");
  }
  if (!isRecord(input.value)) {
    fail("PUBLICATION_INPUT_INVALID", "The review report must be an object.");
  }
  const summary = input.value.summary;
  const findings = input.value.findings;
  if (!isRecord(summary) || !Array.isArray(findings)) {
    fail(
      "PUBLICATION_INPUT_INVALID",
      "The review report must include one summary and a findings array.",
    );
  }
  if (findings.some((finding) => !isRecord(finding))) {
    fail(
      "PUBLICATION_INPUT_INVALID",
      "Every review finding must be an object.",
    );
  }
  const candidates: PrReviewReportItem[] = [
    summary as unknown as PrReviewReportItem,
    ...(findings as unknown as PrReviewReportItem[]),
  ];
  const validated: PrReviewReportItem[] = [];
  for (const candidate of candidates) {
    const result = prReviewReportContract.validateItem(candidate, {
      diffLineIndex: lineRanges,
    });
    if (!result.ok) {
      fail(
        candidate.kind === "finding"
          ? "PUBLICATION_LINE_INVALID"
          : "PUBLICATION_INPUT_INVALID",
        `The review report failed publication validation at ${result.issues[0]?.path ?? "item"}.`,
      );
    }
    if (result.value.kind === "finding") {
      if (
        candidate.kind !== "finding" ||
        result.value.body !== candidate.body ||
        result.value.path !== candidate.path ||
        result.value.line !== candidate.line
      ) {
        fail(
          "PUBLICATION_INPUT_INVALID",
          "The review report changed during publication sanitization.",
        );
      }
    } else if (
      candidate.kind !== "summary" ||
      result.value.body !== candidate.body
    ) {
      fail(
        "PUBLICATION_INPUT_INVALID",
        "The review report changed during publication sanitization.",
      );
    }
    validated.push(result.value);
  }
  const final = await prReviewReportContract.validateResult(validated, {
    diffLineIndex: lineRanges,
  });
  if (!final.ok) {
    fail(
      "PUBLICATION_INPUT_INVALID",
      "The review report failed whole-result validation.",
    );
  }
  safePublicationBody(final.value.summary.body, "summary.body");
  for (const [index, finding] of final.value.findings.entries()) {
    safePublicationBody(finding.body, `findings.${index}.body`);
    const ranges = lineRanges.get(finding.path);
    if (ranges === undefined || !rangesContainLine(ranges, finding.line)) {
      fail(
        "PUBLICATION_LINE_INVALID",
        `Finding ${index} is not on a known RIGHT-side line.`,
      );
    }
  }
  const canonical = canonicalWorkflowPlanJson(final.value);
  if (typeof canonical !== "string") {
    fail("PUBLICATION_INPUT_INVALID", "The review report is not JSON.");
  }
  const digest = sha256(canonical);
  if (digest !== input.digest) {
    fail(
      "PUBLICATION_INPUT_INVALID",
      "The report digest does not match the finalized report.",
    );
  }
  return Object.freeze({
    value: final.value,
    digest,
    markerBody: final.value.summary.body,
  });
}

export function computeGitHubPrReviewReportDigest(value: unknown): string {
  const canonical = canonicalWorkflowPlanJson(value);
  if (typeof canonical !== "string") {
    fail("PUBLICATION_INPUT_INVALID", "The review report is not JSON.");
  }
  return sha256(canonical);
}

function compactMarkerComponent(value: string): string {
  if (value.length <= COMPACT_COMPONENT_MAX_CHARS) {
    return encodeURIComponent(value);
  }
  return `sha256-${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

export function computeGitHubPrReviewPublicationKey(input: {
  readonly workflow: GitHubPrReviewWorkflowIdentity;
  readonly repository: GitHubPrReviewRepositoryRef;
  readonly pullRequestNumber: number;
  readonly trigger: GitHubPrReviewTrigger;
  readonly baseSha: string;
  readonly headSha: string;
}): string {
  return sha256(
    [
      "github-pr-review:v2",
      `workflow=${input.workflow.id}`,
      `workflowVersion=${input.workflow.version}`,
      `repo=${input.repository.id}:${input.repository.fullName}`,
      `pr=${input.pullRequestNumber}`,
      `trigger=${input.trigger.kind}:${input.trigger.identity}`,
      `base=${input.baseSha}`,
      `head=${input.headSha}`,
    ].join("\n"),
  );
}

export const GITHUB_PR_REVIEW_CONCURRENCY_MODE =
  "github-actions-workflow-concurrency" as const;

const GITHUB_PR_REVIEW_CONCURRENCY_KEY_PATTERN =
  /^github-pr-review:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*:(pull_request|issue_comment):([0-9a-f]{40}|[1-9][0-9]*)$/i;

export function isGitHubPrReviewConcurrencyKey(value: string): boolean {
  return (
    value.length <= 512 && GITHUB_PR_REVIEW_CONCURRENCY_KEY_PATTERN.test(value)
  );
}

export function computeGitHubPrReviewConcurrencyKey(input: {
  readonly repositoryFullName: string;
  readonly pullRequestNumber: number;
  readonly trigger: GitHubPrReviewTrigger;
  readonly headSha: string;
}): string {
  const repository = input.repositoryFullName.split("/");
  if (
    repository.length !== 2 ||
    repository.some(
      (part) => part.length === 0 || !SAFE_REPOSITORY_PART.test(part),
    ) ||
    !Number.isSafeInteger(input.pullRequestNumber) ||
    input.pullRequestNumber <= 0
  ) {
    fail(
      "PUBLICATION_CONCURRENCY_KEY_INVALID",
      "The publication concurrency identity is invalid.",
    );
  }
  const eventName =
    input.trigger.kind === "opened"
      ? "pull_request"
      : input.trigger.kind === "comment"
        ? "issue_comment"
        : null;
  const identityPrefix =
    input.trigger.kind === "opened"
      ? "pull-request-opened:"
      : input.trigger.kind === "comment"
        ? "issue-comment:"
        : null;
  if (eventName === null || identityPrefix === null) {
    fail(
      "PUBLICATION_CONCURRENCY_KEY_INVALID",
      "The publication trigger is not a supported live workflow trigger.",
    );
  }
  const identity = input.trigger.identity;
  const rawEventId = identity.startsWith(identityPrefix)
    ? identity.slice(identityPrefix.length)
    : "";
  if (
    !/^[1-9][0-9]*$/.test(rawEventId) ||
    !Number.isSafeInteger(Number(rawEventId))
  ) {
    fail(
      "PUBLICATION_CONCURRENCY_KEY_INVALID",
      "The publication trigger identity is invalid.",
    );
  }
  const triggerScope =
    input.trigger.kind === "opened" ? input.headSha : rawEventId;
  if (
    input.trigger.kind === "opened" &&
    !/^[0-9a-f]{40}$/i.test(triggerScope)
  ) {
    fail(
      "PUBLICATION_CONCURRENCY_KEY_INVALID",
      "The publication head identity is invalid.",
    );
  }
  const key = `github-pr-review:${input.repositoryFullName}#${input.pullRequestNumber}:${eventName}:${triggerScope}`;
  if (!isGitHubPrReviewConcurrencyKey(key)) {
    fail(
      "PUBLICATION_CONCURRENCY_KEY_INVALID",
      "The publication concurrency key is invalid.",
    );
  }
  return key;
}

export function createGitHubPrReviewMarker(input: {
  readonly publicationKey: string;
  readonly reportDigest: string;
  readonly workflowId: string;
  readonly trigger: GitHubPrReviewTrigger;
  readonly workflowRunId: string;
  readonly attemptIndex: number;
  readonly headSha: string;
}): string {
  const workflow = compactMarkerComponent(input.workflowId);
  const trigger = `${compactMarkerComponent(input.trigger.kind)}:${compactMarkerComponent(input.trigger.identity)}`;
  const run = compactMarkerComponent(input.workflowRunId);
  const head = compactMarkerComponent(input.headSha);
  return `<!-- ${GITHUB_PR_REVIEW_MARKER_PREFIX} operation=${GITHUB_PR_REVIEW_PUBLISH_ID} key=${input.publicationKey} report=${input.reportDigest} workflow=${workflow} trigger=${trigger} run=${run} attempt=${input.attemptIndex} head=${head} -->`;
}

function validateMarker(marker: string, expected: PublicationMarker): string {
  const parsed = parseMarker(marker);
  if (
    marker.length === 0 ||
    marker.length > PUBLICATION_MARKER_MAX_CHARS ||
    parsed === null ||
    !markerMatchesExpected(parsed, expected, true)
  ) {
    fail(
      "PUBLICATION_MARKER_INVALID",
      "The host publication marker exceeds or violates the receipt contract.",
    );
  }
  return marker;
}

function markerMatchesExpected(
  marker: PublicationMarker,
  expected: PublicationMarker,
  includeReport: boolean,
  ignoreRunIdentity = false,
): boolean {
  return (
    marker.operation === expected.operation &&
    marker.key === expected.key &&
    marker.workflow === expected.workflow &&
    marker.trigger === expected.trigger &&
    (ignoreRunIdentity ||
      (marker.run === expected.run && marker.attempt === expected.attempt)) &&
    marker.head === expected.head &&
    (!includeReport || marker.report === expected.report)
  );
}

function classifyClientError(
  error: unknown,
  phase: "read" | "lookup" | "write",
): GitHubPrReviewPublicationError {
  if (error instanceof GitHubPrReviewPublicationError) return error;
  const status =
    error instanceof GitHubPrReviewClientError ? error.status : null;
  const retryableFlag =
    error instanceof GitHubPrReviewClientError ? error.retryable : null;
  const ambiguousFlag =
    error instanceof GitHubPrReviewClientError ? error.ambiguous : null;
  if (status === 401 || status === 403) {
    return new GitHubPrReviewPublicationError(
      "PUBLICATION_FORBIDDEN",
      "GitHub rejected the publication credentials or permissions.",
    );
  }
  if (status === 404) {
    return new GitHubPrReviewPublicationError(
      "PUBLICATION_TARGET_INVALID",
      "The pull request target is unavailable.",
    );
  }
  if (status === 422) {
    return new GitHubPrReviewPublicationError(
      "PUBLICATION_API_ERROR",
      "GitHub rejected the review payload.",
    );
  }
  const retryable =
    retryableFlag ?? (status === 429 || (status !== null && status >= 500));
  if (phase === "lookup") {
    return new GitHubPrReviewPublicationError(
      "PUBLICATION_IDEMPOTENCY_LOOKUP_FAILED",
      "Existing review markers could not be reconciled safely.",
      retryable,
    );
  }
  if (status === 429) {
    return new GitHubPrReviewPublicationError(
      "PUBLICATION_RATE_LIMITED",
      "GitHub rate-limited the publication request.",
      true,
    );
  }
  const ambiguous =
    phase === "write" && (ambiguousFlag ?? (status === null || status >= 500));
  return new GitHubPrReviewPublicationError(
    ambiguous ? "PUBLICATION_RESPONSE_AMBIGUOUS" : "PUBLICATION_API_ERROR",
    ambiguous
      ? "The GitHub write outcome is ambiguous and requires reconciliation."
      : "GitHub did not complete the publication request.",
    retryable || ambiguous,
  );
}

function validateReviewResponse(
  review: GitHubPrReviewRecord,
  target: GitHubPrReviewTarget,
): GitHubPrReviewRecord {
  if (!validReviewRecord(review)) {
    fail(
      "PUBLICATION_RESPONSE_INVALID",
      "GitHub returned an invalid review response.",
    );
  }
  if (review.commitId !== target.headSha) {
    fail(
      "PUBLICATION_HEAD_CHANGED",
      "GitHub returned a review for another commit.",
    );
  }
  if (review.state !== "COMMENT") {
    fail(
      "PUBLICATION_RESPONSE_INVALID",
      "GitHub returned a non-COMMENT review response.",
    );
  }
  if (review.author.login !== target.expectedReviewAuthorLogin) {
    fail(
      "PUBLICATION_RESPONSE_INVALID",
      "GitHub returned a review authored by an unexpected identity.",
    );
  }
  return Object.freeze({ ...review });
}

export class GitHubPrReviewPublisher implements WorkflowPublishExecutor {
  readonly #client: GitHubPrReviewClient;
  readonly #target: GitHubPrReviewTarget;
  readonly #lineRanges: LineRangeIndex;
  readonly #clock: NonNullable<GitHubPrReviewPublisherOptions["clock"]>;
  readonly #retry: Omit<RetryOptions, "shouldRetry">;
  readonly #lock: GitHubPrReviewCrossProcessLock;
  readonly #markerFactory: typeof createGitHubPrReviewMarker;
  readonly #localLocks = new Map<string, Promise<void>>();

  constructor(
    client: GitHubPrReviewClient,
    target: GitHubPrReviewTarget,
    lineRanges: LineRangeIndex,
    options: GitHubPrReviewPublisherOptions,
  ) {
    if (!validTarget(target)) {
      fail(
        "PUBLICATION_TARGET_INVALID",
        "The PR review publication target is invalid.",
      );
    }
    this.#client = client;
    this.#target = Object.freeze({
      ...target,
      repository: Object.freeze({ ...target.repository }),
      baseRepository: Object.freeze({ ...target.baseRepository }),
      headRepository: Object.freeze({ ...target.headRepository }),
      trigger: Object.freeze({ ...target.trigger }),
    });
    this.#lineRanges = lineRanges;
    this.#clock = options.clock ?? DEFAULT_CLOCK;
    this.#retry = Object.freeze({
      ...GITHUB_PR_REVIEW_DEFAULT_RETRY_OPTIONS,
      ...(options.retry ?? {}),
    });
    if (typeof options.lock?.acquire !== "function") {
      fail(
        "PUBLICATION_LOCK_UNAVAILABLE",
        "A cross-process publication lock is required.",
      );
    }
    this.#lock = options.lock;
    this.#markerFactory = options.markerFactory ?? createGitHubPrReviewMarker;
  }

  async execute(
    input: WorkflowPublishExecutionRequest,
  ): Promise<readonly NodeOutputInput[]> {
    if (input.node.publish.handler !== GITHUB_PR_REVIEW_PUBLISH_ID) {
      fail(
        "PUBLICATION_TARGET_INVALID",
        "The publish node does not use the GitHub PR review publisher.",
      );
    }
    const canonical = Object.entries(input.node.outputs).find(
      ([, output]) => output.canonical,
    );
    if (
      canonical === undefined ||
      canonical[1].contractId !== PUBLICATION_RESULT_CONTRACT_ID
    ) {
      fail(
        "PUBLICATION_CONTRACT_MISMATCH",
        "The publish node does not declare publication-result@1.",
      );
    }
    if (input.input.status !== "succeeded") {
      fail("PUBLICATION_INPUT_INVALID", "The review report is unavailable.");
    }
    const digest = computeGitHubPrReviewReportDigest(input.input.value);
    const receipt = await this.publish({
      report: {
        contractId: input.input.contractId,
        digest,
        value: input.input.value,
      },
      workflow: {
        id: input.plan.workflowId,
        version: input.plan.workflowVersion,
      },
      attemptIndex: input.attemptIndex,
      signal: input.signal,
    });
    return Object.freeze([
      Object.freeze({
        name: canonical[0],
        contract: PUBLICATION_RESULT_CONTRACT_ID,
        canonical: true,
        value: receipt,
      }),
    ]);
  }

  async publish(
    input: GitHubPrReviewPublishInput,
  ): Promise<GitHubPrReviewPublicationReceipt> {
    throwIfAborted(input.signal);
    if (
      !validWorkflowIdentity(input.workflow) ||
      !Number.isSafeInteger(input.attemptIndex) ||
      input.attemptIndex <= 0
    ) {
      fail(
        "PUBLICATION_INPUT_INVALID",
        "The workflow or attempt identity is invalid.",
      );
    }
    const startedAt = this.nowIso();
    const report = await validateReport(input.report, this.#lineRanges);
    const publicationKey = computeGitHubPrReviewPublicationKey({
      workflow: input.workflow,
      repository: this.#target.repository,
      pullRequestNumber: this.#target.pullRequestNumber,
      trigger: this.#target.trigger,
      baseSha: this.#target.baseSha,
      headSha: this.#target.headSha,
    });
    const markerInput = {
      publicationKey,
      reportDigest: report.digest,
      workflowId: input.workflow.id,
      trigger: this.#target.trigger,
      workflowRunId: this.#target.workflowRunId,
      attemptIndex: input.attemptIndex,
      headSha: this.#target.headSha,
    } as const;
    const expectedMarker = parseMarker(createGitHubPrReviewMarker(markerInput));
    if (expectedMarker === null) {
      fail(
        "PUBLICATION_MARKER_INVALID",
        "The host publication marker could not be constructed.",
      );
    }
    const marker = validateMarker(
      this.#markerFactory(markerInput),
      expectedMarker,
    );

    return await this.withLocalPublicationLock(publicationKey, async () => {
      throwIfAborted(input.signal);
      const initialState = await this.readPullRequest(input.signal);
      const initialStale = staleCode(this.#target, initialState);
      if (initialStale !== null) {
        return this.receipt({
          status: "skipped-stale",
          report,
          input,
          publicationKey,
          marker,
          review: null,
          errorCode: initialStale,
          warnings: [initialStale],
          createAttempts: 0,
          startedAt,
        });
      }

      const prereadExisting = await this.findExisting(
        expectedMarker,
        input.signal,
      );
      if (prereadExisting !== null) {
        return this.receipt({
          status: "existing",
          report,
          input,
          publicationKey,
          marker,
          review: prereadExisting.review,
          errorCode:
            prereadExisting.marker.report === report.digest
              ? null
              : "PUBLICATION_PAYLOAD_CHANGED",
          warnings:
            prereadExisting.marker.report === report.digest
              ? []
              : ["PUBLICATION_PAYLOAD_CHANGED"],
          createAttempts: 0,
          startedAt,
        });
      }

      const lease = await this.acquireCrossProcessLock(
        publicationKey,
        input.signal,
      );
      try {
        const lockedExisting = await this.findExisting(
          expectedMarker,
          input.signal,
        );
        if (lockedExisting !== null) {
          return this.receipt({
            status: "existing",
            report,
            input,
            publicationKey,
            marker,
            review: lockedExisting.review,
            errorCode:
              lockedExisting.marker.report === report.digest
                ? null
                : "PUBLICATION_PAYLOAD_CHANGED",
            warnings:
              lockedExisting.marker.report === report.digest
                ? []
                : ["PUBLICATION_PAYLOAD_CHANGED"],
            createAttempts: 0,
            startedAt,
          });
        }

        let createAttempts = 0;
        let core: PublicationCoreResult;
        try {
          core = await retryWithBackoff(
            async () => {
              throwIfAborted(input.signal);
              if (createAttempts > 0) {
                const reconciled = await this.findExisting(
                  expectedMarker,
                  input.signal,
                );
                if (reconciled !== null) {
                  return Object.freeze({
                    status: "existing" as const,
                    review: reconciled.review,
                    errorCode: null,
                    warnings: Object.freeze([]),
                  });
                }
              }
              const fresh = await this.readPullRequest(input.signal);
              const freshStale = staleCode(this.#target, fresh);
              if (freshStale !== null) {
                return Object.freeze({
                  status: "skipped-stale" as const,
                  review: null,
                  errorCode: freshStale,
                  warnings: Object.freeze([freshStale]),
                });
              }

              createAttempts += 1;
              let created: GitHubPrReviewRecord;
              try {
                created = validateReviewResponse(
                  await this.#client.createReview({
                    repositoryId: this.#target.repository.id,
                    repositoryFullName: this.#target.repository.fullName,
                    pullRequestNumber: this.#target.pullRequestNumber,
                    commitId: this.#target.headSha,
                    event: "COMMENT",
                    body: `${report.markerBody}\n\n${marker}`,
                    comments: Object.freeze(
                      report.value.findings.map((finding) =>
                        Object.freeze({
                          path: finding.path,
                          line: finding.line,
                          side: "RIGHT" as const,
                          body: finding.body,
                        }),
                      ),
                    ),
                    ...(input.signal === undefined
                      ? {}
                      : { signal: input.signal }),
                  }),
                  this.#target,
                );
              } catch (error) {
                const failure = classifyClientError(error, "write");
                let reconciled: ExistingReview | null;
                try {
                  reconciled = await this.findExisting(
                    expectedMarker,
                    input.signal,
                  );
                } catch {
                  throw new GitHubPrReviewPublicationError(
                    "PUBLICATION_RESPONSE_AMBIGUOUS",
                    "The GitHub write outcome could not be reconciled safely.",
                  );
                }
                if (reconciled !== null) {
                  return Object.freeze({
                    status: "existing" as const,
                    review: reconciled.review,
                    errorCode: null,
                    warnings: Object.freeze([]),
                  });
                }
                if (failure.code === "PUBLICATION_RESPONSE_AMBIGUOUS") {
                  throw new GitHubPrReviewPublicationError(
                    "PUBLICATION_RESPONSE_AMBIGUOUS",
                    "The GitHub write outcome is ambiguous and was not retried.",
                    false,
                  );
                }
                throw failure;
              }

              let verified: ExistingReview | null;
              try {
                verified = await this.findExisting(
                  expectedMarker,
                  input.signal,
                );
              } catch {
                throw new GitHubPrReviewPublicationError(
                  "PUBLICATION_RESPONSE_AMBIGUOUS",
                  "The GitHub write succeeded but its marker could not be verified.",
                );
              }
              if (verified === null) {
                throw new GitHubPrReviewPublicationError(
                  "PUBLICATION_RESPONSE_AMBIGUOUS",
                  "The GitHub write succeeded but its review marker is not visible yet.",
                );
              }
              if (
                verified.review.id !== created.id ||
                verified.review.commitId !== this.#target.headSha
              ) {
                fail(
                  "PUBLICATION_IDEMPOTENCY_CONFLICT",
                  "The created review conflicts with its reconciliation result.",
                );
              }
              return Object.freeze({
                status: "published" as const,
                review: verified.review,
                errorCode: null,
                warnings: Object.freeze([]),
              });
            },
            {
              ...this.#retry,
              shouldRetry: (error) =>
                error instanceof GitHubPrReviewPublicationError &&
                error.retryable,
            },
          );
        } catch (error) {
          if (error instanceof GitHubPrReviewPublicationError) throw error;
          throw new GitHubPrReviewPublicationError(
            "PUBLICATION_API_ERROR",
            "GitHub publication failed.",
          );
        }

        if (core.status === "published" && core.review !== null) {
          try {
            const postWrite = await this.readPullRequest(input.signal);
            const postWriteStale = staleCode(this.#target, postWrite);
            if (postWriteStale !== null) {
              const warnings = [...core.warnings, postWriteStale];
              core = Object.freeze({
                ...core,
                errorCode: postWriteStale,
                warnings: Object.freeze(warnings),
              });
            }
          } catch {
            core = Object.freeze({
              ...core,
              warnings: Object.freeze([
                ...core.warnings,
                "PUBLICATION_POST_WRITE_UNVERIFIED",
              ]),
            });
          }
        }

        return this.receipt({
          status: core.status,
          report,
          input,
          publicationKey,
          marker,
          review: core.review,
          errorCode: core.errorCode,
          warnings: core.warnings,
          createAttempts,
          startedAt,
        });
      } finally {
        await this.releaseCrossProcessLock(lease);
      }
    });
  }

  private withLocalPublicationLock<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#localLocks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#localLocks.set(key, tail);
    return run.finally(() => {
      if (this.#localLocks.get(key) === tail) this.#localLocks.delete(key);
    });
  }

  private async acquireCrossProcessLock(
    publicationKey: string,
    signal: AbortSignal | undefined,
  ): Promise<GitHubPrReviewLockLease> {
    throwIfAborted(signal);
    let lease: GitHubPrReviewLockLease;
    try {
      lease = await this.#lock.acquire({
        publicationKey,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (error instanceof GitHubPrReviewPublicationError) throw error;
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_LOCK_UNAVAILABLE",
        "The cross-process publication lock could not be acquired.",
      );
    }
    if (lease === null || typeof lease.release !== "function") {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_LOCK_UNAVAILABLE",
        "The cross-process publication lock returned an invalid lease.",
      );
    }
    return lease;
  }

  private async releaseCrossProcessLock(
    lease: GitHubPrReviewLockLease,
  ): Promise<void> {
    try {
      await lease.release();
    } catch {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_LOCK_RELEASE_FAILED",
        "The cross-process publication lock could not be released.",
      );
    }
  }

  private async readPullRequest(
    signal: AbortSignal | undefined,
  ): Promise<GitHubPrReviewPullRequestState> {
    throwIfAborted(signal);
    let state: GitHubPrReviewPullRequestState;
    try {
      state = await retryWithBackoff(
        async () => {
          try {
            return await this.#client.getPullRequest({
              repositoryFullName: this.#target.repository.fullName,
              pullRequestNumber: this.#target.pullRequestNumber,
              ...(signal === undefined ? {} : { signal }),
            });
          } catch (error) {
            throw classifyClientError(error, "read");
          }
        },
        {
          ...this.#retry,
          shouldRetry: (error) => classifyClientError(error, "read").retryable,
        },
      );
    } catch (error) {
      throw classifyClientError(error, "read");
    }
    if (!validPullRequestState(state)) {
      fail(
        "PUBLICATION_RESPONSE_INVALID",
        "GitHub returned an invalid pull request state.",
      );
    }
    return Object.freeze({
      ...state,
      repository: Object.freeze({ ...state.repository }),
      baseRepository: Object.freeze({ ...state.baseRepository }),
      headRepository: Object.freeze({ ...state.headRepository }),
    });
  }

  private async findExisting(
    expectedMarker: PublicationMarker,
    signal: AbortSignal | undefined,
  ): Promise<ExistingReview | null> {
    throwIfAborted(signal);
    let reviews: readonly GitHubPrReviewRecord[];
    try {
      reviews = await retryWithBackoff(
        async () => {
          try {
            return await this.#client.listReviews({
              repositoryFullName: this.#target.repository.fullName,
              pullRequestNumber: this.#target.pullRequestNumber,
              ...(signal === undefined ? {} : { signal }),
            });
          } catch (error) {
            throw classifyClientError(error, "lookup");
          }
        },
        {
          ...this.#retry,
          shouldRetry: (error) =>
            classifyClientError(error, "lookup").retryable,
        },
      );
    } catch (error) {
      throw classifyClientError(error, "lookup");
    }
    if (!Array.isArray(reviews)) {
      fail(
        "PUBLICATION_RESPONSE_INVALID",
        "GitHub returned an invalid review list.",
      );
    }
    const matches: ExistingReview[] = [];
    for (const review of reviews) {
      if (!validReviewRecord(review)) continue;
      if (review.state !== "COMMENT") continue;
      if (review.author.login !== this.#target.expectedReviewAuthorLogin)
        continue;
      const marker = parseMarker(review.body);
      if (
        marker === null ||
        !markerMatchesExpected(
          marker,
          expectedMarker,
          false,
          this.#target.trigger.stableAcrossRuns === true,
        )
      )
        continue;
      matches.push(
        Object.freeze({ review: Object.freeze({ ...review }), marker }),
      );
    }
    if (matches.length > 1) {
      fail(
        "PUBLICATION_IDEMPOTENCY_CONFLICT",
        "Multiple reviews carry the same publication key.",
      );
    }
    const match = matches[0];
    if (match === undefined) return null;
    if (match.review.commitId !== this.#target.headSha) {
      fail(
        "PUBLICATION_IDEMPOTENCY_CONFLICT",
        "The existing review belongs to a different head.",
      );
    }
    return Object.freeze({ review: match.review, marker: match.marker });
  }

  private receipt(input: {
    readonly status: GitHubPrReviewPublicationStatus;
    readonly report: ParsedReport;
    readonly input: GitHubPrReviewPublishInput;
    readonly publicationKey: string;
    readonly marker: string;
    readonly review: GitHubPrReviewRecord | null;
    readonly errorCode: GitHubPrReviewPublicationErrorCode | null;
    readonly warnings: readonly string[];
    readonly createAttempts: number;
    readonly startedAt: string;
  }): GitHubPrReviewPublicationReceipt {
    const receipt = Object.freeze({
      version: 1 as const,
      provider: "github" as const,
      status: input.status,
      repositoryId: this.#target.repository.id,
      repositoryFullName: this.#target.repository.fullName,
      pullRequestNumber: this.#target.pullRequestNumber,
      publicationKey: input.publicationKey,
      marker: input.marker,
      reportDigest: input.report.digest,
      commitId: this.#target.headSha,
      baseSha: this.#target.baseSha,
      event: "COMMENT" as const,
      findingCount: input.report.value.findings.length,
      reviewId: input.review?.id ?? null,
      reviewUrl: input.review?.url ?? null,
      reviewCommitId: input.review?.commitId ?? null,
      workflowId: input.input.workflow.id,
      workflowVersion: input.input.workflow.version,
      workflowRunId: this.#target.workflowRunId,
      attemptIndex: input.input.attemptIndex,
      triggerKind: this.#target.trigger.kind,
      triggerIdentity: this.#target.trigger.identity,
      createAttempts: input.createAttempts,
      startedAt: input.startedAt,
      completedAt: this.nowIso(),
      errorCode: input.errorCode,
      warnings: Object.freeze(input.warnings.slice(0, MAX_WARNINGS)),
    });
    const parsed = githubPrReviewPublicationReceiptSchema.safeParse(receipt);
    if (!parsed.success) {
      fail(
        "PUBLICATION_RESPONSE_INVALID",
        "The publication receipt is invalid.",
      );
    }
    return parsed.data as GitHubPrReviewPublicationReceipt;
  }

  private nowIso(): string {
    const now = this.#clock.now();
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      fail(
        "PUBLICATION_RESPONSE_INVALID",
        "The publication clock returned an invalid timestamp.",
      );
    }
    return now.toISOString();
  }
}
