import {
  isIssueCommentEvent,
  isPullRequestCiSuccessContext,
  isPullRequestEvent,
} from "../github/context";
import {
  implementationVerb,
  type ImplementationVerb,
} from "./issue-implementation-authorization";
import type {
  ParsedGitHubContext,
  PullRequestCiSuccessEvent,
} from "../github/context";

export const AGENT_TRIGGER_PHRASE = "@agent" as const;
export const REVIEW_PR_COMMAND = "review-pr" as const;
export const PULL_REQUEST_OPENED_PROMPT =
  "Review this pull request for actionable correctness, regression, and security issues." as const;

const AGENT_TRIGGER = /^@agent(?=\s|$)/;
const REVIEW_PR = /^review-pr(?=\s|$)/;

export type WorkflowTriggerKind =
  | "issue-comment"
  | "pull-request-comment"
  | "pull-request-opened"
  | "pull-request-ci-success";
export type WorkflowTriggerCommand =
  | "comment"
  | "review-pr"
  | ImplementationVerb;
export type WorkflowTriggerTargetKind = "issue" | "pull-request";

export interface WorkflowTriggerTarget {
  readonly kind: WorkflowTriggerTargetKind;
  readonly number: number;
}

export interface WorkflowTriggerContext {
  readonly version: 1;
  readonly kind: WorkflowTriggerKind;
  readonly command: WorkflowTriggerCommand;
  readonly identity: string;
  readonly repositoryFullName: string;
  readonly target: WorkflowTriggerTarget;
  readonly prompt: string;
  readonly ci?: PullRequestCiSuccessEvent["ci"];
}

function commentCommand(
  body: string,
  pullRequest: boolean,
): Omit<
  WorkflowTriggerContext,
  "version" | "identity" | "repositoryFullName" | "target"
> | null {
  const normalized = body.trimStart();
  if (!AGENT_TRIGGER.test(normalized)) return null;
  const implementation = implementationVerb(normalized);
  if (implementation !== undefined) {
    return pullRequest
      ? null
      : {
          kind: "issue-comment",
          command: implementation,
          prompt: "",
        };
  }
  const remainder = normalized.slice(AGENT_TRIGGER_PHRASE.length).trim();
  if (pullRequest && REVIEW_PR.test(remainder)) {
    return Object.freeze({
      kind: "pull-request-comment" as const,
      command: "review-pr" as const,
      prompt: remainder.slice(REVIEW_PR_COMMAND.length).trim(),
    });
  }
  return Object.freeze({
    kind: pullRequest
      ? ("pull-request-comment" as const)
      : ("issue-comment" as const),
    command: "comment" as const,
    prompt: remainder,
  });
}

export function deriveWorkflowTrigger(
  context: ParsedGitHubContext,
): WorkflowTriggerContext | null {
  const sourceEventName = context.sourceEventName ?? context.eventName;
  if (isPullRequestCiSuccessContext(context)) {
    return Object.freeze({
      version: 1,
      kind: "pull-request-ci-success",
      command: "review-pr",
      identity: `pull-request-opened:${context.payload.pull_request.id}`,
      repositoryFullName: context.repository.full_name,
      target: Object.freeze({
        kind: "pull-request",
        number: context.entityNumber,
      }),
      prompt: PULL_REQUEST_OPENED_PROMPT,
      ci: context.payload.ci,
    });
  }

  if (sourceEventName === "pull_request" && isPullRequestEvent(context)) {
    if (context.eventAction !== "opened") return null;
    return Object.freeze({
      version: 1,
      kind: "pull-request-opened",
      command: "review-pr",
      identity: `pull-request-opened:${context.payload.pull_request.id}`,
      repositoryFullName: context.repository.full_name,
      target: Object.freeze({
        kind: "pull-request",
        number: context.entityNumber,
      }),
      prompt: PULL_REQUEST_OPENED_PROMPT,
    });
  }

  if (!isIssueCommentEvent(context) || context.eventAction !== "created") {
    return null;
  }
  const command = commentCommand(context.payload.comment.body, context.isPR);
  if (command === null) return null;
  return Object.freeze({
    version: 1,
    ...command,
    identity: `issue-comment:${context.payload.comment.id}`,
    repositoryFullName: context.repository.full_name,
    target: Object.freeze({
      kind: context.isPR ? "pull-request" : "issue",
      number: context.entityNumber,
    }),
  });
}
