import { createHash } from "node:crypto";
import type { Octokit } from "@octokit/rest";

import {
  GITHUB_ACTIONS_BOT_ID,
  GITHUB_ACTIONS_BOT_LOGIN,
} from "../github/constants";
import {
  isIssueCommentEvent,
  type ParsedGitHubContext,
} from "../github/context";

export type ImplementationVerb = "implement" | "implement-pr";
type AuthorizationCode =
  | "WRITE_POLICY_DISABLED"
  | "UNAUTHORIZED_TRIGGER"
  | "PLAN_REQUIRED"
  | "PLAN_NOT_FOUND"
  | "PLAN_STALE"
  | "BASE_NOT_FOUND";

export class IssueImplementationAuthorizationError extends Error {
  constructor(
    readonly code: AuthorizationCode,
    message: string,
  ) {
    super(message);
    this.name = "IssueImplementationAuthorizationError";
  }
}

const OWNER_ID = 147187107;
const WRITE_COMMAND = /^\s*@agent\s+(implement-pr|implement)(?=\s|$)/u;
const ISSUE_REPLY_MARKER =
  /(?:^|\n)<!-- agent-issue-reply v=1 repository=([1-9]\d*) issue=([1-9]\d*) trigger=issue-comment:[1-9]\d* run=[1-9]\d* -->\s*$/u;
const MAX_CONTEXT_BYTES = 256 * 1024;
const SHA = /^[0-9a-f]{40}$/;

export function implementationVerb(
  body: string,
): ImplementationVerb | undefined {
  return WRITE_COMMAND.exec(body)?.[1] as ImplementationVerb | undefined;
}

export function parseImplementationCommand(body: string) {
  const leading = WRITE_COMMAND.exec(body);
  if (leading === null) return undefined;
  const verb = leading[1] as ImplementationVerb;
  const tail = body.slice(leading[0].length).trim();
  if (!tail.startsWith("plan="))
    fail("PLAN_REQUIRED", "An explicit plan comment ID is required.");
  const plan = /^plan=([1-9]\d*)(?=\s|$)/u.exec(tail);
  const planCommentId = Number(plan?.[1]);
  if (plan === null || !Number.isSafeInteger(planCommentId)) {
    fail("PLAN_NOT_FOUND", "The plan comment ID is invalid.");
  }
  const request = tail.slice(plan[0].length).trim();
  return Object.freeze({
    verb,
    planCommentId,
    request:
      request.startsWith("[") && request.endsWith("]")
        ? request.slice(1, -1)
        : request,
  });
}

export function issueReplyMarker(input: {
  readonly repositoryId: number;
  readonly issueNumber: number;
  readonly commentId: number;
  readonly runId: string;
}): string {
  return `<!-- agent-issue-reply v=1 repository=${input.repositoryId} issue=${input.issueNumber} trigger=issue-comment:${input.commentId} run=${input.runId} -->`;
}

export interface FrozenIssueAuthorization {
  readonly verb: ImplementationVerb;
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly issueNumber: number;
  readonly triggerCommentId: number;
  readonly triggerDigest: string;
  readonly planCommentId: number;
  readonly planDigest: string;
  readonly baseBranch: string;
  readonly baseSha: string;
}

type IssueResponse = Awaited<ReturnType<Octokit["issues"]["get"]>>["data"];
type CommentResponse = Awaited<
  ReturnType<Octokit["issues"]["getComment"]>
>["data"];

function fail(code: AuthorizationCode, message: string): never {
  throw new IssueImplementationAuthorizationError(code, message);
}

function responseMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error.status === 404 || error.status === 410)
  );
}

function commentDigest(comment: {
  readonly body?: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly user: { readonly id: number; readonly login: string } | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        comment.body,
        comment.created_at,
        comment.updated_at,
        comment.user?.id,
        comment.user?.login,
      ]),
    )
    .digest("hex");
}

