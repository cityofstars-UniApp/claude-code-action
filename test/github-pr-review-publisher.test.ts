import { describe, expect, spyOn, test } from "bun:test";
import type { Octokit } from "@octokit/rest";

import type { WorkflowPublishExecutionRequest } from "../src/flows/workflow-runtime";
import { createOctokitPrReviewClient } from "../src/flows/github-workflow-publishers";
import {
  GITHUB_PR_REVIEW_PUBLISH_ID,
  GitHubPrReviewClientError,
  GitHubPrReviewPublicationError,
  GitHubPrReviewPublisher,
  PUBLICATION_RESULT_CONTRACT_ID,
  computeGitHubPrReviewPublicationKey,
  computeGitHubPrReviewReportDigest,
  createGitHubPrReviewMarker,
  githubPrReviewPublicationReceiptSchema,
  type GitHubPrReviewClient,
  type GitHubPrReviewCreateRequest,
  type GitHubPrReviewCrossProcessLock,
  type GitHubPrReviewLockLease,
  type GitHubPrReviewPullRequestState,
  type GitHubPrReviewRecord,
  type GitHubPrReviewRepositoryRef,
  type GitHubPrReviewTarget,
} from "../src/flows/github-pr-review-publisher";
import { PR_REVIEW_REPORT_CONTRACT_ID } from "../src/mcp/result-contracts";
import type { LineRangeIndex } from "../src/shared/line-ranges";

const REPOSITORY: GitHubPrReviewRepositoryRef = Object.freeze({
  id: 101,
  fullName: "test-owner/test-repo",
});
const HOST_AUTHOR = "agent-review[bot]" as const;
const BASE_SHA = "b".repeat(40);
const HEAD_SHA = "a".repeat(40);
const MOVED_HEAD_SHA = "c".repeat(40);
const REVIEW_URL =
  "https://github.com/test-owner/test-repo/pull/7#pullrequestreview-1";

type CreateBehavior = (
  input: GitHubPrReviewCreateRequest,
  client: FakeGitHubClient,
) => Promise<GitHubPrReviewRecord> | GitHubPrReviewRecord;
type ListBehavior = (
  client: FakeGitHubClient,
  call: number,
) => Promise<readonly GitHubPrReviewRecord[]> | readonly GitHubPrReviewRecord[];

class FakePublicationLock implements GitHubPrReviewCrossProcessLock {
  acquireCalls = 0;
  releaseCalls = 0;
  #held = false;
  #waiters: Array<() => void> = [];

  async acquire(): Promise<GitHubPrReviewLockLease> {
    this.acquireCalls += 1;
    while (this.#held) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
    this.#held = true;
    return Object.freeze({
      release: async () => {
        this.releaseCalls += 1;
        this.#held = false;
        const waiter = this.#waiters.shift();
        waiter?.();
      },
    });
  }
}

class FakeGitHubClient implements GitHubPrReviewClient {
  state: GitHubPrReviewPullRequestState;
  readonly reviews: GitHubPrReviewRecord[] = [];
  readonly createRequests: GitHubPrReviewCreateRequest[] = [];
  getCalls = 0;
  listCalls = 0;
  createCalls = 0;
  stateSequence: GitHubPrReviewPullRequestState[] = [];
  createBehavior: CreateBehavior | undefined;
  listBehavior: ListBehavior | undefined;

  constructor(state = pullRequestState()) {
    this.state = state;
  }

  async getPullRequest(): Promise<GitHubPrReviewPullRequestState> {
    this.getCalls += 1;
    const next = this.stateSequence.shift();
    if (next !== undefined) this.state = next;
    return structuredClone(this.state);
  }

  async listReviews(): Promise<readonly GitHubPrReviewRecord[]> {
    this.listCalls += 1;
    if (this.listBehavior !== undefined) {
      return await this.listBehavior(this, this.listCalls);
    }
    return this.reviews.map((review) => ({ ...review }));
  }

  async createReview(
    input: GitHubPrReviewCreateRequest,
  ): Promise<GitHubPrReviewRecord> {
    this.createCalls += 1;
    this.createRequests.push(input);
    if (this.createBehavior !== undefined)
      return await this.createBehavior(input, this);
    return this.recordReview(input);
  }

