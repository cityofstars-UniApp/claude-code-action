import { createHash } from "node:crypto";

import type { Octokit } from "@octokit/rest";

import {
  isIssueCommentEvent,
  type ParsedGitHubContext,
} from "../github/context";
import {
  revalidatePrAgentReview,
  type PrAgentReviewSourceSnapshot,
} from "../github/pr-agent-review";
import type { LineRangeIndex } from "../shared/line-ranges";
import {
  COMMENT_REPLY_CONTRACT_ID,
  commentReplyFits,
  type CommentReplyResult,
} from "../mcp/result-contracts";
import type { NodeOutputInput } from "./node-result-store";
import { issueReplyMarker } from "./issue-implementation-authorization";
import { canonicalWorkflowPlanJson } from "./workflow-plan";
import type {
  WorkflowPublishExecutionRequest,
  WorkflowPublishExecutor,
} from "./workflow-runtime";
import {
  GitHubPrReviewClientError,
  GitHubPrReviewPublicationError,
  GitHubPrReviewPublisher,
  GITHUB_PR_REVIEW_CONCURRENCY_MODE,
  PUBLICATION_RESULT_CONTRACT_ID,
  computeGitHubPrReviewConcurrencyKey,
  isGitHubPrReviewConcurrencyKey,
  type GitHubPrReviewClient,
  type GitHubPrReviewCrossProcessLock,
  type GitHubPrReviewPullRequestState,
  type GitHubPrReviewRecord,
  type GitHubPrReviewTrigger,
} from "./github-pr-review-publisher";

export const GITHUB_REPLY_PUBLISH_ID = "github-reply" as const;

export function issueReplySuffix(
  context: ParsedGitHubContext,
  repositoryId: number,
  runId: string,
): string {
  return isIssueCommentEvent(context) && !context.isPR
    ? `\n\n${issueReplyMarker({ repositoryId, issueNumber: context.entityNumber, commentId: context.payload.comment.id, runId })}`
    : "";
}

export interface GitHubWorkflowPublicationContext {
  readonly octokit: Octokit;
  readonly context: ParsedGitHubContext;
  readonly trigger: GitHubPrReviewTrigger;
  readonly workflowRunId: string;
  readonly expectedReviewAuthorLogin: string;
  readonly sourceSnapshot?: PrAgentReviewSourceSnapshot;
  readonly lineRanges?: LineRangeIndex;
  readonly headSha: string;
  readonly baseSha: string;
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly now?: () => Date;
  readonly prReviewLock?: GitHubPrReviewCrossProcessLock;
  readonly publicationConcurrencyKey?: string;
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function canonicalOutput(input: WorkflowPublishExecutionRequest) {
  const canonical = Object.entries(input.node.outputs).find(
    ([, output]) => output.canonical,
  );
  if (
    canonical === undefined ||
    canonical[1].contractId !== PUBLICATION_RESULT_CONTRACT_ID
  ) {
    throw new GitHubPrReviewPublicationError(
      "PUBLICATION_CONTRACT_MISMATCH",
      "The publish node does not declare one publication-result@1 output.",
    );
  }
  return canonical;
}

function commentReceipt(input: {
  readonly request: WorkflowPublishExecutionRequest;
  readonly context: ParsedGitHubContext;
  readonly trigger: GitHubPrReviewTrigger;
  readonly workflowRunId: string;
  readonly status: "published" | "skipped-stale";
  readonly value: CommentReplyResult;
  readonly headSha: string;
  readonly baseSha: string;
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly now: () => Date;
}) {
  const startedAt = input.now().toISOString();
  const completedAt = input.now().toISOString();
  const digest = sha256(canonicalWorkflowPlanJson(input.value));
  const key = sha256(
    `github-reply:${input.repositoryId}:${input.context.entityNumber}:${input.trigger.identity}:${input.headSha}`,
  );
  return Object.freeze({
    version: 1 as const,
    provider: "github" as const,
    status: input.status,
    repositoryId: input.repositoryId,
    repositoryFullName: input.repositoryFullName,
    pullRequestNumber: input.context.entityNumber,
    publicationKey: key,
    marker: `<!-- ${key} -->`,
    reportDigest: digest,
    commitId: input.headSha,
    baseSha: input.baseSha,
    event: "COMMENT" as const,
    findingCount: 0,
    reviewId: null,
    reviewUrl: null,
    reviewCommitId: null,
    workflowId: input.request.plan.workflowId,
    workflowVersion: input.request.plan.workflowVersion,
    workflowRunId: input.workflowRunId,
    attemptIndex: input.request.attemptIndex,
    triggerKind: input.trigger.kind,
    triggerIdentity: input.trigger.identity,
    createAttempts: input.status === "published" ? 1 : 0,
    startedAt,
    completedAt,
    errorCode: null,
    warnings: Object.freeze([]),
  });
}

export class GitHubReplyPublisher implements WorkflowPublishExecutor {
  readonly #input: GitHubWorkflowPublicationContext;

