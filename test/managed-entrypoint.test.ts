import { afterEach, describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertFlowCallerInputs,
  hasManagedTrigger,
  hasRepositoryCredentials,
  routeManagedInvocation,
  run,
  selectedFlowId,
  selectedManagedBackend,
} from "../src/entrypoints/run";
import type { GitHubContext } from "../src/github/context";
import {
  mockIssueCommentContext,
  mockIssueOpenedContext,
  mockPullRequestCommentContext,
  mockPullRequestOpenedContext,
  mockPullRequestReviewCommentContext,
  mockPullRequestReviewContext,
} from "./mockContext";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "managed-entrypoint-"));
  roots.push(root);
  return root;
}

function withComment(context: GitHubContext, body: string, action = "created") {
  const clone = structuredClone(context) as GitHubContext & {
    payload: { action: string; comment: { body: string } };
  };
  clone.eventAction = action;
  clone.payload.action = action;
  clone.payload.comment.body = body;
  return clone;
}

describe("managed v2 entrypoint", () => {
  test("uses the managed backend defaults and validates explicit selections", () => {
    expect(selectedManagedBackend({})).toBe("codex");
    expect(selectedManagedBackend({ INPUT_AGENT_BACKEND: "claude" })).toBe(
      "claude",
    );
    expect(() =>
      selectedManagedBackend({ INPUT_AGENT_BACKEND: "other" }),
    ).toThrow("not routable");
  });

  test("keeps repository credential detection for refused-fork decisions", () => {
    expect(
      hasRepositoryCredentials(mockIssueOpenedContext, {
        CLAUDE_MAIN_API_KEY: "placeholder",
      }),
    ).toBe(false);
    expect(
      hasRepositoryCredentials(mockIssueOpenedContext, {
        DEFAULT_WORKFLOW_TOKEN: "placeholder",
      }),
    ).toBe(false);
  });

  test("selects only the two public flow IDs", () => {
    expect(selectedFlowId({})).toBeUndefined();
    expect(selectedFlowId({ INPUT_FLOW_ID: "comment" })).toBe("comment");
    expect(selectedFlowId({ INPUT_FLOW_ID: "pr-review" })).toBe("pr-review");
    expect(() => selectedFlowId({ INPUT_FLOW_ID: "pr-review-multi" })).toThrow(
      "flow_id must be comment or pr-review",
    );
  });

  test("rejects caller prompt and removed routing inputs", () => {
    const baseContext = withComment(
      mockIssueCommentContext,
      "@agent explain the setup",
    );
    const context = {
      ...baseContext,
      inputs: { ...baseContext.inputs, triggerPhrase: "@agent" },
    };
    expect(() =>
      assertFlowCallerInputs({ INPUT_PROMPT: "caller prompt" }, context),
    ).toThrow("prompt overrides are not supported");
    expect(() =>
      assertFlowCallerInputs({ INPUT_MANAGED_PR: "review" }, context),
    ).toThrow("managed_pr has been removed");
    expect(() =>
      assertFlowCallerInputs({ INPUT_MANAGED_PR_CONTEXT: "diff" }, context),
    ).toThrow("managed_pr_context has been removed");
    expect(() => assertFlowCallerInputs({}, context)).not.toThrow();
    expect(() =>
      assertFlowCallerInputs(
        {},
        {
          ...context,
          inputs: { ...context.inputs, triggerPhrase: "@review" },
        },
      ),
    ).toThrow("leading @agent trigger");
  });

  test("routes the complete comment and review trigger matrix", () => {
    const issue = routeManagedInvocation(
      withComment(mockIssueCommentContext, "@agent explain the setup"),
    );
    expect(issue?.flowId).toBe("comment");
    expect(issue?.trigger.kind).toBe("issue-comment");

    const ordinaryPr = routeManagedInvocation(
      withComment(mockPullRequestCommentContext, "@agent explain this"),
    );
    expect(ordinaryPr?.flowId).toBe("comment");
    expect(ordinaryPr?.trigger.kind).toBe("pull-request-comment");

    const reviewCommand = routeManagedInvocation(
      withComment(
        mockPullRequestCommentContext,
        "  @agent review-pr focus on authentication",
      ),
    );
    expect(reviewCommand?.flowId).toBe("pr-review");
    expect(reviewCommand?.trigger.command).toBe("review-pr");

    const opened = routeManagedInvocation(mockPullRequestOpenedContext);
    expect(opened?.flowId).toBe("pr-review");
    expect(opened?.trigger.kind).toBe("pull-request-opened");
  });

  test("blocks body, review, inline, edited, and non-leading mentions", () => {
    expect(hasManagedTrigger(mockIssueOpenedContext)).toBe(false);
    expect(hasManagedTrigger(mockPullRequestReviewContext)).toBe(false);
    expect(hasManagedTrigger(mockPullRequestReviewCommentContext)).toBe(false);
    expect(
      hasManagedTrigger(
        withComment(mockIssueCommentContext, "please ask @agent"),
      ),
    ).toBe(false);
    expect(
      hasManagedTrigger(
        withComment(mockIssueCommentContext, "@agent edited", "edited"),
      ),
    ).toBe(false);
  });

  test("rejects unknown requested flow IDs before the live runner", async () => {
    let workflowCalls = 0;
    await expect(
      run({
        inputs: {
          RUNNER_TEMP: tempRoot(),
          INPUT_AGENT_BACKEND: "codex",
          INPUT_FLOW_ID: "pr-review-multi",
        },
        context: {
          eventName: "issue_comment",
          payload: {
            ...structuredClone(mockIssueCommentContext.payload),
            issue: {
              number: 55,
              title: "Issue",
              body: "",
              user: { login: "contributor-user" },
            },
            comment: {
              ...structuredClone(
                (
                  mockIssueCommentContext.payload as {
                    comment: { id: number; body: string };
                  }
                ).comment,
              ),
              body: "@agent explain the setup",
            },
          },
          repo: { owner: "test-owner", repo: "test-repo" },
          actor: "contributor-user",
        },
        registerCancellation: () => () => undefined,
        runWorkflow: (async () => {
          workflowCalls += 1;
          return null;
        }) as typeof import("../src/flows/workflow-production-runtime").runWorkflowEntrypoint,
      }),
    ).rejects.toThrow("flow_id must be comment or pr-review");
    expect(workflowCalls).toBe(0);
  });

  test("passes a routed invocation to the v2 workflow runner", async () => {
    let workflowCalls = 0;
    const octokit = {
      rest: {} as Octokit,
    } as import("../src/github/api/client").Octokits;
    await run({
      inputs: {
        RUNNER_TEMP: tempRoot(),
        INPUT_AGENT_BACKEND: "codex",
      },
      context: {
        eventName: "issue_comment",
        payload: {
          ...structuredClone(mockIssueCommentContext.payload),
          issue: {
            number: 55,
            title: "Issue",
            body: "",
            user: { login: "contributor-user" },
          },
          comment: {
            ...structuredClone(
              (
                mockIssueCommentContext.payload as {
                  comment: { id: number; body: string };
                }
              ).comment,
            ),
            body: "@agent explain the setup",
          },
        },
        repo: { owner: "test-owner", repo: "test-repo" },
        actor: "contributor-user",
      },
      registerCancellation: () => () => undefined,
      setupToken: () => "fixture-token",
      createOctokit: () => octokit,
      checkWritePermissions: async () => true,
      checkBotActor: async () => true,
      checkHumanActor: async () => undefined,
      isCommentOnRefusedForkPr: async () => false,
      runWorkflow: (async () => {
        workflowCalls += 1;
        return null;
      }) as typeof import("../src/flows/workflow-production-runtime").runWorkflowEntrypoint,
    });
    expect(workflowCalls).toBe(1);
  });
});
