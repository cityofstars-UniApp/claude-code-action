import { describe, expect, test } from "bun:test";
import type {
  IssueCommentEvent,
  PullRequestEvent,
} from "@octokit/webhooks-types";

import type { ParsedGitHubContext } from "../src/github/context";
import {
  PULL_REQUEST_OPENED_PROMPT,
  deriveWorkflowTrigger,
} from "../src/flows/trigger-context";
import {
  WorkflowTriggerRoutingError,
  resolveRunBackend,
  routeReusableWorkflow,
} from "../src/flows/trigger-router";
import {
  mockIssueCommentContext,
  mockIssueOpenedContext,
  mockPullRequestCommentContext,
  mockPullRequestOpenedContext,
  mockPullRequestReviewCommentContext,
  mockPullRequestReviewContext,
} from "./mockContext";

function commentContext(
  context: ParsedGitHubContext,
  body: string,
  action = "created",
): ParsedGitHubContext {
  const clone = structuredClone(context) as ParsedGitHubContext & {
    payload: IssueCommentEvent;
  };
  clone.eventAction = action;
  clone.payload.action = action as IssueCommentEvent["action"];
  clone.payload.comment.body = body;
  return clone;
}

function pullRequestAction(
  context: ParsedGitHubContext,
  action: string,
  body = "@agent review-pr please inspect this",
): ParsedGitHubContext {
  const clone = structuredClone(context) as ParsedGitHubContext & {
    payload: PullRequestEvent;
  };
  clone.eventAction = action;
  clone.payload.action = action as PullRequestEvent["action"];
  clone.payload.pull_request.body = body;
  return clone;
}

function ciSuccessContext(): ParsedGitHubContext {
  const clone = structuredClone(mockPullRequestOpenedContext);
  const payload = clone.payload as PullRequestEvent;
  return {
    ...clone,
    sourceEventName: "workflow_run",
    eventAction: "completed",
    payload: {
      action: "completed",
      pull_request: payload.pull_request,
      repository: payload.repository,
      ci: {
        pullRequestAction: "opened",
        workflowRunId: 9001,
        workflowRunAttempt: 1,
        workflowName: "CI All",
        workflowPath: ".github/workflows/ci-all.yml",
        conclusion: "success",
        testedHeadSha: "a".repeat(40),
      },
    } as unknown as ParsedGitHubContext["payload"],
  };
}