  constructor(input: GitHubWorkflowPublicationContext) {
    this.#input = input;
  }

  async execute(
    request: WorkflowPublishExecutionRequest,
  ): Promise<readonly NodeOutputInput[]> {
    if (request.node.publish.handler !== GITHUB_REPLY_PUBLISH_ID) {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_TARGET_INVALID",
        "The publish node does not use the GitHub reply publisher.",
      );
    }
    if (request.input.contractId !== COMMENT_REPLY_CONTRACT_ID) {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_CONTRACT_MISMATCH",
        "The comment reply contract does not match the publisher input.",
      );
    }
    const value = request.input.value as CommentReplyResult;
    const canonical = canonicalOutput(request);
    if (
      typeof value !== "object" ||
      value === null ||
      typeof value.reply?.body !== "string" ||
      value.reply.body.trim().length === 0
    ) {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_INPUT_INVALID",
        "The validated comment reply is unavailable.",
      );
    }

    let status: "published" | "skipped-stale" = "published";
    if (this.#input.sourceSnapshot !== undefined) {
      try {
        await revalidatePrAgentReview(
          this.#input.octokit,
          this.#input.sourceSnapshot,
          request.signal,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (/changed|no longer open|stale/i.test(message)) {
          status = "skipped-stale";
        } else {
          throw error;
        }
      }
    }

    if (status === "published") {
      const owner = this.#input.context.repository.owner;
      const repo = this.#input.context.repository.repo;
      const suffix = issueReplySuffix(
        this.#input.context,
        this.#input.repositoryId,
        this.#input.workflowRunId,
      );
      if (!commentReplyFits(value.reply.body, suffix)) {
        throw new GitHubPrReviewPublicationError(
          "PUBLICATION_INPUT_INVALID",
          "The reply and Host marker exceed the comment limit.",
        );
      }
      await this.#input.octokit.issues.createComment({
        owner,
        repo,
        issue_number: this.#input.context.entityNumber,
        body: value.reply.body + suffix,
        request: { signal: request.signal },
      });
    }

    const receipt = commentReceipt({
      request,
      context: this.#input.context,
      trigger: this.#input.trigger,
      workflowRunId: this.#input.workflowRunId,
      status,
      value,
      headSha: this.#input.headSha,
      baseSha: this.#input.baseSha,
      repositoryId: this.#input.repositoryId,
      repositoryFullName: this.#input.repositoryFullName,
      now: this.#input.now ?? (() => new Date()),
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
}

function clientFailure(
  error?: unknown,
  phase: "read" | "write" = "read",
): never {
  const candidate =
    typeof error === "object" && error !== null
      ? (error as {
          readonly status?: unknown;
          readonly code?: unknown;
          readonly name?: unknown;
        })
      : undefined;
  const status =
    typeof candidate?.status === "number" &&
    Number.isSafeInteger(candidate.status)
      ? candidate.status
      : null;
  const code = typeof candidate?.code === "string" ? candidate.code : null;
  const aborted =
    candidate?.name === "AbortError" ||
    code === "ABORT_ERR" ||
    code === "ERR_CANCELED";
  const retryable =
    aborted ||
    status === 429 ||
    (status !== null && status >= 500) ||
    (status === null &&
      (code === "ECONNRESET" ||
        code === "ETIMEDOUT" ||
        code === "EAI_AGAIN" ||
        code === "ENOTFOUND"));
  throw new GitHubPrReviewClientError("GitHub request failed.", {
    status,
    code,
    retryable,
    ambiguous:
      phase === "write" && (aborted || status === null || status >= 500),
  });
}

function numberValue(value: unknown): number {
  if (!Number.isSafeInteger(value) || typeof value !== "number" || value <= 0)
    return clientFailure();
  return value;
}

function stringValue(value: unknown, allowEmpty = false): string {
  if (
    typeof value !== "string" ||
    (!allowEmpty && value.length === 0) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return clientFailure();
  }
  return value;
}

function repositoryRef(value: unknown): {
  readonly id: number;
  readonly fullName: string;
} {
  if (typeof value !== "object" || value === null) return clientFailure();
  const record = value as Record<string, unknown>;
  return Object.freeze({
    id: numberValue(record.id),
    fullName: stringValue(record.full_name),
  });
}

function pullRequestState(value: unknown): GitHubPrReviewPullRequestState {
  if (typeof value !== "object" || value === null) return clientFailure();
  const record = value as Record<string, any>;
  const state = record.state;
  if (state !== "open" && state !== "closed") return clientFailure();
  return Object.freeze({
    repository: repositoryRef(record.base?.repo),
    baseRepository: repositoryRef(record.base?.repo),
    headRepository: repositoryRef(record.head?.repo),
    pullRequestNumber: numberValue(record.number),
    baseSha: stringValue(record.base?.sha),
    headSha: stringValue(record.head?.sha),
    state,
    merged: record.merged === true,
  });
}

function reviewState(value: unknown): GitHubPrReviewRecord["state"] {
  switch (value) {
    case "COMMENT":
    case "COMMENTED":
      return "COMMENT";
    case "APPROVED":
      return "APPROVED";
    case "CHANGES_REQUESTED":
      return "CHANGES_REQUESTED";
    case "PENDING":
      return "PENDING";
    case "DISMISSED":
      return "DISMISSED";
    default:
      return clientFailure();
  }
}

function reviewRecord(value: unknown): GitHubPrReviewRecord {
  if (typeof value !== "object" || value === null) return clientFailure();
  const record = value as Record<string, any>;
  const state = reviewState(record.state);
  return Object.freeze({
    id: numberValue(record.id),
    url: stringValue(record.html_url ?? record.url),
    commitId: stringValue(record.commit_id),
    state,
    author: Object.freeze({
      login: stringValue(record.user?.login),
      id: typeof record.user?.id === "number" ? record.user.id : null,
      type: stringValue(record.user?.type, true),
    }),
    body: typeof record.body === "string" ? record.body : "",
  });
}

export function createOctokitPrReviewClient(
  octokit: Octokit,
): GitHubPrReviewClient {
  const client: GitHubPrReviewClient = {
    async getPullRequest({ repositoryFullName, pullRequestNumber, signal }) {
      const [owner, repo, extra] = repositoryFullName.split("/");
      if (!owner || !repo || extra !== undefined) return clientFailure();
      try {
        const response = await octokit.pulls.get({
          owner,
          repo,
          pull_number: pullRequestNumber,
          request: { signal },
        });
        return pullRequestState(response.data);
      } catch (error) {
        return clientFailure(error, "read");
      }
    },
    async listReviews({ repositoryFullName, pullRequestNumber, signal }) {
      const [owner, repo, extra] = repositoryFullName.split("/");
      if (!owner || !repo || extra !== undefined) return clientFailure();
      try {
        const records = await octokit.paginate(octokit.pulls.listReviews, {
          owner,
          repo,
          pull_number: pullRequestNumber,
          per_page: 100,
          request: { signal },
        });
        return Object.freeze(records.map(reviewRecord));
      } catch (error) {
        return clientFailure(error, "read");
      }
    },
    async createReview(input) {
      const [owner, repo, extra] = input.repositoryFullName.split("/");
      if (!owner || !repo || extra !== undefined) return clientFailure();
      try {
        const response = await octokit.pulls.createReview({
          owner,
          repo,
          pull_number: input.pullRequestNumber,
          commit_id: input.commitId,
          event: input.event,
          body: input.body,
          comments: [...input.comments],
          request: input.signal ? { signal: input.signal } : undefined,
        });
        return reviewRecord(response.data);
      } catch (error) {
        return clientFailure(error, "write");
      }
    },
  };
  return Object.freeze(client);
}

export interface GitHubActionsConcurrencyLockOptions {
  readonly expectedKey: string;
  readonly hostKey?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export class GitHubActionsConcurrencyLock
  implements GitHubPrReviewCrossProcessLock
{
  readonly #expectedKey: string;
  readonly #hostKey: string | undefined;
  readonly #environment: Readonly<Record<string, string | undefined>>;

  constructor(options: GitHubActionsConcurrencyLockOptions) {
    if (!isGitHubPrReviewConcurrencyKey(options.expectedKey)) {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_CONCURRENCY_KEY_INVALID",
        "The expected publication concurrency key is invalid.",
      );
    }
    this.#expectedKey = options.expectedKey;
    this.#hostKey = options.hostKey?.trim();
    this.#environment = options.environment ?? process.env;
  }

  async acquire(input: {
    readonly publicationKey: string;
    readonly signal?: AbortSignal;
  }) {
    input.signal?.throwIfAborted();
    if (this.#hostKey === undefined || this.#hostKey.length === 0) {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_CONCURRENCY_UNAVAILABLE",
        "The workflow did not provide a publication concurrency key.",
      );
    }
    if (!isGitHubPrReviewConcurrencyKey(this.#hostKey)) {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_CONCURRENCY_KEY_INVALID",
        "The workflow publication concurrency key is invalid.",
      );
    }
    if (
      this.#environment.GITHUB_ACTIONS !== "true" ||
      !this.#environment.GITHUB_RUN_ID ||
      this.#environment.PUBLICATION_CONCURRENCY_MODE !==
        GITHUB_PR_REVIEW_CONCURRENCY_MODE
    ) {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_CONCURRENCY_UNAVAILABLE",
        "The supported GitHub Actions workflow concurrency host is unavailable.",
      );
    }
    if (this.#hostKey !== this.#expectedKey) {
      throw new GitHubPrReviewPublicationError(
        "PUBLICATION_CONCURRENCY_KEY_MISMATCH",
        "The workflow publication concurrency key does not match this review.",
      );
    }
    return Object.freeze({ release: async () => undefined });
  }
}

