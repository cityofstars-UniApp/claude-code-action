import type { Octokit } from "@octokit/rest";
import {
  GITHUB_ACTIONS_BOT_ID,
  GITHUB_ACTIONS_BOT_LOGIN,
} from "../../src/github/constants";

export interface FakeOctokitCall {
  readonly method: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export interface FakeReview {
  readonly id: number;
  readonly html_url: string;
  readonly commit_id: string;
  readonly state: string;
  readonly body: string;
  readonly comments?: readonly unknown[];
  readonly user: {
    readonly login: string;
    readonly id: number;
    readonly type: string;
  };
}

export interface FakeComment {
  readonly id: number;
  readonly body: string;
}

export interface FakeIssueComment extends FakeComment {
  readonly issueNumber: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly user: {
    readonly id: number;
    readonly login: string;
    readonly type: string;
  };
}

interface FakePullRequest {
  readonly number: number;
  readonly state: "open";
  readonly draft: boolean;
  readonly title: string;
  readonly body: string;
  readonly html_url: string;
  readonly base: {
    readonly ref: string;
    readonly sha: string;
    readonly repo: { readonly id: number };
  };
  readonly head: {
    readonly ref: string;
    readonly sha: string;
    readonly repo: { readonly id: number };
  };
}

export interface FakeOctokitOptions {
  readonly repositoryId?: number;
  readonly repositoryFullName?: string;
  readonly pullRequestNumber?: number;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly title?: string;
  readonly body?: string;
  readonly issueNumber?: number;
  readonly issueState?: "open" | "closed";
  readonly issueComments?: readonly FakeIssueComment[];
  readonly defaultBranch?: string;
  readonly readBranch?: (branch: string) => Promise<string | undefined>;
  readonly createPullError?: (attempt: number) => Error | undefined;
  readonly changedFiles?: readonly {
    readonly filename: string;
    readonly status?: string;
    readonly patch?: string;
  }[];
  readonly createReviewError?: (
    input: Readonly<Record<string, unknown>>,
  ) => Error | undefined;
  readonly headShaChange?: {
    readonly method: string;
    readonly occurrence?: number;
    readonly headSha: string;
  };
}

export interface FakeOctokit {
  readonly octokit: Octokit;
  readonly graphql: (
    query: string,
    variables?: Record<string, unknown>,
  ) => Promise<never>;
  readonly calls: FakeOctokitCall[];
  readonly reviews: FakeReview[];
  readonly comments: FakeComment[];
  readonly pullRequests: FakePullRequest[];
  setHeadSha(headSha: string): void;
}

export function createFakeOctokit(
  options: FakeOctokitOptions = {},
): FakeOctokit {
  const repositoryId = options.repositoryId ?? 1;
  const repositoryFullName =
    options.repositoryFullName ?? "test-owner/test-repo";
  const pullRequestNumber = options.pullRequestNumber ?? 456;
  const baseSha = options.baseSha ?? "b".repeat(40);
  let headSha = options.headSha ?? "a".repeat(40);
  const reviews: FakeReview[] = [];
  const comments: FakeComment[] = [];
  const issueComments = new Map(
    options.issueComments?.map((comment) => [comment.id, comment]),
  );
  let nextCommentId = Math.max(0, ...issueComments.keys()) + 1;
  const pullRequests: FakePullRequest[] = [];
  let createPullAttempts = 0;
  const calls: FakeOctokitCall[] = [];
  const changedFiles = options.changedFiles ?? [
    {
      filename: "src/first-value.ts",
      status: "added",
      patch: "+export const first = (values) => values[0];",
    },
  ];
  const [owner, repo, extra] = repositoryFullName.split("/");
  if (!owner || !repo || extra !== undefined) {
    throw new Error("Fake Octokit repository must be owner/name");
  }

  const methodOccurrences = new Map<string, number>();
  const record = (method: string, input: Readonly<Record<string, unknown>>) => {
    calls.push(Object.freeze({ method, input: Object.freeze({ ...input }) }));
    const occurrence = (methodOccurrences.get(method) ?? 0) + 1;
    methodOccurrences.set(method, occurrence);
    if (
      options.headShaChange?.method === method &&
      occurrence === (options.headShaChange.occurrence ?? 1)
    ) {
      headSha = options.headShaChange.headSha;
    }
  };
  const repository = () => ({
    id: repositoryId,
    full_name: repositoryFullName,
    default_branch: options.defaultBranch ?? "codex",
  });
  const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });
  const branchRef = async (branch: string) => {
    const sha = await options.readBranch?.(branch);
    if (sha === undefined) throw notFound();
    return { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } };
  };
  const lookupComment = (id: unknown) => {
    const comment = issueComments.get(Number(id));
    if (comment === undefined) throw notFound();
    return comment;
  };
  const commentResponse = (comment: FakeIssueComment) => ({
    ...comment,
    issue_url: `https://api.github.com/repos/${repositoryFullName}/issues/${comment.issueNumber}`,
    html_url: `https://github.com/${repositoryFullName}/issues/${comment.issueNumber}#issuecomment-${comment.id}`,
  });
  const pulls = {
    list: async (input: Record<string, unknown>) => {
      record("pulls.list", input);
      return {
        data: pullRequests.filter(
          (pr) =>
            (input.head === undefined ||
              input.head === `${owner}:${pr.head.ref}`) &&
            (input.base === undefined || input.base === pr.base.ref) &&
            (input.state === undefined ||
              input.state === "all" ||
              input.state === pr.state),
        ),
      };
    },
    create: async (input: Record<string, unknown>) => {
      record("pulls.create", input);
      const failure = options.createPullError?.(++createPullAttempts);
      if (failure !== undefined) throw failure;
      const base = String(input.base);
      const head = String(input.head).replace(`${owner}:`, "");
      const [baseRef, headRef] = await Promise.all([
        branchRef(base),
        branchRef(head),
      ]);
      const number = pullRequestNumber + pullRequests.length;
      const pr: FakePullRequest = {
        number,
        state: "open",
        draft: input.draft === true,
        title: String(input.title),
        body: String(input.body),
        html_url: `https://github.com/${repositoryFullName}/pull/${number}`,
        base: { ref: base, sha: baseRef.object.sha, repo: repository() },
        head: { ref: head, sha: headRef.object.sha, repo: repository() },
      };
      pullRequests.push(pr);
      return { data: pr };
    },
    get: async (input: Record<string, unknown>) => {
      record("pulls.get", input);
      const created = pullRequests.find(
        (pr) => pr.number === input.pull_number,
      );
      if (created !== undefined) return { data: created };
      if (options.issueNumber !== undefined) throw notFound();
      const currentHeadSha = headSha;
      return {
        data: {
          number: pullRequestNumber,
          state: "open",
          merged: false,
          title: options.title ?? "Local fake pull request",
          body: options.body ?? "Local fake pull request body",
          changed_files: changedFiles.length,
          base: { sha: baseSha, repo: repository() },
          head: { sha: currentHeadSha, repo: repository() },
        },
      };
    },
    listFiles: async (input: Record<string, unknown>) => {
      record("pulls.listFiles", input);
      return { data: changedFiles.map((file) => ({ ...file })) };
    },
    listReviews: async (input: Record<string, unknown>) => {
      record("pulls.listReviews", input);
      return { data: reviews.map((review) => ({ ...review })) };
    },
    createReview: async (input: Record<string, unknown>) => {
      record("pulls.createReview", input);
      const failure = options.createReviewError?.(input);
      if (failure !== undefined) throw failure;
      const review: FakeReview = {
        id: reviews.length + 1,
        html_url: `https://github.com/${repositoryFullName}/pull/${pullRequestNumber}#review-${reviews.length + 1}`,
        commit_id: String(input.commit_id),
        state: "COMMENT",
        body: String(input.body ?? ""),
        ...(Array.isArray(input.comments) ? { comments: input.comments } : {}),
        user: { login: "github-actions[bot]", id: 1, type: "Bot" },
      };
      reviews.push(review);
      return { data: review };
    },
  };
  const issues = {
    get: async (input: Record<string, unknown>) => {
      record("issues.get", input);
      if (input.issue_number !== options.issueNumber) throw notFound();
      return {
        data: {
          number: options.issueNumber,
          state: options.issueState ?? "open",
          title: options.title ?? "Local fake issue",
          body: options.body ?? "Local fake issue body",
          labels: [],
          repository_url: `https://api.github.com/repos/${repositoryFullName}`,
        },
      };
    },
    getComment: async (input: Record<string, unknown>) => {
      record("issues.getComment", input);
      return { data: commentResponse(lookupComment(input.comment_id)) };
    },
    listComments: async (input: Record<string, unknown>) => {
      record("issues.listComments", input);
      return {
        data: Array.from(issueComments.values())
          .filter((comment) => comment.issueNumber === input.issue_number)
          .map(commentResponse),
      };
    },
    createComment: async (input: Record<string, unknown>) => {
      record("issues.createComment", input);
      const now = new Date().toISOString();
      const comment: FakeIssueComment = Object.freeze({
        id: nextCommentId++,
        issueNumber: Number(input.issue_number),
        body: String(input.body ?? ""),
        created_at: now,
        updated_at: now,
        user: {
          login: GITHUB_ACTIONS_BOT_LOGIN,
          id: GITHUB_ACTIONS_BOT_ID,
          type: "Bot",
        },
      });
      issueComments.set(comment.id, comment);
      comments.push(comment);
      return { data: commentResponse(comment) };
    },
    updateComment: async (input: Record<string, unknown>) => {
      record("issues.updateComment", input);
      const previous = lookupComment(input.comment_id);
      const comment = {
        ...previous,
        body: String(input.body ?? ""),
        updated_at: new Date(
          Math.max(Date.now(), Date.parse(previous.updated_at) + 1),
        ).toISOString(),
      };
      issueComments.set(comment.id, comment);
      const index = comments.findIndex((written) => written.id === comment.id);
      if (index >= 0) comments[index] = comment;
      return { data: commentResponse(comment) };
    },
  };
  const octokit = {
    pulls,
    issues,
    repos: {
      get: async (input: Record<string, unknown>) => {
        record("repos.get", input);
        return { data: repository() };
      },
      getBranch: async (input: Record<string, unknown>) => {
        record("repos.getBranch", input);
        const name = String(input.branch);
        return { data: { name, commit: (await branchRef(name)).object } };
      },
    },
    git: {
      getRef: async (input: Record<string, unknown>) => {
        record("git.getRef", input);
        const ref = String(input.ref);
        if (!ref.startsWith("heads/")) throw notFound();
        return { data: await branchRef(ref.slice("heads/".length)) };
      },
    },
    paginate: async (
      method: (input: Record<string, unknown>) => Promise<{ data: unknown }>,
      input: Record<string, unknown>,
    ) => {
      record("paginate", input);
      return (await method(input)).data;
    },
  } as unknown as Octokit;

  return {
    octokit,
    graphql: async () => {
      throw new Error("Fake Octokit does not implement GraphQL");
    },
    calls,
    reviews,
    comments,
    pullRequests,
    setHeadSha(value: string) {
      headSha = value;
    },
  };
}
