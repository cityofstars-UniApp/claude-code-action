import type { Octokit } from "@octokit/rest";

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

export interface FakeOctokitOptions {
  readonly repositoryId?: number;
  readonly repositoryFullName?: string;
  readonly pullRequestNumber?: number;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly title?: string;
  readonly body?: string;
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
  });
  const pulls = {
    get: async (input: Record<string, unknown>) => {
      record("pulls.get", input);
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
    createComment: async (input: Record<string, unknown>) => {
      record("issues.createComment", input);
      const comment = Object.freeze({
        id: comments.length + 1,
        body: String(input.body ?? ""),
      });
      comments.push(comment);
      return { data: comment };
    },
  };
  const octokit = {
    pulls,
    issues,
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
    setHeadSha(value: string) {
      headSha = value;
    },
  };
}
