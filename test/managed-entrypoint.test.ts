import { afterEach, describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    expect(() =>
      selectedManagedBackend({ INPUT_AGENT_BACKEND: "claude" }),
    ).toThrow(/agent_backend/);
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

  test("selects only the registered public flow IDs", () => {
    expect(selectedFlowId({})).toBeUndefined();
    expect(selectedFlowId({ INPUT_FLOW_ID: "comment" })).toBe("comment");
    expect(selectedFlowId({ INPUT_FLOW_ID: "pr-review" })).toBe("pr-review");
    expect(selectedFlowId({ INPUT_FLOW_ID: "implement" })).toBe("implement");
    expect(selectedFlowId({ INPUT_FLOW_ID: "implement-pr" })).toBe(
      "implement-pr",
    );
    expect(() => selectedFlowId({ INPUT_FLOW_ID: "pr-review-multi" })).toThrow(
      "flow_id must be comment, pr-review, implement, or implement-pr",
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
    ).rejects.toThrow(
      "flow_id must be comment, pr-review, implement, or implement-pr",
    );
    expect(workflowCalls).toBe(0);
  });

  test("skips a workflow_run without an opening marker before executing the graph", async () => {
    let workflowCalls = 0;
    let resolverCalls = 0;
    const octokit = {
      rest: {} as Octokit,
    } as import("../src/github/api/client").Octokits;
    const testedHead = "a".repeat(40);
    const currentHead = "c".repeat(40);
    const summaryFile = join(tempRoot(), "summary.md");
    writeFileSync(summaryFile, "");
    const previousSummary = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = summaryFile;
    try {
      await run({
        inputs: {
          RUNNER_TEMP: tempRoot(),
          INPUT_AGENT_BACKEND: "codex",
          INPUT_FLOW_ID: "pr-review",
          INPUT_CI_WORKFLOW_NAME: "PR checks",
          INPUT_CI_WORKFLOW_PATH: ".github/workflows/pr-checks.yml",
        },
        context: {
          eventName: "workflow_run",
          payload: {
            action: "completed",
            workflow_run: {
              id: 9001,
              run_attempt: 1,
              name: "PR checks",
              path: ".github/workflows/pr-checks.yml",
              event: "pull_request",
              status: "completed",
              conclusion: "success",
              head_sha: testedHead,
              head_repository: { full_name: "test-owner/test-repo" },
              repository: { full_name: "test-owner/test-repo" },
              pull_requests: [{ number: 456 }],
            },
            repository: { full_name: "test-owner/test-repo" },
          },
          repo: { owner: "test-owner", repo: "test-repo" },
          actor: "test-actor",
        },
        registerCancellation: () => () => undefined,
        setupToken: () => "fixture-token",
        createOctokit: () => octokit,
        resolveWorkflowRunReview: async (input) => {
          resolverCalls += 1;
          expect(input.context.eventName).toBe("workflow_run");
          expect(input.workflow).toEqual({
            name: "PR checks",
            path: ".github/workflows/pr-checks.yml",
          });
          return {
            status: "skipped" as const,
            reason: "missing-opened-marker",
            workflowRunId: "9001",
            workflowRunAttempt: 1,
            conclusion: "success",
            testedHeadSha: testedHead,
            currentHeadSha: currentHead,
            pullRequestNumber: 456,
          };
        },
        checkWritePermissions: async () => true,
        runWorkflow: (async () => {
          workflowCalls += 1;
          return null;
        }) as typeof import("../src/flows/workflow-production-runtime").runWorkflowEntrypoint,
      });

      expect(resolverCalls).toBe(1);
      expect(workflowCalls).toBe(0);
      const summary = readFileSync(summaryFile, "utf8");
      expect(summary).toContain("missing-opened-marker");
      expect(summary).toContain(testedHead);
      expect(summary).toContain(currentHead);
    } finally {
      if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = previousSummary;
    }
  });

  test("passes a workflow_run CI-success invocation to the v2 workflow runner", async () => {
    let workflowCalls = 0;
    let permissionContext: GitHubContext | undefined;
    const octokit = {
      rest: {} as Octokit,
    } as import("../src/github/api/client").Octokits;
    const resolved = structuredClone(mockPullRequestOpenedContext);
    const openedPayload = resolved.payload as {
      readonly pull_request: { readonly id: number; readonly number: number };
      readonly repository: unknown;
    };
    resolved.sourceEventName = "workflow_run";
    resolved.eventAction = "completed";
    resolved.payload = {
      action: "completed",
      pull_request: {
        ...openedPayload.pull_request,
        id: 98765,
        head: {
          sha: "a".repeat(40),
          repo: { id: 1, full_name: "test-owner/test-repo" },
        },
        base: {
          sha: "b".repeat(40),
          repo: { id: 1, full_name: "test-owner/test-repo" },
        },
      },
      repository: openedPayload.repository,
      ci: {
        pullRequestAction: "opened",
        workflowRunId: 9001,
        workflowRunAttempt: 1,
        workflowName: "CI All",
        workflowPath: ".github/workflows/ci-all.yml",
        conclusion: "success",
        testedHeadSha: "a".repeat(40),
      },
    } as unknown as typeof resolved.payload;
    await run({
      inputs: {
        RUNNER_TEMP: tempRoot(),
        INPUT_AGENT_BACKEND: "codex",
        INPUT_FLOW_ID: "pr-review",
      },
      context: {
        eventName: "workflow_run",
        payload: {
          action: "completed",
          workflow_run: {
            id: 9001,
            run_attempt: 1,
            name: "CI All",
            path: ".github/workflows/ci-all.yml",
            event: "pull_request",
            conclusion: "success",
            head_sha: "a".repeat(40),
            head_repository: { full_name: "test-owner/test-repo" },
            repository: { full_name: "test-owner/test-repo" },
            pull_requests: [{ number: 456 }],
            actor: { login: "workflow-triggerer" },
          },
          repository: { full_name: "test-owner/test-repo" },
        },
        repo: { owner: "test-owner", repo: "test-repo" },
        actor: "test-actor",
      },
      registerCancellation: () => () => undefined,
      setupToken: () => "fixture-token",
      createOctokit: () => octokit,
      resolveWorkflowRunReview: async () => ({
        status: "ready" as const,
        context: resolved,
      }),
      checkWritePermissions: async (_octokit, context) => {
        permissionContext = context;
        return true;
      },
      checkBotActor: async () => true,
      checkHumanActor: async () => undefined,
      isCommentOnRefusedForkPr: async () => false,
      runWorkflow: (async () => {
        workflowCalls += 1;
        return null;
      }) as typeof import("../src/flows/workflow-production-runtime").runWorkflowEntrypoint,
    });
    expect(workflowCalls).toBe(1);
    expect(permissionContext?.eventName).toBe("workflow_run");
    expect(permissionContext?.payload).toMatchObject({
      workflow_run: { actor: { login: "workflow-triggerer" } },
    });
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
