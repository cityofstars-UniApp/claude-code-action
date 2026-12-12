import { describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";

import {
  createOctokitPrReviewClient,
  GitHubActionsConcurrencyLock,
} from "../src/flows/github-workflow-publishers";
import {
  GitHubPrReviewClientError,
  GITHUB_PR_REVIEW_CONCURRENCY_MODE,
  computeGitHubPrReviewConcurrencyKey,
} from "../src/flows/github-pr-review-publisher";

function octokitWithPulls(pulls: unknown): Octokit {
  return { pulls } as unknown as Octokit;
}

function rawReview(state: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 11,
    html_url: "https://github.com/owner/repo/pull/7#pullrequestreview-11",
    commit_id: "a".repeat(40),
    state,
    user: { login: "agent-review[bot]", id: 55, type: "Bot" },
    body: "Review body.",
    ...overrides,
  };
}

const concurrencyKey = computeGitHubPrReviewConcurrencyKey({
  repositoryFullName: "owner/repo",
  pullRequestNumber: 7,
  trigger: { kind: "comment", identity: "issue-comment:99" },
  headSha: "a".repeat(40),
});

expect(concurrencyKey).toBe("github-pr-review:owner/repo#7:issue_comment:99");

const hostEnvironment = Object.freeze({
  GITHUB_ACTIONS: "true",
  GITHUB_RUN_ID: "123",
  PUBLICATION_CONCURRENCY_MODE: GITHUB_PR_REVIEW_CONCURRENCY_MODE,
});

describe("production GitHub workflow adapters", () => {
  test("normalizes a REST COMMENTED createReview response to internal COMMENT", async () => {
    const client = createOctokitPrReviewClient(
      octokitWithPulls({
        createReview: async () => ({ data: rawReview("COMMENTED") }),
      }),
    );

    const review = await client.createReview({
      repositoryId: 1,
      repositoryFullName: "owner/repo",
      pullRequestNumber: 7,
      commitId: "a".repeat(40),
      event: "COMMENT",
      body: "Review body.",
      comments: [],
    });

    expect(review).toMatchObject({
      id: 11,
      commitId: "a".repeat(40),
      state: "COMMENT",
      body: "Review body.",
    });
  });

  test("normalizes COMMENTED list entries and preserves DISMISSED safely", async () => {
    const reviews = [
      rawReview("COMMENTED"),
      rawReview("DISMISSED", { id: 12 }),
      rawReview("APPROVED", { id: 13 }),
    ];
    const octokit = {
      pulls: {
        listReviews: async () => ({ data: reviews }),
      },
      paginate: async (
        method: (input: unknown) => Promise<{ data: unknown }>,
        input: unknown,
      ) => (await method(input)).data,
    } as unknown as Octokit;
    const client = createOctokitPrReviewClient(octokit);

    const records = await client.listReviews({
      repositoryFullName: "owner/repo",
      pullRequestNumber: 7,
    });

    expect(records.map(({ state }) => state)).toEqual([
      "COMMENT",
      "DISMISSED",
      "APPROVED",
    ]);
  });

  test("classifies a write server failure as sanitized, retryable, and ambiguous", async () => {
    const client = createOctokitPrReviewClient(
      octokitWithPulls({
        createReview: async () => {
          throw Object.assign(
            new Error("Authorization: Bearer secret-token response body"),
            { status: 503, code: "SERVER_ERROR" },
          );
        },
      }),
    );

    try {
      await client.createReview({
        repositoryId: 1,
        repositoryFullName: "owner/repo",
        pullRequestNumber: 7,
        commitId: "a".repeat(40),
        event: "COMMENT",
        body: "summary",
        comments: [],
      });
      throw new Error("Expected client failure");
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubPrReviewClientError);
      const failure = error as GitHubPrReviewClientError;
      expect(failure.message).toBe("GitHub request failed.");
      expect(failure.message).not.toContain("secret-token");
      expect(failure.status).toBe(503);
      expect(failure.retryable).toBe(true);
      expect(failure.ambiguous).toBe(true);
    }
  });

  test("classifies read rate limits without treating them as ambiguous writes", async () => {
    const client = createOctokitPrReviewClient(
      octokitWithPulls({
        get: async () => {
          throw Object.assign(new Error("rate limited"), { status: 429 });
        },
      }),
    );

    try {
      await client.getPullRequest({
        repositoryFullName: "owner/repo",
        pullRequestNumber: 7,
      });
      throw new Error("Expected client failure");
    } catch (error) {
      const failure = error as GitHubPrReviewClientError;
      expect(failure.retryable).toBe(true);
      expect(failure.ambiguous).toBe(false);
    }
  });

  test("accepts only the supported host concurrency mode and matching key", async () => {
    const lock = new GitHubActionsConcurrencyLock({
      expectedKey: concurrencyKey,
      hostKey: concurrencyKey,
      environment: hostEnvironment,
    });
    const lease = await lock.acquire({
      publicationKey: "sha256:" + "a".repeat(64),
    });
    await lease.release();
  });

  test("fails closed when the workflow omits the concurrency key marker", async () => {
    const lock = new GitHubActionsConcurrencyLock({
      expectedKey: concurrencyKey,
      environment: hostEnvironment,
    });
    await expect(
      lock.acquire({ publicationKey: "sha256:" + "a".repeat(64) }),
    ).rejects.toMatchObject({ code: "PUBLICATION_CONCURRENCY_UNAVAILABLE" });
  });

  test("rejects a mismatched workflow concurrency key", async () => {
    const lock = new GitHubActionsConcurrencyLock({
      expectedKey: concurrencyKey,
      hostKey: concurrencyKey.replace("#7:", "#8:"),
      environment: hostEnvironment,
    });
    await expect(
      lock.acquire({ publicationKey: "sha256:" + "a".repeat(64) }),
    ).rejects.toMatchObject({ code: "PUBLICATION_CONCURRENCY_KEY_MISMATCH" });
  });

  test("rejects a missing concurrency host mode", async () => {
    const lock = new GitHubActionsConcurrencyLock({
      expectedKey: concurrencyKey,
      hostKey: concurrencyKey,
      environment: { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "123" },
    });
    await expect(
      lock.acquire({ publicationKey: "sha256:" + "a".repeat(64) }),
    ).rejects.toMatchObject({ code: "PUBLICATION_CONCURRENCY_UNAVAILABLE" });
  });
});
