import * as github from "@actions/github";
import type {
  IssuesEvent,
  IssuesAssignedEvent,
  IssueCommentEvent,
  PullRequestEvent,
  PullRequestReviewEvent,
  PullRequestReviewCommentEvent,
  WorkflowRunEvent,
} from "@octokit/webhooks-types";
import { GITHUB_ACTIONS_BOT_ID, GITHUB_ACTIONS_BOT_LOGIN } from "./constants";
// Custom types for GitHub Actions events that aren't webhooks
export type WorkflowDispatchEvent = {
  action?: never;
  inputs?: Record<string, any>;
  ref?: string;
  repository: {
    name: string;
    owner: {
      login: string;
    };
  };
  sender: {
    login: string;
  };
  workflow: string;
};

export type RepositoryDispatchEvent = {
  action: string;
  client_payload?: Record<string, any>;
  repository: {
    name: string;
    owner: {
      login: string;
    };
  };
  sender: {
    login: string;
  };
};

export type PullRequestCiSuccessEvent = {
  readonly action: "completed";
  readonly pull_request: PullRequestEvent["pull_request"];
  readonly repository: PullRequestEvent["repository"];
  readonly ci: {
    readonly pullRequestAction: "opened";
    readonly workflowRunId: number;
    readonly workflowRunAttempt: number;
    readonly workflowName: string;
    readonly workflowPath: string;
    readonly conclusion: "success";
    readonly testedHeadSha: string;
  };
};

export type ScheduleEvent = {
  action?: never;
  schedule?: string;
  repository: {
    name: string;
    owner: {
      login: string;
    };
  };
};

// Event name constants for better maintainability
const ENTITY_EVENT_NAMES = [
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
] as const;

const AUTOMATION_EVENT_NAMES = [
  "workflow_dispatch",
  "repository_dispatch",
  "schedule",
  "workflow_run",
] as const;

// Derive types from constants for better maintainability
type EntityEventName = (typeof ENTITY_EVENT_NAMES)[number];
type AutomationEventName = (typeof AUTOMATION_EVENT_NAMES)[number];

// Common fields shared by all context types
type BaseContext = {
  runId: string;
  /** Raw GitHub event name before normalized parser aliases. */
  sourceEventName?: string;
  eventAction?: string;
  repository: {
    owner: string;
    repo: string;
    full_name: string;
    default_branch?: string;
  };
  actor: string;
  inputs: {
    prompt: string;
    triggerPhrase: string;
    assigneeTrigger: string;
    labelTrigger: string;
    baseBranch?: string;
    branchPrefix: string;
    branchNameTemplate?: string;
    useStickyComment: boolean;
    classifyInlineComments: boolean;
    useCommitSigning: boolean;
    sshSigningKey: string;
    botId: string;
    botName: string;
    allowedBots: string;
    allowedNonWriteUsers: string;
    trackProgress: boolean;
    includeFixLinks: boolean;
    includeCommentsByActor: string;
    excludeCommentsByActor: string;
  };
};

// Context for entity-based events (issues, PRs, comments)
export type ParsedGitHubContext = BaseContext & {
  eventName: EntityEventName;
  payload:
    | IssuesEvent
    | IssueCommentEvent
    | PullRequestEvent
    | PullRequestCiSuccessEvent
    | PullRequestReviewEvent
    | PullRequestReviewCommentEvent;
  entityNumber: number;
  isPR: boolean;
};

// Context for automation events (workflow_dispatch, repository_dispatch, schedule, workflow_run)
export type AutomationContext = BaseContext & {
  eventName: AutomationEventName;
  payload:
    | WorkflowDispatchEvent
    | RepositoryDispatchEvent
    | ScheduleEvent
    | WorkflowRunEvent;
};

// Union type for all contexts
export type GitHubContext = ParsedGitHubContext | AutomationContext;

/**
 * Where `parseGitHubContext()` reads a run from.
 *
 * The default source is the runner environment and `@actions/github`'s
 * singleton context, exactly as before. The entry point can pass an explicit
 * source so an offline harness drives the real business flow without an event
 * file: the values still go through this module's parsing and type guards.
 */
export interface GitHubContextSource {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly eventName?: string;
  readonly payload?: Record<string, any>;
  readonly repo?: { readonly owner: string; readonly repo: string };
  readonly actor?: string;
}