describe("v2 workflow trigger routing", () => {
  test("accepts only comments whose first non-whitespace token is @agent", () => {
    for (const body of [
      "@agent explain this",
      "   \n\t@agent explain this",
      "@agent",
    ]) {
      expect(
        routeReusableWorkflow(commentContext(mockIssueCommentContext, body)),
      ).toMatchObject({
        flowId: "comment",
        trigger: {
          kind: "issue-comment",
          command: "comment",
          target: { kind: "issue", number: 55 },
        },
      });
    }
    for (const body of [
      "please ask @agent to explain",
      "@agentic explain",
      "`@agent explain`",
      "@Agent explain",
      "@claude explain",
    ]) {
      expect(
        routeReusableWorkflow(commentContext(mockIssueCommentContext, body)),
      ).toBeNull();
    }
  });

  test("routes ordinary PR comments to comment and review-pr to pr-review", () => {
    const ordinary = routeReusableWorkflow(
      commentContext(
        mockPullRequestCommentContext,
        "@agent explain the regression risk",
      ),
    );
    expect(ordinary).toMatchObject({
      flowId: "comment",
      trigger: {
        kind: "pull-request-comment",
        command: "comment",
        target: { kind: "pull-request", number: 789 },
      },
    });
    expect(ordinary?.trigger.prompt).toBe("explain the regression risk");

    const review = routeReusableWorkflow(
      commentContext(
        mockPullRequestCommentContext,
        "  @agent review-pr focus on authentication and cleanup",
      ),
    );
    expect(review).toMatchObject({
      flowId: "pr-review",
      trigger: {
        kind: "pull-request-comment",
        command: "review-pr",
        target: { kind: "pull-request", number: 789 },
      },
    });
    expect(review?.trigger.prompt).toBe("focus on authentication and cleanup");

    const slash = routeReusableWorkflow(
      commentContext(mockPullRequestCommentContext, "@agent /review-pr"),
    );
    expect(slash?.flowId).toBe("comment");
    expect(slash?.trigger.prompt).toBe("/review-pr");
  });

  test("treats Issue implementation verbs as ordinary PR comments", () => {
    for (const verb of ["implement", "implement-pr"]) {
      const body = `@agent ${verb} plan=101`;
      const routed = routeReusableWorkflow(
        commentContext(mockPullRequestCommentContext, body),
      );
      expect(routed?.flowId).toBe("comment");
      expect(routed?.trigger.prompt).toBe(`${verb} plan=101`);
    }
  });

  test("keeps review-pr commands on Issues in the comment flow", () => {
    const routed = routeReusableWorkflow(
      commentContext(mockIssueCommentContext, "@agent review-pr maybe"),
    );
    expect(routed?.flowId).toBe("comment");
    expect(routed?.trigger.kind).toBe("issue-comment");
    expect(routed?.trigger.prompt).toBe("review-pr maybe");
  });

  test("routes pull_request.opened and ignores every body/inline event", () => {
    const opened = routeReusableWorkflow(mockPullRequestOpenedContext);
    expect(opened).toMatchObject({
      flowId: "pr-review",
      trigger: {
        kind: "pull-request-opened",
        command: "review-pr",
        target: { kind: "pull-request", number: 456 },
        prompt: PULL_REQUEST_OPENED_PROMPT,
      },
    });

    expect(deriveWorkflowTrigger(mockIssueOpenedContext)).toBeNull();
    expect(deriveWorkflowTrigger(mockPullRequestReviewContext)).toBeNull();
    expect(
      deriveWorkflowTrigger(mockPullRequestReviewCommentContext),
    ).toBeNull();
    expect(
      deriveWorkflowTrigger(
        pullRequestAction(mockPullRequestOpenedContext, "synchronize"),
      ),
    ).toBeNull();
    expect(
      deriveWorkflowTrigger({
        ...mockPullRequestOpenedContext,
        sourceEventName: "pull_request_target",
      }),
    ).toBeNull();
    expect(
      deriveWorkflowTrigger(
        commentContext(
          mockPullRequestCommentContext,
          "@agent review-pr edited",
          "edited",
        ),
      ),
    ).toBeNull();
  });

  test("routes a CI-success workflow_run as automatic review", () => {
    const routed = routeReusableWorkflow(ciSuccessContext());
    expect(routed).toMatchObject({
      flowId: "pr-review",
      trigger: {
        kind: "pull-request-ci-success",
        command: "review-pr",
        identity: "pull-request-opened:98765",
        target: { kind: "pull-request", number: 456 },
        ci: {
          workflowRunId: 9001,
          conclusion: "success",
          testedHeadSha: "a".repeat(40),
        },
      },
    });
  });

  test("accepts requestedFlowId only when it matches the derived flow", () => {
    const reviewContext = commentContext(
      mockPullRequestCommentContext,
      "@agent review-pr focus on auth",
    );
    const derivedReview = routeReusableWorkflow(reviewContext);
    const requestedReview = routeReusableWorkflow(reviewContext, {
      requestedFlowId: "pr-review",
    });
    expect(requestedReview).toEqual(derivedReview);
    expect(requestedReview?.flowId).toBe("pr-review");
    expect(requestedReview?.trigger).toEqual(derivedReview?.trigger);

    const commentContextValue = commentContext(
      mockIssueCommentContext,
      "@agent explain the setup",
    );
    const derivedComment = routeReusableWorkflow(commentContextValue);
    const requestedComment = routeReusableWorkflow(commentContextValue, {
      requestedFlowId: "comment",
    });
    expect(requestedComment).toEqual(derivedComment);
    expect(requestedComment?.flowId).toBe("comment");
    expect(requestedComment?.trigger).toEqual(derivedComment?.trigger);
  });
  test("rejects caller YAML, prompt overrides, and unknown flow IDs", () => {
    expect(() =>
      routeReusableWorkflow(mockPullRequestCommentContext, {
        workflowYaml: "schemaVersion: 2",
      } as never),
    ).toThrow(WorkflowTriggerRoutingError);
    expect(() =>
      routeReusableWorkflow(mockPullRequestCommentContext, {
        prompt: "caller supplied",
      } as never),
    ).toThrow(WorkflowTriggerRoutingError);

    try {
      routeReusableWorkflow(mockPullRequestCommentContext, {
        requestedFlowId: "pr-review-multi",
      });
      throw new Error("Expected unknown flow rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkflowTriggerRoutingError);
      expect((error as WorkflowTriggerRoutingError).code).toBe(
        "WF_UNKNOWN_WORKFLOW",
      );
    }

    expect(() =>
      routeReusableWorkflow(
        commentContext(mockPullRequestCommentContext, "@agent review-pr"),
        {
          requestedFlowId: "comment",
        },
      ),
    ).toThrow("incompatible with this event");
  });

  test("resolves backend precedence with one run-level selection", () => {
    expect(
      resolveRunBackend({
        explicitBackend: "codebuddy",
        repositoryDefaultBackend: "codebuddy",
      }),
    ).toBe("codebuddy");
    expect(
      resolveRunBackend({
        explicitBackend: "repository-default",
        repositoryDefaultBackend: "codebuddy",
      }),
    ).toBe("codebuddy");
    expect(
      resolveRunBackend({
        explicitBackend: "",
        repositoryDefaultBackend: "codebuddy",
      }),
    ).toBe("codebuddy");
    expect(
      resolveRunBackend({
        explicitBackend: "",
        repositoryDefaultBackend: "",
      }),
    ).toBe("codex");
    expect(() =>
      resolveRunBackend({
        explicitBackend: "other",
        repositoryDefaultBackend: "codex",
      }),
    ).toThrow(WorkflowTriggerRoutingError);
    expect(() =>
      resolveRunBackend({
        explicitBackend: "repository-default",
        repositoryDefaultBackend: "other",
      }),
    ).toThrow(WorkflowTriggerRoutingError);
  });
});

test("rejects removed reusable backend selections", () => {
  expect(() => resolveRunBackend({ explicitBackend: "claude" })).toThrow(
    /Explicit backend/,
  );
  expect(() =>
    resolveRunBackend({ repositoryDefaultBackend: "claude" }),
  ).toThrow(/Repository backend/);
});