function issuePath(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  return URL.canParse(url) ? new URL(url).pathname : undefined;
}

function sameIssue(
  comment: CommentResponse,
  issue: IssueResponse,
  fullName: string,
): boolean {
  const expected = `/repos/${fullName}/issues/${issue.number}`.toLowerCase();
  return (
    issuePath(comment.issue_url)?.toLowerCase().endsWith(expected) === true
  );
}

async function readOrReject<T>(
  read: () => Promise<{ data: T }>,
  code: AuthorizationCode,
  message: string,
): Promise<T> {
  try {
    return (await read()).data;
  } catch (error) {
    if (responseMissing(error)) fail(code, message);
    throw error;
  }
}

/** Authorize once before write-job setup, then call again with the same frozen grant. */
export async function authorizeIssueImplementation(input: {
  readonly context: ParsedGitHubContext;
  readonly octokit: Octokit;
  readonly writePolicy: string | undefined;
  readonly baseBranch?: string;
  readonly frozen?: FrozenIssueAuthorization;
  readonly signal?: AbortSignal;
}) {
  const { context, octokit, frozen } = input;
  if (
    !isIssueCommentEvent(context) ||
    context.isPR ||
    context.eventAction !== "created" ||
    context.payload.action !== "created" ||
    context.payload.repository.fork !== false ||
    context.payload.repository.full_name.toLowerCase() !==
      context.repository.full_name.toLowerCase() ||
    context.payload.issue.state !== "open" ||
    context.payload.comment.user?.id !== OWNER_ID ||
    context.payload.comment.user.type !== "User" ||
    context.payload.sender?.id !== OWNER_ID ||
    context.payload.sender.type !== "User" ||
    context.payload.comment.created_at !== context.payload.comment.updated_at
  ) {
    fail(
      "UNAUTHORIZED_TRIGGER",
      "An owner comment created on an open same-repository Issue is required.",
    );
  }
  const command = parseImplementationCommand(context.payload.comment.body);
  if (command === undefined)
    fail(
      "UNAUTHORIZED_TRIGGER",
      "The comment does not select an implementation flow.",
    );
  if (
    input.writePolicy !== "issue-draft-pr@1" &&
    (input.writePolicy !== "issue-branch@1" || command.verb !== "implement")
  ) {
    fail(
      "WRITE_POLICY_DISABLED",
      "The write policy does not permit this implementation flow.",
    );
  }
  const triggerCommentId = context.payload.comment.id;
  const repositoryId = context.payload.repository.id;
  const issueNumber = context.entityNumber;
  const repositoryFullName = context.repository.full_name;
  const planError = frozen === undefined ? "PLAN_NOT_FOUND" : "PLAN_STALE";
  const coordinates = {
    owner: context.repository.owner,
    repo: context.repository.repo,
    request: { signal: input.signal },
  };
  const issue = await readOrReject(
    () => octokit.issues.get({ ...coordinates, issue_number: issueNumber }),
    "UNAUTHORIZED_TRIGGER",
    "The Issue is unavailable.",
  );
  if (
    issue.number !== issueNumber ||
    issue.state !== "open" ||
    issue.pull_request !== undefined ||
    !issuePath(issue.repository_url)
      ?.toLowerCase()
      .endsWith(`/repos/${repositoryFullName.toLowerCase()}`)
  ) {
    fail(
      "UNAUTHORIZED_TRIGGER",
      "The target is no longer an open same-repository Issue.",
    );
  }
  const trigger = await readOrReject(
    () =>
      octokit.issues.getComment({
        ...coordinates,
        comment_id: triggerCommentId,
      }),
    "UNAUTHORIZED_TRIGGER",
    "The trigger comment is unavailable.",
  );
  const triggerDigest = commentDigest(trigger);
  if (
    !sameIssue(trigger, issue, repositoryFullName) ||
    trigger.id !== triggerCommentId ||
    trigger.user?.type !== "User" ||
    triggerDigest !== commentDigest(context.payload.comment) ||
    (frozen !== undefined && triggerDigest !== frozen.triggerDigest)
  ) {
    fail("UNAUTHORIZED_TRIGGER", "The trigger comment has changed.");
  }
  const plan = await readOrReject(
    () =>
      octokit.issues.getComment({
        ...coordinates,
        comment_id: command.planCommentId,
      }),
    planError,
    "The plan comment is unavailable.",
  );
  const marker = ISSUE_REPLY_MARKER.exec(plan.body ?? "");
  if (
    !sameIssue(plan, issue, repositoryFullName) ||
    plan.id !== command.planCommentId ||
    plan.user?.id !== GITHUB_ACTIONS_BOT_ID ||
    plan.user.login !== GITHUB_ACTIONS_BOT_LOGIN ||
    plan.user.type !== "Bot" ||
    !(Date.parse(plan.created_at) < Date.parse(trigger.created_at)) ||
    !(Date.parse(plan.updated_at) < Date.parse(trigger.created_at)) ||
    marker?.[1] !== String(repositoryId) ||
    marker?.[2] !== String(issueNumber)
  ) {
    fail(
      planError,
      "The plan comment does not match a prior Host reply on this Issue.",
    );
  }
  const planDigest = commentDigest(plan);
  if (
    frozen !== undefined &&
    (frozen.planDigest !== planDigest || frozen.planCommentId !== plan.id)
  ) {
    fail("PLAN_STALE", "The authorized plan comment has changed.");
  }
  const baseBranch =
    input.baseBranch?.trim() ||
    frozen?.baseBranch ||
    (await octokit.repos.get(coordinates)).data.default_branch;
  if (
    !baseBranch ||
    /^[-/]|[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\/$/u.test(baseBranch)
  ) {
    fail("BASE_NOT_FOUND", "The base branch name is invalid.");
  }
  const base = await readOrReject(
    () => octokit.repos.getBranch({ ...coordinates, branch: baseBranch }),
    "BASE_NOT_FOUND",
    "The base branch is unavailable.",
  );
  if (base.name !== baseBranch || !SHA.test(base.commit.sha))
    fail("BASE_NOT_FOUND", "The base branch is unavailable.");
  if (
    frozen !== undefined &&
    (frozen.verb !== command.verb ||
      frozen.repositoryId !== repositoryId ||
      frozen.repositoryFullName !== repositoryFullName ||
      frozen.issueNumber !== issueNumber ||
      frozen.triggerCommentId !== triggerCommentId ||
      frozen.baseBranch !== baseBranch ||
      !SHA.test(frozen.baseSha))
  )
    fail(
      "UNAUTHORIZED_TRIGGER",
      "The frozen authorization does not match this task.",
    );
  const issueJson = JSON.stringify({
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state,
    labels: issue.labels.map((label) =>
      typeof label === "string" ? label : label.name,
    ),
  });
  const planBody = plan.body ?? "";
  if (
    Buffer.byteLength(issueJson) +
      Buffer.byteLength(planBody) +
      Buffer.byteLength(command.request) >
    MAX_CONTEXT_BYTES
  ) {
    fail(
      "UNAUTHORIZED_TRIGGER",
      "The Issue, plan and request exceed the context limit.",
    );
  }
  return {
    grant:
      frozen ??
      Object.freeze({
        verb: command.verb,
        repositoryId,
        repositoryFullName,
        issueNumber,
        triggerCommentId,
        triggerDigest,
        planCommentId: plan.id,
        planDigest,
        baseBranch,
        baseSha: base.commit.sha,
      }),
    baseTip: base.commit.sha,
    branch: `agent/issue-${issueNumber}-c${triggerCommentId}`,
    files: {
      "issue.json": issueJson,
      "plan.md": planBody,
      "request.md": command.request,
    },
  };
}
