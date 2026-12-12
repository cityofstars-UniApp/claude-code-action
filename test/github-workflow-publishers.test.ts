import { afterEach, describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";

import {
  createOctokitPrReviewClient,
  GitHubActionsConcurrencyLock,
} from "../src/flows/github-workflow-publishers";
import {
  GitHubPrReviewClientError,
  GitHubPrReviewPublicationError,
} from "../src/flows/github-pr-review-publisher";

const originalActions = process.env.GITHUB_ACTIONS;
const originalRunId = process.env.GITHUB_RUN_ID;

afterEach(() => {
  if (originalActions === undefined) delete process.env.GITHUB_ACTIONS;
  else process.env.GITHUB_ACTIONS = originalActions;
  if (originalRunId === undefined) delete process.env.GITHUB_RUN_ID;
  else process.env.GITHUB_RUN_ID = originalRunId;
});

function octokitWithPulls(pulls: unknown): Octokit {
  return { pulls } as unknown as Octokit;
}

describe("production GitHub workflow adapters", () => {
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

  test("requires the Actions-level cross-process concurrency boundary", async () => {
    delete process.env.GITHUB_ACTIONS;
    delete process.env.GITHUB_RUN_ID;
    await expect(
      new GitHubActionsConcurrencyLock().acquire(),
    ).rejects.toBeInstanceOf(GitHubPrReviewPublicationError);

    process.env.GITHUB_ACTIONS = "true";
    process.env.GITHUB_RUN_ID = "123";
    const lease = await new GitHubActionsConcurrencyLock().acquire();
    await lease.release();
  });
});
