import { describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import type {
  PullRequestEvent,
  WorkflowRunEvent,
} from "@octokit/webhooks-types";

import type { AutomationContext } from "../src/github/context";
import { deriveWorkflowTrigger } from "../src/flows/trigger-context";
import {
  TRUSTED_CI_WORKFLOW_NAME,
  TRUSTED_CI_WORKFLOW_PATH,
  resolveWorkflowRunReviewContext,
} from "../src/github/workflow-run-review";
import { createMockAutomationContext } from "./mockContext";

const BASE_SHA = "b".repeat(40);
const HEAD_SHA = "a".repeat(40);
const REPOSITORY = "test-owner/test-repo";

function workflowRunEvent(
  overrides: Record<string, unknown> = {},
): WorkflowRunEvent {
  return {
    action: "completed",
    workflow_run: {
      id: 9001,
      run_attempt: 1,
      name: TRUSTED_CI_WORKFLOW_NAME,
      path: TRUSTED_CI_WORKFLOW_PATH,
      event: "pull_request",
      status: "completed",
      conclusion: "success",
      head_sha: HEAD_SHA,
      head_branch: "feature",
      head_repository: {
        id: 1,
        full_name: REPOSITORY,
      },
      repository: {
        id: 1,
        full_name: REPOSITORY,
      },
      pull_requests: [{ number: 456 }],
      ...overrides,
    },
    repository: {
      id: 1,
      full_name: REPOSITORY,
    },
  } as unknown as WorkflowRunEvent;
}

function automationContext(event: WorkflowRunEvent): AutomationContext & {
  readonly payload: WorkflowRunEvent;
} {
  return createMockAutomationContext({
    eventName: "workflow_run",
    eventAction: "completed",
    repository: {
      owner: "test-owner",
      repo: "test-repo",
      full_name: REPOSITORY,
      default_branch: "main",
    },
    payload: event,
  }) as AutomationContext & { readonly payload: WorkflowRunEvent };
}

function pullRequest(
  overrides: Record<string, unknown> = {},
): PullRequestEvent["pull_request"] {
  return {
    id: 98765,
    number: 456,
    state: "open",
    merged_at: null,
    title: "CI-gated review",
    body: "PR body",
    head: {
      sha: HEAD_SHA,
      ref: "feature",
      repo: { id: 1, full_name: REPOSITORY },
    },
    base: {
      sha: BASE_SHA,
      ref: "codex",
      repo: { id: 1, full_name: REPOSITORY },
    },
    user: { login: "Cityofstarso-O", id: 147187107 },
    ...overrides,
  } as unknown as PullRequestEvent["pull_request"];
}

function fakeOctokit(input: {
  readonly pull?: PullRequestEvent["pull_request"];
  readonly associated?: readonly PullRequestEvent["pull_request"][];
}): Octokit {
  return {
    repos: {
      listPullRequestsAssociatedWithCommit: async () => ({
        data: input.associated ?? [],
      }),
    },
    pulls: {
      get: async () => ({ data: input.pull ?? pullRequest() }),
    },
  } as unknown as Octokit;
}

describe("workflow_run CI-success review resolution", () => {
  test("resolves one open same-repository PR at the tested head", async () => {
    const result = await resolveWorkflowRunReviewContext({
      context: automationContext(workflowRunEvent()),
      octokit: fakeOctokit({}),
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.context).toMatchObject({
      eventName: "pull_request",
      sourceEventName: "workflow_run",
      eventAction: "completed",
      entityNumber: 456,
      isPR: true,
      payload: {
        ci: {
          workflowRunId: 9001,
          workflowRunAttempt: 1,
          workflowName: TRUSTED_CI_WORKFLOW_NAME,
          workflowPath: TRUSTED_CI_WORKFLOW_PATH,
          conclusion: "success",
          testedHeadSha: HEAD_SHA,
        },
      },
    });
    expect(deriveWorkflowTrigger(result.context)).toMatchObject({
      kind: "pull-request-ci-success",
      command: "review-pr",
      identity: "pull-request-opened:98765",
      target: { kind: "pull-request", number: 456 },
      ci: { workflowRunId: 9001, testedHeadSha: HEAD_SHA },
    });
  });

  test("falls back to associated open pull requests when the run payload omits them", async () => {
    const result = await resolveWorkflowRunReviewContext({
      context: automationContext(workflowRunEvent({ pull_requests: [] })),
      octokit: fakeOctokit({ associated: [pullRequest()] }),
    });
    expect(result.status).toBe("ready");
  });

  test("skips failed, untrusted, fork, stale, closed, and ambiguous runs", async () => {
    const cases: readonly [string, unknown, Octokit][] = [
      [
        "upstream-ci-not-successful",
        workflowRunEvent({ conclusion: "failure" }),
        fakeOctokit({}),
      ],
      [
        "untrusted-workflow",
        workflowRunEvent({ name: "Other CI" }),
        fakeOctokit({}),
      ],
      [
        "fork-head",
        workflowRunEvent({
          head_repository: { id: 2, full_name: "fork-owner/test-repo" },
        }),
        fakeOctokit({}),
      ],
      [
        "stale-head",
        workflowRunEvent(),
        fakeOctokit({
          pull: pullRequest({
            head: { ...pullRequest().head, sha: "c".repeat(40) },
          }),
        }),
      ],
      [
        "pull-request-not-open",
        workflowRunEvent(),
        fakeOctokit({ pull: pullRequest({ state: "closed" }) }),
      ],
      [
        "ambiguous-pull-request",
        workflowRunEvent({ pull_requests: [{ number: 1 }, { number: 2 }] }),
        fakeOctokit({}),
      ],
    ];

    for (const [reason, event, octokit] of cases) {
      const result = await resolveWorkflowRunReviewContext({
        context: automationContext(event as WorkflowRunEvent),
        octokit,
      });
      expect(result).toMatchObject({ status: "skipped", reason });
      if (reason === "upstream-ci-not-successful") {
        expect(result).toMatchObject({
          workflowRunId: "9001",
          workflowRunAttempt: 1,
          conclusion: "failure",
          testedHeadSha: HEAD_SHA,
        });
      }
    }
  });
});
