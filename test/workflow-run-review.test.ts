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
const MOVED_HEAD_SHA = "c".repeat(40);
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
}): {
  readonly octokit: Octokit;
  readonly pulled: number[];
  readonly associatedCommitShas: string[];
} {
  const pulled: number[] = [];
  const associatedCommitShas: string[] = [];
  const octokit = {
    repos: {
      listPullRequestsAssociatedWithCommit: async (request: {
        readonly commit_sha: string;
      }) => {
        associatedCommitShas.push(request.commit_sha);
        return { data: input.associated ?? [] };
      },
    },
    pulls: {
      get: async (request: { readonly pull_number: number }) => {
        pulled.push(request.pull_number);
        return {
          data: input.pull ?? pullRequest({ number: request.pull_number }),
        };
      },
    },
  } as unknown as Octokit;
  return { octokit, pulled, associatedCommitShas };
}

describe("workflow_run CI-success review resolution", () => {
  test("resolves one open same-repository PR at the tested head", async () => {
    const fake = fakeOctokit({});
    const result = await resolveWorkflowRunReviewContext({
      context: automationContext(workflowRunEvent()),
      octokit: fake.octokit,
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(fake.pulled).toEqual([456]);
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

  test("falls back to an associated open pull request when the run omits them", async () => {
    const fake = fakeOctokit({ associated: [pullRequest()] });
    const result = await resolveWorkflowRunReviewContext({
      context: automationContext(workflowRunEvent({ pull_requests: [] })),
      octokit: fake.octokit,
    });
    expect(result.status).toBe("ready");
    expect(fake.associatedCommitShas).toEqual([HEAD_SHA]);
    expect(fake.pulled).toEqual([456]);
  });

  test("filters closed and stale associated PRs before selecting a match", async () => {
    const fake = fakeOctokit({
      associated: [
        pullRequest({ id: 98766, number: 457, state: "closed" }),
        pullRequest({
          id: 98767,
          number: 458,
          head: { ...pullRequest().head, sha: MOVED_HEAD_SHA },
        }),
        pullRequest({ id: 98768, number: 459 }),
      ],
    });
    const result = await resolveWorkflowRunReviewContext({
      context: automationContext(workflowRunEvent({ pull_requests: [] })),
      octokit: fake.octokit,
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.context.entityNumber).toBe(459);
    expect(fake.pulled).toEqual([459]);
  });

  test("fails closed when associated PR lookup has no unique open match", async () => {
    const cases: readonly [
      string,
      readonly PullRequestEvent["pull_request"][],
      string,
    ][] = [
      ["empty", [], "pull-request-not-found"],
      [
        "two open matches",
        [
          pullRequest({ id: 98766, number: 457 }),
          pullRequest({ id: 98767, number: 458 }),
        ],
        "ambiguous-pull-request",
      ],
      [
        "closed and stale only",
        [
          pullRequest({ id: 98768, number: 459, state: "closed" }),
          pullRequest({
            id: 98769,
            number: 460,
            head: { ...pullRequest().head, sha: MOVED_HEAD_SHA },
          }),
        ],
        "pull-request-not-found",
      ],
    ];

    for (const [label, associated, reason] of cases) {
      const fake = fakeOctokit({ associated });
      const result = await resolveWorkflowRunReviewContext({
        context: automationContext(workflowRunEvent({ pull_requests: [] })),
        octokit: fake.octokit,
      });
      expect(result, label).toMatchObject({ status: "skipped", reason });
      expect(fake.associatedCommitShas, label).toEqual([HEAD_SHA]);
      expect(fake.pulled, label).toEqual([]);
    }
  });

  test("skips failed, untrusted, fork, stale, closed, and ambiguous runs", async () => {
    const cases: readonly [string, unknown, Octokit][] = [
      [
        "upstream-ci-not-successful",
        workflowRunEvent({ conclusion: "failure" }),
        fakeOctokit({}).octokit,
      ],
      [
        "untrusted-workflow",
        workflowRunEvent({ name: "Other CI" }),
        fakeOctokit({}).octokit,
      ],
      [
        "untrusted-workflow",
        workflowRunEvent({ path: ".github/workflows/other.yml" }),
        fakeOctokit({}).octokit,
      ],
      [
        "repository-mismatch",
        workflowRunEvent({
          repository: { id: 2, full_name: "other-owner/test-repo" },
        }),
        fakeOctokit({}).octokit,
      ],
      [
        "fork-head",
        workflowRunEvent({
          head_repository: { id: 2, full_name: "fork-owner/test-repo" },
        }),
        fakeOctokit({}).octokit,
      ],
      [
        "stale-head",
        workflowRunEvent(),
        fakeOctokit({
          pull: pullRequest({
            head: { ...pullRequest().head, sha: MOVED_HEAD_SHA },
          }),
        }).octokit,
      ],
      [
        "pull-request-not-open",
        workflowRunEvent(),
        fakeOctokit({ pull: pullRequest({ state: "closed" }) }).octokit,
      ],
      [
        "ambiguous-pull-request",
        workflowRunEvent({ pull_requests: [{ number: 1 }, { number: 2 }] }),
        fakeOctokit({}).octokit,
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

  test("fails closed when the fetched PR itself has a fork head or base", async () => {
    const cases = [
      pullRequest({
        head: {
          ...pullRequest().head,
          repo: { id: 2, full_name: "fork-owner/test-repo" },
        },
      }),
      pullRequest({
        base: {
          ...pullRequest().base,
          repo: { id: 2, full_name: "fork-owner/test-repo" },
        },
      }),
    ];

    for (const pull of cases) {
      const fake = fakeOctokit({ pull });
      const result = await resolveWorkflowRunReviewContext({
        context: automationContext(workflowRunEvent()),
        octokit: fake.octokit,
      });
      expect(result).toMatchObject({
        status: "skipped",
        reason: "fork-pull-request",
        pullRequestNumber: 456,
      });
      expect(fake.pulled).toEqual([456]);
    }
  });
});
