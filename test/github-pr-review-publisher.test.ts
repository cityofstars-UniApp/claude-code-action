import { describe, expect, test } from "bun:test";

import type { WorkflowPublishExecutionRequest } from "../src/flows/workflow-runtime";
import {
  FLOW_RESULT_PUBLICATION_REGISTRATIONS,
  resolveResultPublicationPlan,
} from "../src/flows/result-publication";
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
  client: FakeGitHubClient,
  overrides: {
    readonly target?: GitHubPrReviewTarget;
    readonly now?: () => Date;
    readonly maxAttempts?: number;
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
      repositoryId: 101,
      pullRequestNumber: 7,
      trigger: { kind: "comment", identity: "comment-99" },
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
      if (call === 1) return [];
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

  test("does not expose sensitive client error text in publication errors", async () => {
    const client = new FakeGitHubClient();
    client.createBehavior = () => {
      throw new GitHubPrReviewClientError(
        `Authorization: Bearer ghp_${"C".repeat(36)} raw response body`,
        { status: 403, retryable: false, ambiguous: false },
      );
    };
    let caught: unknown;
    try {
      await publisher(client).publish(publishInput());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitHubPrReviewPublicationError);
    const error = caught as GitHubPrReviewPublicationError;
    expect(error.code).toBe("PUBLICATION_FORBIDDEN");
    expect(error.message).not.toContain("ghp_");
    expect(error.message).not.toContain("Authorization");
    expect(error.message).not.toContain("raw response");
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

  test("leaves the current result-publication catalog compatible", () => {
    const registration = FLOW_RESULT_PUBLICATION_REGISTRATIONS.find(
      (candidate) => candidate.flowIds.includes("pr-review"),
    )!;
    const resolved = resolveResultPublicationPlan({
      flowId: "pr-review",
      output: registration.output,
      publish: registration.publisher,
    });

    expect(resolved.publishId).toBe(GITHUB_PR_REVIEW_PUBLISH_ID);
    expect(resolved.outputId).toBe(PR_REVIEW_REPORT_CONTRACT_ID);
    expect(resolved.publisher.capabilities).toMatchObject({
      resultMcp: "required",
      snapshot: "required",
      freshness: "pull-request-required",
    });
  });
});
