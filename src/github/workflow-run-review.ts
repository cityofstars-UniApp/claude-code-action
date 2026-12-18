import type { Octokit } from "@octokit/rest";
import {
  readActionInput,
  type ActionInputs,
} from "../../base-action/src/action-inputs";
import type {
  PullRequestEvent,
  WorkflowRunEvent,
} from "@octokit/webhooks-types";

import type {
  AutomationContext,
  ParsedGitHubContext,
  PullRequestCiSuccessEvent,
} from "./context";
import { GITHUB_ACTIONS_BOT_LOGIN } from "./constants";
import { isPublishedOpeningReview } from "../flows/github-pr-review-publisher";

export const TRUSTED_CI_WORKFLOW_NAME = "CI All" as const;
export const TRUSTED_CI_WORKFLOW_PATH = ".github/workflows/ci-all.yml" as const;

export interface CiWorkflowIdentity {
  readonly name: string;
  readonly path: string;
}

export function configuredCiWorkflow(
  inputs: ActionInputs = {},
): CiWorkflowIdentity {
  return {
    name:
      readActionInput(inputs, "ci_workflow_name").value ??
      TRUSTED_CI_WORKFLOW_NAME,
    path:
      readActionInput(inputs, "ci_workflow_path").value ??
      TRUSTED_CI_WORKFLOW_PATH,
  };
}

export type WorkflowRunReviewSkipReason =
  | "event-not-completed"
  | "upstream-not-pull-request"
  | "upstream-ci-not-successful"
  | "untrusted-workflow"
  | "untrusted-ci-actor"
  | "repository-mismatch"
  | "fork-head"
  | "missing-head-sha"
  | "missing-workflow-run-id"
  | "pull-request-not-found"
  | "invalid-pull-request"
  | "ambiguous-pull-request"
  | "pull-request-not-open"
  | "stale-head"
  | "fork-pull-request"
  | "missing-opened-marker"
  | "opening-review-already-published";

export interface WorkflowRunReviewSkipped {
  readonly status: "skipped";
  readonly reason: WorkflowRunReviewSkipReason;
  readonly workflowRunId: string;
  readonly workflowRunAttempt: number;
  readonly conclusion: string | null;
  readonly testedHeadSha: string | null;
  readonly currentHeadSha: string | null;
  readonly pullRequestNumber: number | null;
}

export interface WorkflowRunReviewReady {
  readonly status: "ready";
  readonly context: ParsedGitHubContext;
}

export type WorkflowRunReviewResolution =
  | WorkflowRunReviewSkipped
  | WorkflowRunReviewReady;

export interface ResolveWorkflowRunReviewInput {
  readonly context: AutomationContext & { readonly payload: WorkflowRunEvent };
  readonly octokit: Octokit;
  readonly workflow?: CiWorkflowIdentity;
}

const FULL_SHA = /^[0-9a-f]{40}$/i;