export function createGitHubPrReviewPublisher(
  input: GitHubWorkflowPublicationContext,
): WorkflowPublishExecutor {
  if (input.sourceSnapshot === undefined || input.lineRanges === undefined) {
    throw new GitHubPrReviewPublicationError(
      "PUBLICATION_TARGET_INVALID",
      "PR review publication requires a PR snapshot and diff index.",
    );
  }
  const repository = Object.freeze({
    id: input.repositoryId,
    fullName: input.repositoryFullName,
  });
  const liveLock =
    input.prReviewLock ??
    new GitHubActionsConcurrencyLock({
      expectedKey: computeGitHubPrReviewConcurrencyKey({
        repositoryFullName: input.repositoryFullName,
        pullRequestNumber: input.context.entityNumber,
        trigger: input.trigger,
        headSha: input.headSha,
      }),
      ...(input.publicationConcurrencyKey === undefined
        ? {}
        : { hostKey: input.publicationConcurrencyKey }),
    });
  return new GitHubPrReviewPublisher(
    createOctokitPrReviewClient(input.octokit),
    Object.freeze({
      repository,
      baseRepository: repository,
      headRepository: repository,
      pullRequestNumber: input.context.entityNumber,
      baseSha: input.baseSha,
      headSha: input.headSha,
      trigger: input.trigger,
      workflowRunId: input.workflowRunId,
      expectedReviewAuthorLogin: input.expectedReviewAuthorLogin,
    }),
    input.lineRanges,
    {
      lock: liveLock,
      ...(input.now === undefined ? {} : { clock: { now: input.now } }),
    },
  );
}