  recordReview(input: GitHubPrReviewCreateRequest): GitHubPrReviewRecord {
    const review = Object.freeze({
      id: this.reviews.length + 1,
      url: `https://github.com/test-owner/test-repo/pull/7#pullrequestreview-${this.reviews.length + 1}`,
      commitId: input.commitId,
      state: "COMMENT" as const,
      author: Object.freeze({ login: HOST_AUTHOR, id: 55, type: "Bot" }),
      body: input.body,
    });
    this.reviews.push(review);
    return review;
  }
}

function pullRequestState(
  overrides: Partial<GitHubPrReviewPullRequestState> = {},
): GitHubPrReviewPullRequestState {
  return Object.freeze({
    repository: REPOSITORY,
    baseRepository: REPOSITORY,
    headRepository: REPOSITORY,
    pullRequestNumber: 7,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    state: "open",
    merged: false,
    ...overrides,
  });
}

function target(
  overrides: Partial<GitHubPrReviewTarget> = {},
): GitHubPrReviewTarget {
  return Object.freeze({
    repository: REPOSITORY,
    baseRepository: REPOSITORY,
    headRepository: REPOSITORY,
    pullRequestNumber: 7,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    trigger: Object.freeze({ kind: "opened", identity: "opened-event" }),
    workflowRunId: "workflow-run-1",
    expectedReviewAuthorLogin: HOST_AUTHOR,
    ...overrides,
  });
}

function lineRanges(): LineRangeIndex {
  return new Map([
    ["src/app.ts", Object.freeze([{ start: 1, end: 8 }])],
    ["src/other.ts", Object.freeze([{ start: 10, end: 12 }])],
  ]);
}

function report(
  findings: readonly Record<string, unknown>[] = [],
  summaryBody = "Review completed.",
) {
  return Object.freeze({
    summary: Object.freeze({ kind: "summary" as const, body: summaryBody }),
    findings: Object.freeze(findings),
  });
}

function reportInput(value = report()) {
  return Object.freeze({
    contractId: PR_REVIEW_REPORT_CONTRACT_ID,
    digest: computeGitHubPrReviewReportDigest(value),
    value,
  });
}

function publisher(
  client: GitHubPrReviewClient,
  overrides: {
    readonly target?: GitHubPrReviewTarget;
    readonly now?: () => Date;
    readonly maxAttempts?: number;
    readonly lock?: GitHubPrReviewCrossProcessLock;
    readonly markerFactory?: ConstructorParameters<
      typeof GitHubPrReviewPublisher
    >[3]["markerFactory"];
  } = {},
) {
  let tick = 0;
  const clock = {
    now: () =>
      overrides.now?.() ?? new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
  };
  return new GitHubPrReviewPublisher(
    client,
    overrides.target ?? target(),
    lineRanges(),
    {
      lock: overrides.lock ?? new FakePublicationLock(),
      ...(overrides.markerFactory === undefined
        ? {}
        : { markerFactory: overrides.markerFactory }),
      clock,
      retry: {
        maxAttempts: overrides.maxAttempts ?? 2,
        initialDelayMs: 0,
        maxDelayMs: 0,
        backoffFactor: 1,
      },
    },
  );
}

function ambiguousCommentReviewOctokit(): {
  readonly octokit: Octokit;
  readonly createCalls: () => number;
  readonly reviewCount: () => number;
} {
  const reviews: Array<Record<string, unknown>> = [];
  let createCalls = 0;
  const octokit = {
    pulls: {
      get: async () => ({
        data: {
          number: 7,
          state: "open",
          merged: false,
          base: {
            repo: { id: REPOSITORY.id, full_name: REPOSITORY.fullName },
            sha: BASE_SHA,
          },
          head: {
            repo: { id: REPOSITORY.id, full_name: REPOSITORY.fullName },
            sha: HEAD_SHA,
          },
        },
      }),
      listReviews: async () => ({
        data: reviews.map((review) => ({ ...review })),
      }),
      createReview: async (input: Record<string, any>) => {
        createCalls += 1;
        reviews.push({
          id: 1,
          html_url: REVIEW_URL,
          commit_id: HEAD_SHA,
          state: "COMMENTED",
          user: { login: HOST_AUTHOR, id: 55, type: "Bot" },
          body: input.body,
        });
        throw Object.assign(new Error("connection reset after write"), {
          code: "ECONNRESET",
        });
      },
    },
    paginate: async (
      method: (input: unknown) => Promise<{ data: unknown }>,
      input: unknown,
    ) => (await method(input)).data,
  } as unknown as Octokit;
  return {
    octokit,
    createCalls: () => createCalls,
    reviewCount: () => reviews.length,
  };
}

function reviewRecord(
  body: string,
  overrides: Partial<GitHubPrReviewRecord> = {},
): GitHubPrReviewRecord {
  return Object.freeze({
    id: 1,
    url: REVIEW_URL,
    commitId: HEAD_SHA,
    state: "COMMENT",
    author: Object.freeze({ login: HOST_AUTHOR, id: 55, type: "Bot" }),
    body,
    ...overrides,
  });
}

function publicationIdentity(
  value = report(),
  attemptIndex = 1,
  identity = {
    workflow: { id: "pr-review", version: 1 },
    trigger: { kind: "opened" as const, identity: "opened-event" },
    workflowRunId: "workflow-run-1",
  },
) {
  const key = computeGitHubPrReviewPublicationKey({
    workflow: identity.workflow,
    repository: REPOSITORY,
    pullRequestNumber: 7,
    trigger: identity.trigger,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
  });
  return Object.freeze({
    key,
    marker: createGitHubPrReviewMarker({
      publicationKey: key,
      reportDigest: computeGitHubPrReviewReportDigest(value),
      workflowId: identity.workflow.id,
      trigger: identity.trigger,
      workflowRunId: identity.workflowRunId,
      attemptIndex,
      headSha: HEAD_SHA,
    }),
  });
}

function publishInput(value = report(), attemptIndex = 1) {
  return {
    report: reportInput(value),
    workflow: { id: "pr-review", version: 1 },
    attemptIndex,
  };
}

describe("GitHub PR review publisher", () => {
  test("publishes one summary-only COMMENT review with a hidden host marker", async () => {
    const client = new FakeGitHubClient();
    const result = await publisher(client).publish(publishInput());

    expect(result.status).toBe("published");
    expect(result.reviewId).toBe(1);
    expect(result.reviewUrl).toBe(REVIEW_URL);
    expect(result.reviewCommitId).toBe(HEAD_SHA);
    expect(result.findingCount).toBe(0);
    expect(result.createAttempts).toBe(1);
    expect(
      githubPrReviewPublicationReceiptSchema.safeParse(result).success,
    ).toBe(true);
    expect(client.createCalls).toBe(1);
    expect(client.createRequests).toHaveLength(1);
    const request = client.createRequests[0]!;
    expect(request).toMatchObject({
      repositoryId: 101,
      repositoryFullName: "test-owner/test-repo",
      pullRequestNumber: 7,
      commitId: HEAD_SHA,
      event: "COMMENT",
      comments: [],
    });
    expect(request.body).toContain("Review completed.");
    expect(request.body).toMatch(
      /<!-- agent-publication operation=github-pr-review key=sha256:[a-f0-9]{64} report=sha256:[a-f0-9]{64} workflow=pr-review trigger=opened:opened-event run=workflow-run-1 attempt=1 head=[a-f0-9]{40} -->$/,
    );
    expect(request).not.toHaveProperty("author");
    expect(request).not.toHaveProperty("user");
    expect(request.event).not.toBe("APPROVE");
    expect(request.event).not.toBe("REQUEST_CHANGES");
  });

  test("publishes mixed RIGHT-side inline findings in deterministic report order", async () => {
    const client = new FakeGitHubClient();
    const value = report([
      { kind: "finding", path: "src/app.ts", line: 3, body: "First finding." },
      {
        kind: "finding",
        path: "src/other.ts",
        line: 11,
        body: "Second finding.",
      },
    ]);
    const result = await publisher(client).publish(publishInput(value));

    expect(result.status).toBe("published");
    expect(result.findingCount).toBe(2);
    expect(client.createRequests[0]?.comments).toEqual([
      { path: "src/app.ts", line: 3, side: "RIGHT", body: "First finding." },
      {
        path: "src/other.ts",
        line: 11,
        side: "RIGHT",
        body: "Second finding.",
      },
    ]);
  });

  test("keeps the publication key stable while binding run, report, and attempt in the marker", () => {
    const key = computeGitHubPrReviewPublicationKey({
      workflow: { id: "pr-review", version: 1 },
      repository: REPOSITORY,
      pullRequestNumber: 7,
      trigger: { kind: "comment", identity: "comment-99" },
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    });
    const first = createGitHubPrReviewMarker({
      publicationKey: key,
      reportDigest: `sha256:${"1".repeat(64)}`,
      workflowId: "pr-review",
      trigger: { kind: "comment", identity: "comment-99" },
      workflowRunId: "run-1",
      attemptIndex: 1,
      headSha: HEAD_SHA,
    });
    const second = createGitHubPrReviewMarker({
      publicationKey: key,
      reportDigest: `sha256:${"2".repeat(64)}`,
      workflowId: "pr-review",
      trigger: { kind: "comment", identity: "comment-99" },
      workflowRunId: "run-2",
      attemptIndex: 3,
      headSha: HEAD_SHA,
    });

    expect(first).not.toBe(second);
    expect(first).toContain(`key=${key}`);
    expect(second).toContain(`key=${key}`);
    expect(first).toContain("run=run-1 attempt=1");
    expect(second).toContain("run=run-2 attempt=3");
  });

  test("binds every required workflow, repository, trigger, and commit component into the key", () => {
    const base = {
      workflow: { id: "pr-review", version: 1 },
      repository: REPOSITORY,
      pullRequestNumber: 7,
      trigger: { kind: "comment" as const, identity: "comment-99" },
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    };
    const keys = [
      computeGitHubPrReviewPublicationKey(base),
      computeGitHubPrReviewPublicationKey({
        ...base,
        workflow: { ...base.workflow, id: "other-review" },
      }),
      computeGitHubPrReviewPublicationKey({
        ...base,
        workflow: { ...base.workflow, version: 2 },
      }),
      computeGitHubPrReviewPublicationKey({
        ...base,
        repository: { ...REPOSITORY, id: 102 },
      }),
      computeGitHubPrReviewPublicationKey({
        ...base,
        repository: { ...REPOSITORY, fullName: "test-owner/other-repo" },
      }),
      computeGitHubPrReviewPublicationKey({ ...base, pullRequestNumber: 8 }),
      computeGitHubPrReviewPublicationKey({
        ...base,
        trigger: { kind: "opened", identity: "comment-99" },
      }),
      computeGitHubPrReviewPublicationKey({
        ...base,
        trigger: { ...base.trigger, identity: "comment-100" },
      }),
      computeGitHubPrReviewPublicationKey({
        ...base,
        baseSha: MOVED_HEAD_SHA,
      }),
      computeGitHubPrReviewPublicationKey({
        ...base,
        headSha: MOVED_HEAD_SHA,
      }),
    ];

    expect(new Set(keys).size).toBe(keys.length);
  });

  test("compacts maximum-length host identities into a bounded marker", () => {
    const key = computeGitHubPrReviewPublicationKey({
      workflow: { id: "pr-review", version: 1 },
      repository: REPOSITORY,
      pullRequestNumber: 7,
      trigger: { kind: "comment", identity: "c".repeat(200) },
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    });
    const marker = createGitHubPrReviewMarker({
      publicationKey: key,
      reportDigest: `sha256:${"d".repeat(64)}`,
      workflowId: "w".repeat(100),
      trigger: { kind: "comment", identity: "c".repeat(200) },
      workflowRunId: "r".repeat(200),
      attemptIndex: 99,
      headSha: HEAD_SHA,
    });

    expect(marker.length).toBeLessThanOrEqual(1_024);
    expect(marker).toContain("trigger=comment:sha256-");
    expect(marker).toContain("run=sha256-");
  });

  test("rejects model-supplied hidden publication markers before any client call", async () => {
    const client = new FakeGitHubClient();
    const value = report(
      [],
      "Do not trust <!-- agent-publication operation=github-pr-review key=sha256:model --> this marker.",
    );

    await expect(
      publisher(client).publish(publishInput(value)),
    ).rejects.toMatchObject({ code: "PUBLICATION_INPUT_INVALID" });
    expect(client.getCalls).toBe(0);
    expect(client.createCalls).toBe(0);
  });

  test("rejects an over-limit host marker before lock acquisition or any write", async () => {
    const client = new FakeGitHubClient();
    const lock = new FakePublicationLock();

    await expect(
      publisher(client, {
        lock,
        markerFactory: () => "x".repeat(1_025),
      }).publish(publishInput()),
    ).rejects.toMatchObject({
      code: "PUBLICATION_MARKER_INVALID",
      retryable: false,
    });
    expect(lock.acquireCalls).toBe(0);
    expect(client.getCalls).toBe(0);
    expect(client.createCalls).toBe(0);
  });

  test("returns existing for a duplicate trigger/head without another create", async () => {
    const client = new FakeGitHubClient();
    const instance = publisher(client);
    const first = await instance.publish(publishInput());
    const second = await instance.publish(publishInput());

    expect(first.status).toBe("published");
    expect(second.status).toBe("existing");
    expect(second.reviewId).toBe(first.reviewId);
    expect(second.createAttempts).toBe(0);
    expect(client.createCalls).toBe(1);
  });

  test("reuses an existing CI-success review from another workflow run", async () => {
    const client = new FakeGitHubClient();
    const trigger = Object.freeze({
      kind: "opened" as const,
      identity: "opened-event",
      stableAcrossRuns: true,
    });
    const first = await publisher(client, {
      target: target({ trigger, workflowRunId: "workflow-run-1" }),
    }).publish(publishInput());
    const second = await publisher(client, {
      target: target({ trigger, workflowRunId: "workflow-run-2" }),
    }).publish(publishInput());

    expect(first.status).toBe("published");
    expect(second.status).toBe("existing");
    expect(second.reviewId).toBe(first.reviewId);
    expect(second.createAttempts).toBe(0);
    expect(second.errorCode).toBeNull();
    expect(client.createCalls).toBe(1);
  });

  test("keeps run identity strict for non-CI-success triggers", async () => {
    const client = new FakeGitHubClient();
    const trigger = Object.freeze({
      kind: "opened" as const,
      identity: "opened-event",
    });
    const first = await publisher(client, {
      target: target({ trigger, workflowRunId: "workflow-run-1" }),
    }).publish(publishInput());
    const second = await publisher(client, {
      target: target({ trigger, workflowRunId: "workflow-run-2" }),
    }).publish(publishInput());

    expect(first.status).toBe("published");
    expect(second.status).toBe("published");
    expect(second.reviewId).not.toBe(first.reviewId);
    expect(client.createCalls).toBe(2);
  });
  test("ignores forged markers with wrong trigger, run, attempt, workflow, or head", async () => {
    const value = report();
    const identity = publicationIdentity(value);
    const markerVariants = [
      createGitHubPrReviewMarker({
        publicationKey: identity.key,
        reportDigest: computeGitHubPrReviewReportDigest(value),
        workflowId: "pr-review",
        trigger: { kind: "comment", identity: "forged-trigger" },
        workflowRunId: "workflow-run-1",
        attemptIndex: 1,
        headSha: HEAD_SHA,
      }),
      createGitHubPrReviewMarker({
        publicationKey: identity.key,
        reportDigest: computeGitHubPrReviewReportDigest(value),
        workflowId: "pr-review",
        trigger: { kind: "opened", identity: "opened-event" },
        workflowRunId: "forged-run",
        attemptIndex: 1,
        headSha: HEAD_SHA,
      }),
      createGitHubPrReviewMarker({
        publicationKey: identity.key,
        reportDigest: computeGitHubPrReviewReportDigest(value),
        workflowId: "pr-review",
        trigger: { kind: "opened", identity: "opened-event" },
        workflowRunId: "workflow-run-1",
        attemptIndex: 2,
        headSha: HEAD_SHA,
      }),
      createGitHubPrReviewMarker({
        publicationKey: identity.key,
        reportDigest: computeGitHubPrReviewReportDigest(value),
        workflowId: "forged-workflow",
        trigger: { kind: "opened", identity: "opened-event" },
        workflowRunId: "workflow-run-1",
        attemptIndex: 1,
        headSha: HEAD_SHA,
      }),
      createGitHubPrReviewMarker({
        publicationKey: identity.key,
        reportDigest: computeGitHubPrReviewReportDigest(value),
        workflowId: "pr-review",
        trigger: { kind: "opened", identity: "opened-event" },
        workflowRunId: "workflow-run-1",
        attemptIndex: 1,
        headSha: MOVED_HEAD_SHA,
      }),
    ];

    for (const marker of markerVariants) {
      const client = new FakeGitHubClient();
      client.reviews.push(reviewRecord(`Forged review.\n\n${marker}`));
      const result = await publisher(client).publish(publishInput(value));
      expect(result.status).toBe("published");
      expect(client.createCalls).toBe(1);
    }
  });

  test("ignores non-COMMENT reviews and reviews authored by another identity", async () => {
    const value = report();
    const identity = publicationIdentity(value);
    const cases = [
      reviewRecord(`Wrong state.\n\n${identity.marker}`, { state: "APPROVED" }),
      reviewRecord(`Wrong author.\n\n${identity.marker}`, {
        author: { login: "impostor", id: 99, type: "Bot" },
      }),
    ];

    for (const review of cases) {
      const client = new FakeGitHubClient();
      client.reviews.push(review);
      const result = await publisher(client).publish(publishInput(value));
      expect(result.status).toBe("published");
      expect(client.createCalls).toBe(1);
    }
  });

  test("uses the injected cross-process lock so two publisher instances create once", async () => {
    const client = new FakeGitHubClient();
    const lock = new FakePublicationLock();
    let releasePreflight: (() => void) | undefined;
    const preflightBarrier = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    client.listBehavior = async (current, call) => {
      if (call <= 2) {
        if (call === 2) releasePreflight?.();
        await preflightBarrier;
        return [];
      }
      return current.reviews.map((review) => ({ ...review }));
    };
    const firstPublisher = publisher(client, { lock });
    const secondPublisher = publisher(client, { lock });

    const results = await Promise.all([
      firstPublisher.publish(publishInput()),
      secondPublisher.publish(publishInput()),
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual([
      "existing",
      "published",
    ]);
    expect(client.createCalls).toBe(1);
    expect(lock.acquireCalls).toBe(2);
    expect(lock.releaseCalls).toBe(2);
  });

  test("fails closed without a write when the cross-process lock is unavailable", async () => {
    const client = new FakeGitHubClient();
    const lock = {
      async acquire(): Promise<GitHubPrReviewLockLease> {
        throw new Error("lock timeout Authorization ghp_secret raw response");
      },
    };

    await expect(
      publisher(client, { lock }).publish(publishInput()),
    ).rejects.toMatchObject({
      code: "PUBLICATION_LOCK_UNAVAILABLE",
      retryable: false,
    });
    expect(client.createCalls).toBe(0);
  });

  test("preserves the stable host-concurrency failure code before any write", async () => {
    const client = new FakeGitHubClient();
    const lock = {
      async acquire(): Promise<GitHubPrReviewLockLease> {
        throw new GitHubPrReviewPublicationError(
          "PUBLICATION_CONCURRENCY_KEY_MISMATCH",
          "The host concurrency marker does not match.",
        );
      },
    };

    await expect(
      publisher(client, { lock }).publish(publishInput()),
    ).rejects.toMatchObject({
      code: "PUBLICATION_CONCURRENCY_KEY_MISMATCH",
      retryable: false,
    });
    expect(client.createCalls).toBe(0);
  });

  test("returns existing with a payload-changed warning when a rerun report differs", async () => {
    const client = new FakeGitHubClient();
    const instance = publisher(client);
    await instance.publish(publishInput(report([], "First summary.")));
    const second = await instance.publish(
      publishInput(report([], "Changed summary.")),
    );

    expect(second.status).toBe("existing");
    expect(second.errorCode).toBe("PUBLICATION_PAYLOAD_CHANGED");
    expect(second.warnings).toContain("PUBLICATION_PAYLOAD_CHANGED");
    expect(client.createCalls).toBe(1);
  });

  test("skips a changed head before the initial read and performs zero writes", async () => {
    const client = new FakeGitHubClient(
      pullRequestState({ headSha: MOVED_HEAD_SHA }),
    );
    const result = await publisher(client).publish(publishInput());

    expect(result.status).toBe("skipped-stale");
    expect(result.errorCode).toBe("PUBLICATION_HEAD_CHANGED");
    expect(result.reviewId).toBeNull();
    expect(result.createAttempts).toBe(0);
    expect(client.createCalls).toBe(0);
  });

  test("skips a head move between preflight and the immediate pre-write check", async () => {
    const client = new FakeGitHubClient();
    client.stateSequence = [
      pullRequestState(),
      pullRequestState({ headSha: MOVED_HEAD_SHA }),
    ];
    const result = await publisher(client).publish(publishInput());

    expect(result.status).toBe("skipped-stale");
    expect(result.errorCode).toBe("PUBLICATION_HEAD_CHANGED");
    expect(result.createAttempts).toBe(0);
    expect(client.createCalls).toBe(0);
  });

  test("records a post-write head move without retrying or duplicating the review", async () => {
    const client = new FakeGitHubClient();
    client.createBehavior = (input, current) => {
      const review = current.recordReview(input);
      current.state = pullRequestState({ headSha: MOVED_HEAD_SHA });
      return review;
    };
    const result = await publisher(client).publish(publishInput());

    expect(result.status).toBe("published");
    expect(result.errorCode).toBe("PUBLICATION_HEAD_CHANGED");
    expect(result.warnings).toContain("PUBLICATION_HEAD_CHANGED");
    expect(client.createCalls).toBe(1);
  });

  test("rejects a create response whose commit does not match the frozen head", async () => {
    const client = new FakeGitHubClient();
    client.createBehavior = (input) => ({
      id: 1,
      url: REVIEW_URL,
      commitId: MOVED_HEAD_SHA,
      state: "COMMENT",
      author: { login: HOST_AUTHOR, id: 55, type: "Bot" },
      body: input.body,
    });

    await expect(
      publisher(client).publish(publishInput()),
    ).rejects.toMatchObject({
      code: "PUBLICATION_HEAD_CHANGED",
      retryable: false,
    });
    expect(client.createCalls).toBe(1);
  });

  test("reconciles a lost create response to existing without a second write", async () => {
    const client = new FakeGitHubClient();
    client.createBehavior = (input, current) => {
      current.recordReview(input);
      throw new GitHubPrReviewClientError("connection reset after write", {
        code: "ECONNRESET",
        retryable: true,
        ambiguous: true,
      });
    };
    const result = await publisher(client).publish(publishInput());

    expect(result.status).toBe("existing");
    expect(result.createAttempts).toBe(1);
    expect(result.reviewCommitId).toBe(HEAD_SHA);
    expect(client.createCalls).toBe(1);
  });

  test("reconciles an ambiguous create through a REST COMMENTED review list", async () => {
    const fake = ambiguousCommentReviewOctokit();
    const client = createOctokitPrReviewClient(fake.octokit);

    const result = await publisher(client, { maxAttempts: 2 }).publish(
      publishInput(),
    );

    expect(result.status).toBe("existing");
    expect(result.createAttempts).toBe(1);
    expect(result.reviewCommitId).toBe(HEAD_SHA);
    expect(fake.createCalls()).toBe(1);
    expect(fake.reviewCount()).toBe(1);
  });

  test("retries a definite transient create failure through the repository helper", async () => {
    const client = new FakeGitHubClient();
    client.createBehavior = (input, current) => {
      if (current.createCalls === 1) {
        throw new GitHubPrReviewClientError("temporary server failure", {
          status: 500,
          retryable: true,
          ambiguous: false,
        });
      }
      return current.recordReview(input);
    };
    const result = await publisher(client, { maxAttempts: 2 }).publish(
      publishInput(),
    );

    expect(result.status).toBe("published");
    expect(result.createAttempts).toBe(2);
    expect(client.createCalls).toBe(2);
  });

  test("bounds persistent transient and ambiguous failures without duplicate records", async () => {
    for (const error of [
      new GitHubPrReviewClientError("rate limited", {
        status: 429,
        retryable: true,
        ambiguous: false,
      }),
      new GitHubPrReviewClientError("response lost", {
        retryable: true,
        ambiguous: true,
      }),
    ]) {
      const client = new FakeGitHubClient();
      client.createBehavior = () => {
        throw error;
      };
      await expect(
        publisher(client, { maxAttempts: 2 }).publish(publishInput()),
      ).rejects.toMatchObject({
        code:
          error.status === 429
            ? "PUBLICATION_RATE_LIMITED"
            : "PUBLICATION_RESPONSE_AMBIGUOUS",
        retryable: error.status === 429,
      });
      expect(client.createCalls).toBe(error.status === 429 ? 2 : 1);
      expect(client.reviews).toHaveLength(0);
    }
  });

  test("does not retry create when a successful write cannot be marker-verified", async () => {
    const client = new FakeGitHubClient();
    client.listBehavior = (_current, call) => {
      if (call <= 2) return [];
      throw new GitHubPrReviewClientError("marker lookup unavailable", {
        status: 500,
        retryable: true,
      });
    };
    client.createBehavior = (input, current) => current.recordReview(input);

    await expect(
      publisher(client, { maxAttempts: 2 }).publish(publishInput()),
    ).rejects.toMatchObject({
      code: "PUBLICATION_RESPONSE_AMBIGUOUS",
      retryable: false,
    });
    expect(client.createCalls).toBe(1);
    expect(client.reviews).toHaveLength(1);
  });

  test("rejects tampered report shape, path, line, side, and body before client access", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly value: unknown;
      readonly code: string;
    }> = [
      {
        name: "traversal path",
        value: report([
          {
            kind: "finding",
            path: "../secret.ts",
            line: 2,
            body: "A finding.",
          },
        ]),
        code: "PUBLICATION_LINE_INVALID",
      },
      {
        name: "non-diff line",
        value: report([
          { kind: "finding", path: "src/app.ts", line: 99, body: "A finding." },
        ]),
        code: "PUBLICATION_LINE_INVALID",
      },
      {
        name: "non-RIGHT side",
        value: report([
          {
            kind: "finding",
            path: "src/app.ts",
            line: 2,
            side: "LEFT",
            body: "A finding.",
          },
        ]),
        code: "PUBLICATION_LINE_INVALID",
      },
      {
        name: "credential body",
        value: report([], `Authorization: Bearer ghp_${"A".repeat(36)}`),
        code: "PUBLICATION_INPUT_INVALID",
      },
      {
        name: "empty body",
        value: report([
          { kind: "finding", path: "src/app.ts", line: 2, body: "" },
        ]),
        code: "PUBLICATION_LINE_INVALID",
      },
    ];

    for (const scenario of cases) {
      const client = new FakeGitHubClient();
      await expect(
        publisher(client).publish({
          report: {
            contractId: PR_REVIEW_REPORT_CONTRACT_ID,
            digest: computeGitHubPrReviewReportDigest(scenario.value),
            value: scenario.value,
          },
          workflow: { id: "pr-review", version: 1 },
          attemptIndex: 1,
        }),
      ).rejects.toMatchObject({ code: scenario.code });
      expect(client.getCalls).toBe(0);
      expect(client.listCalls).toBe(0);
      expect(client.createCalls).toBe(0);
    }
  });

  test("rejects a contract mismatch and a stale report digest before client access", async () => {
    const client = new FakeGitHubClient();
    await expect(
      publisher(client).publish({
        report: {
          contractId: "another-contract@1",
          digest: `sha256:${"a".repeat(64)}`,
          value: report(),
        },
        workflow: { id: "pr-review", version: 1 },
        attemptIndex: 1,
      }),
    ).rejects.toMatchObject({ code: "PUBLICATION_CONTRACT_MISMATCH" });

    await expect(
      publisher(client).publish({
        report: {
          contractId: PR_REVIEW_REPORT_CONTRACT_ID,
          digest: `sha256:${"a".repeat(64)}`,
          value: report(),
        },
        workflow: { id: "pr-review", version: 1 },
        attemptIndex: 1,
      }),
    ).rejects.toMatchObject({ code: "PUBLICATION_INPUT_INVALID" });
    expect(client.createCalls).toBe(0);
  });

  test("keeps receipts free of report bodies, credentials, headers, and raw API responses", async () => {
    const client = new FakeGitHubClient();
    const secret = `ghp_${"B".repeat(36)}`;
    const value = report(
      [
        {
          kind: "finding",
          path: "src/app.ts",
          line: 2,
          body: "Finding body is private.",
        },
      ],
      "Summary body is private.",
    );
    const result = await publisher(client, {
      now: (() => {
        const dates = [
          new Date("2026-01-01T00:00:00.000Z"),
          new Date("2026-01-01T00:00:03.000Z"),
        ];
        return () => dates.shift() ?? new Date("2026-01-01T00:00:04.000Z");
      })(),
    }).publish(publishInput(value));
    const serialized = JSON.stringify(result);

    expect(result.startedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(result.completedAt).toBe("2026-01-01T00:00:03.000Z");
    expect(serialized).not.toContain("Summary body is private");
    expect(serialized).not.toContain("Finding body is private");
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("authorization");
    expect(serialized).not.toContain("raw response");
    expect(serialized).not.toContain("response body");
  });

  test("does not expose sensitive client error text in errors or retry logs", async () => {
    const client = new FakeGitHubClient();
    client.createBehavior = () => {
      throw new GitHubPrReviewClientError(
        `Authorization: Bearer ghp_${"C".repeat(36)} raw response body`,
        { status: 403, retryable: false, ambiguous: false },
      );
    };
    const logs: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...values) => {
      logs.push(values.map(String).join(" "));
    });
    const errorSpy = spyOn(console, "error").mockImplementation((...values) => {
      logs.push(values.map(String).join(" "));
    });
    let caught: unknown;
    try {
      await publisher(client).publish(publishInput());
    } catch (error) {
      caught = error;
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
    expect(caught).toBeInstanceOf(GitHubPrReviewPublicationError);
    const error = caught as GitHubPrReviewPublicationError;
    expect(error.code).toBe("PUBLICATION_FORBIDDEN");
    expect(error.message).not.toContain("ghp_");
    expect(error.message).not.toContain("Authorization");
    expect(error.message).not.toContain("raw response");
    const combinedLogs = logs.join("\n");
    expect(combinedLogs).not.toContain("ghp_");
    expect(combinedLogs).not.toContain("Authorization");
    expect(combinedLogs).not.toContain("raw response body");
  });

  test("maps into the Slice 6 publish executor with a canonical publication output", async () => {
    const client = new FakeGitHubClient();
    const value = report();
    const request = {
      plan: { workflowId: "pr-review", workflowVersion: 1 },
      node: {
        id: "publish-review",
        type: "publish",
        outputs: {
          publication: {
            name: "publication",
            contractId: PUBLICATION_RESULT_CONTRACT_ID,
            canonical: true,
          },
        },
        publish: { handler: GITHUB_PR_REVIEW_PUBLISH_ID },
      },
      attemptIndex: 1,
      input: {
        status: "succeeded",
        contractId: PR_REVIEW_REPORT_CONTRACT_ID,
        value,
      },
      signal: new AbortController().signal,
    } as unknown as WorkflowPublishExecutionRequest;
    const outputs = await publisher(client).execute(request);

    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      name: "publication",
      contract: PUBLICATION_RESULT_CONTRACT_ID,
      canonical: true,
      value: { status: "published", event: "COMMENT", findingCount: 0 },
    });
  });
});