function normalized(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function sameRepository(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  return normalized(left).length > 0 && normalized(left) === normalized(right);
}

function skip(
  input: ResolveWorkflowRunReviewInput,
  reason: WorkflowRunReviewSkipReason,
  details: {
    readonly currentHeadSha?: string | null;
    readonly pullRequestNumber?: number | null;
  } = {},
): WorkflowRunReviewSkipped {
  const run = input.context.payload.workflow_run;
  const headSha =
    typeof run?.head_sha === "string" && FULL_SHA.test(run.head_sha)
      ? run.head_sha.toLowerCase()
      : null;
  return Object.freeze({
    status: "skipped",
    reason,
    workflowRunId:
      typeof run?.id === "number" && Number.isSafeInteger(run.id)
        ? String(run.id)
        : "unknown",
    workflowRunAttempt:
      typeof run?.run_attempt === "number" &&
      Number.isSafeInteger(run.run_attempt) &&
      run.run_attempt > 0
        ? run.run_attempt
        : 1,
    conclusion: typeof run?.conclusion === "string" ? run.conclusion : null,
    testedHeadSha: headSha,
    currentHeadSha: details.currentHeadSha ?? null,
    pullRequestNumber: details.pullRequestNumber ?? null,
  });
}

export function isWorkflowRunReviewCandidate(
  context: AutomationContext & { readonly payload: WorkflowRunEvent },
  workflow = configuredCiWorkflow(),
): boolean {
  const run = context.payload.workflow_run;
  return (
    context.payload.action === "completed" &&
    context.eventAction === "completed" &&
    run.event === "pull_request" &&
    run.conclusion === "success" &&
    run.name === workflow.name &&
    run.path === workflow.path &&
    sameRepository(run.repository?.full_name, context.repository.full_name) &&
    sameRepository(
      run.head_repository?.full_name,
      context.repository.full_name,
    ) &&
    typeof run.head_sha === "string" &&
    FULL_SHA.test(run.head_sha)
  );
}

export async function resolveWorkflowRunReviewContext(
  input: ResolveWorkflowRunReviewInput,
): Promise<WorkflowRunReviewResolution> {
  const run = input.context.payload.workflow_run;
  const workflow = input.workflow ?? configuredCiWorkflow();
  if (
    input.context.payload.action !== "completed" ||
    input.context.eventAction !== "completed"
  ) {
    return skip(input, "event-not-completed");
  }
  if (run.event !== "pull_request") {
    return skip(input, "upstream-not-pull-request");
  }
  if (run.conclusion !== "success") {
    return skip(input, "upstream-ci-not-successful");
  }
  if (
    typeof run.id !== "number" ||
    !Number.isSafeInteger(run.id) ||
    run.id <= 0
  ) {
    return skip(input, "missing-workflow-run-id");
  }
  if (run.name !== workflow.name || run.path !== workflow.path) {
    return skip(input, "untrusted-workflow");
  }
  if (
    !sameRepository(
      run.repository?.full_name,
      input.context.repository.full_name,
    )
  ) {
    return skip(input, "repository-mismatch");
  }
  if (
    !sameRepository(
      run.head_repository?.full_name,
      input.context.repository.full_name,
    )
  ) {
    return skip(input, "fork-head");
  }
  if (
    run.actor?.id !== 147187107 ||
    run.triggering_actor?.id !== run.actor.id
  ) {
    return skip(input, "untrusted-ci-actor");
  }
  const testedHeadSha =
    typeof run.head_sha === "string" ? run.head_sha.toLowerCase() : "";
  if (!FULL_SHA.test(testedHeadSha)) {
    return skip(input, "missing-head-sha");
  }

  const repository = input.context.repository;
  const explicitPullRequests = Array.isArray(run.pull_requests)
    ? run.pull_requests
    : [];
  let pullRequestNumber: number | null = null;
  if (explicitPullRequests.length > 1) {
    return skip(input, "ambiguous-pull-request");
  }
  if (explicitPullRequests.length === 1) {
    const candidate = explicitPullRequests[0]?.number;
    if (
      typeof candidate === "number" &&
      Number.isSafeInteger(candidate) &&
      candidate > 0
    ) {
      pullRequestNumber = candidate;
    }
  }
  if (pullRequestNumber === null) {
    const associated =
      await input.octokit.repos.listPullRequestsAssociatedWithCommit({
        owner: repository.owner,
        repo: repository.repo,
        commit_sha: testedHeadSha,
        per_page: 100,
      });
    const candidates = associated.data
      .filter(
        (pull) =>
          pull.state === "open" &&
          pull.head.sha.toLowerCase() === testedHeadSha &&
          sameRepository(
            pull.head.repo?.full_name,
            input.context.repository.full_name,
          ) &&
          sameRepository(
            pull.base.repo?.full_name,
            input.context.repository.full_name,
          ),
      )
      .map((pull) => pull.number)
      .filter((number) => Number.isSafeInteger(number) && number > 0);
    if (candidates.length === 0) {
      return skip(input, "pull-request-not-found");
    }
    if (candidates.length > 1) {
      return skip(input, "ambiguous-pull-request");
    }
    pullRequestNumber = candidates[0]!;
  }

  const response = await input.octokit.pulls.get({
    owner: repository.owner,
    repo: repository.repo,
    pull_number: pullRequestNumber,
  });
  const pull = response.data;
  if (
    typeof pull.id !== "number" ||
    !Number.isSafeInteger(pull.id) ||
    pull.id <= 0 ||
    !Number.isSafeInteger(pull.number) ||
    pull.number !== pullRequestNumber
  ) {
    return skip(input, "invalid-pull-request", {
      currentHeadSha:
        typeof pull.head?.sha === "string" ? pull.head.sha.toLowerCase() : null,
      pullRequestNumber,
    });
  }
  const currentHeadSha =
    typeof pull.head?.sha === "string" ? pull.head.sha.toLowerCase() : null;
  if (pull.state !== "open" || pull.merged_at !== null) {
    return skip(input, "pull-request-not-open", {
      currentHeadSha,
      pullRequestNumber,
    });
  }
  if (currentHeadSha !== testedHeadSha) {
    return skip(input, "stale-head", {
      currentHeadSha,
      pullRequestNumber,
    });
  }
  if (
    !sameRepository(
      pull.head.repo?.full_name,
      input.context.repository.full_name,
    ) ||
    !sameRepository(
      pull.base.repo?.full_name,
      input.context.repository.full_name,
    )
  ) {
    return skip(input, "fork-pull-request", {
      currentHeadSha,
      pullRequestNumber,
    });
  }

  // A failed-jobs rerun can retain the successful marker from an earlier attempt.
  const markerName = `PR opened ${pull.id} at ${testedHeadSha}`;
  let hasOpeningMarker = false;
  for await (const { data: jobs } of input.octokit.paginate.iterator(
    input.octokit.actions.listJobsForWorkflowRun,
    {
      owner: repository.owner,
      repo: repository.repo,
      run_id: run.id,
      filter: "all",
      per_page: 100,
    },
  )) {
    hasOpeningMarker = jobs.some(
      (job) =>
        job.run_id === run.id &&
        job.name === markerName &&
        job.status === "completed" &&
        job.conclusion === "success",
    );
    if (hasOpeningMarker) break;
  }
  if (!hasOpeningMarker) {
    return skip(input, "missing-opened-marker", {
      currentHeadSha,
      pullRequestNumber,
    });
  }

  for await (const { data: reviews } of input.octokit.paginate.iterator(
    input.octokit.pulls.listReviews,
    {
      owner: repository.owner,
      repo: repository.repo,
      pull_number: pullRequestNumber,
      per_page: 100,
    },
  )) {
    if (
      reviews.some(
        (review) =>
          review.state === "COMMENTED" &&
          review.user?.login === GITHUB_ACTIONS_BOT_LOGIN &&
          review.commit_id === testedHeadSha &&
          isPublishedOpeningReview(review.body ?? "", pull.id, testedHeadSha),
      )
    ) {
      return skip(input, "opening-review-already-published", {
        currentHeadSha,
        pullRequestNumber,
      });
    }
  }

  const ci: PullRequestCiSuccessEvent["ci"] = Object.freeze({
    pullRequestAction: "opened",
    workflowRunId: run.id,
    workflowRunAttempt:
      typeof run.run_attempt === "number" &&
      Number.isSafeInteger(run.run_attempt) &&
      run.run_attempt > 0
        ? run.run_attempt
        : 1,
    workflowName: workflow.name,
    workflowPath: workflow.path,
    conclusion: "success",
    testedHeadSha,
  });
  const payload: PullRequestCiSuccessEvent = Object.freeze({
    action: "completed",
    pull_request: pull as unknown as PullRequestEvent["pull_request"],
    repository: run.repository as PullRequestEvent["repository"],
    ci,
  });
  const context: ParsedGitHubContext = {
    ...input.context,
    eventName: "pull_request",
    sourceEventName: "workflow_run",
    eventAction: "completed",
    payload,
    entityNumber: pull.number,
    isPR: true,
  };
  return Object.freeze({ status: "ready", context });
}
