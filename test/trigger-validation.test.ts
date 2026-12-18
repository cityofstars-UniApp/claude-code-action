import { describe, expect, it } from "bun:test";
import { checkContainsTrigger } from "../src/github/validation/trigger";
import {
  mockIssueCommentContext,
  mockPullRequestReviewContext,
} from "./mockContext";
import type {
  IssueCommentEvent,
  PullRequestReviewEvent,
} from "@octokit/webhooks-types";

function issueComment(body: string) {
  return {
    ...mockIssueCommentContext,
    inputs: { ...mockIssueCommentContext.inputs, triggerPhrase: "@agent" },
    payload: {
      ...mockIssueCommentContext.payload,
      comment: {
        ...(mockIssueCommentContext.payload as IssueCommentEvent).comment,
        body,
      },
    } as IssueCommentEvent,
  };
}

function review(body: string) {
  return {
    ...mockPullRequestReviewContext,
    inputs: { ...mockPullRequestReviewContext.inputs, triggerPhrase: "@agent" },
    payload: {
      ...mockPullRequestReviewContext.payload,
      review: {
        ...(mockPullRequestReviewContext.payload as PullRequestReviewEvent)
          .review,
        body,
      },
    } as PullRequestReviewEvent,
  };
}

describe("managed trigger validation", () => {
  it("uses @agent in the repository workflow and Action input", async () => {
    const workflow = Bun.YAML.parse(
      await Bun.file(
        new URL("../.github/workflows/comment.yml", import.meta.url),
      ).text(),
    ) as {
      jobs: {
        "issue-comment": {
          steps: { id?: string; with?: { trigger_phrase?: string } }[];
        };
      };
    };
    expect(
      workflow.jobs["issue-comment"].steps.find((step) => step.id === "codex")
        ?.with?.trigger_phrase,
    ).toBe("@agent");
  });

  it("accepts @agent on Issue and PR comments", () => {
    expect(checkContainsTrigger(issueComment("@agent fix this"))).toBe(true);
    expect(checkContainsTrigger(review("@agent review this"))).toBe(true);
  });

  it("does not accept the old trigger", () => {
    expect(checkContainsTrigger(issueComment("@claude fix this"))).toBe(false);
    expect(checkContainsTrigger(review("@claude review this"))).toBe(false);
  });

  it("keeps explicit managed prompt tasks eligible", () => {
    expect(
      checkContainsTrigger({
        ...mockIssueCommentContext,
        inputs: {
          ...mockIssueCommentContext.inputs,
          prompt: "Run the task",
          triggerPhrase: "@agent",
        },
      }),
    ).toBe(true);
  });
});