export function parseGitHubContext(
  source: GitHubContextSource = {},
): GitHubContext {
  const context = github.context;
  const env = source.env ?? process.env;
  const eventName = source.eventName ?? context.eventName;
  const eventPayload = source.payload ?? context.payload;
  const repo = source.repo ?? context.repo;
  const actor = source.actor ?? context.actor;

  const commonFields = {
    runId: env.GITHUB_RUN_ID!,
    sourceEventName: eventName,
    eventAction: eventPayload.action,
    repository: {
      owner: repo.owner,
      repo: repo.repo,
      full_name: `${repo.owner}/${repo.repo}`,
      default_branch: eventPayload.repository?.default_branch,
    },
    actor,
    inputs: {
      prompt: env.PROMPT || "",
      triggerPhrase: env.TRIGGER_PHRASE ?? "@agent",
      assigneeTrigger: env.ASSIGNEE_TRIGGER ?? "",
      labelTrigger: env.LABEL_TRIGGER ?? "",
      baseBranch: env.BASE_BRANCH,
      branchPrefix: env.BRANCH_PREFIX ?? "agent/",
      branchNameTemplate: env.BRANCH_NAME_TEMPLATE,
      useStickyComment: env.USE_STICKY_COMMENT === "true",
      classifyInlineComments: false,
      useCommitSigning: false,
      sshSigningKey: "",
      botId: String(GITHUB_ACTIONS_BOT_ID),
      botName: GITHUB_ACTIONS_BOT_LOGIN,
      allowedBots: "",
      allowedNonWriteUsers: env.ALLOWED_NON_WRITE_USERS ?? "",
      trackProgress: env.TRACK_PROGRESS === "true",
      includeFixLinks: env.INCLUDE_FIX_LINKS === "true",
      includeCommentsByActor: env.INCLUDE_COMMENTS_BY_ACTOR ?? "",
      excludeCommentsByActor: env.EXCLUDE_COMMENTS_BY_ACTOR ?? "",
    },
  };

  switch (eventName) {
    case "issues": {
      const payload = eventPayload as IssuesEvent;
      return {
        ...commonFields,
        eventName: "issues",
        payload,
        entityNumber: payload.issue.number,
        isPR: false,
      };
    }
    case "issue_comment": {
      const payload = eventPayload as IssueCommentEvent;
      return {
        ...commonFields,
        eventName: "issue_comment",
        payload,
        entityNumber: payload.issue.number,
        isPR: Boolean(payload.issue.pull_request),
      };
    }
    case "pull_request":
    case "pull_request_target": {
      const payload = eventPayload as PullRequestEvent;
      return {
        ...commonFields,
        eventName: "pull_request",
        payload,
        entityNumber: payload.pull_request.number,
        isPR: true,
      };
    }
    case "pull_request_review": {
      const payload = eventPayload as PullRequestReviewEvent;
      return {
        ...commonFields,
        eventName: "pull_request_review",
        payload,
        entityNumber: payload.pull_request.number,
        isPR: true,
      };
    }
    case "pull_request_review_comment": {
      const payload = eventPayload as PullRequestReviewCommentEvent;
      return {
        ...commonFields,
        eventName: "pull_request_review_comment",
        payload,
        entityNumber: payload.pull_request.number,
        isPR: true,
      };
    }
    case "workflow_dispatch": {
      return {
        ...commonFields,
        eventName: "workflow_dispatch",
        payload: eventPayload as unknown as WorkflowDispatchEvent,
      };
    }
    case "repository_dispatch": {
      return {
        ...commonFields,
        eventName: "repository_dispatch",
        payload: eventPayload as unknown as RepositoryDispatchEvent,
      };
    }
    case "schedule": {
      return {
        ...commonFields,
        eventName: "schedule",
        payload: eventPayload as unknown as ScheduleEvent,
      };
    }
    case "workflow_run": {
      return {
        ...commonFields,
        eventName: "workflow_run",
        payload: eventPayload as unknown as WorkflowRunEvent,
      };
    }
    default:
      throw new Error(`Unsupported event type: ${eventName}`);
  }
}

export function isIssuesEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: IssuesEvent } {
  return context.eventName === "issues";
}

export function isIssueCommentEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: IssueCommentEvent } {
  return context.eventName === "issue_comment";
}

export function isPullRequestEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: PullRequestEvent } {
  return context.eventName === "pull_request";
}

export function isPullRequestCiSuccessContext(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: PullRequestCiSuccessEvent } {
  return (
    context.eventName === "pull_request" &&
    context.sourceEventName === "workflow_run" &&
    context.eventAction === "completed" &&
    "ci" in context.payload &&
    (context.payload as PullRequestCiSuccessEvent).ci?.pullRequestAction ===
      "opened" &&
    "pull_request" in context.payload
  );
}

export function isPullRequestReviewEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: PullRequestReviewEvent } {
  return context.eventName === "pull_request_review";
}

export function isPullRequestReviewCommentEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: PullRequestReviewCommentEvent } {
  return context.eventName === "pull_request_review_comment";
}

export function isWorkflowRunEvent(
  context: GitHubContext,
): context is AutomationContext & { payload: WorkflowRunEvent } {
  return context.eventName === "workflow_run";
}

export function isIssuesAssignedEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: IssuesAssignedEvent } {
  return isIssuesEvent(context) && context.eventAction === "assigned";
}

// Type guard to check if context is an entity context (has entityNumber and isPR)
export function isEntityContext(
  context: GitHubContext,
): context is ParsedGitHubContext {
  return ENTITY_EVENT_NAMES.includes(context.eventName as EntityEventName);
}

// Type guard to check if context is an automation context
export function isAutomationContext(
  context: GitHubContext,
): context is AutomationContext {
  return AUTOMATION_EVENT_NAMES.includes(
    context.eventName as AutomationEventName,
  );
}
