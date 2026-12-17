import type { Octokit } from "@octokit/rest";
import { z } from "zod";
import {
  GITHUB_ACTIONS_BOT_ID,
  GITHUB_ACTIONS_BOT_LOGIN,
} from "../github/constants";
import {
  ImplementationGitError,
  type prepareImplementationGit,
} from "./implementation-git";
import {
  IssueImplementationAuthorizationError,
  type FrozenIssueAuthorization,
} from "./issue-implementation-authorization";
import {
  implementationResultContract,
  type ImplementationResult,
} from "./implementation-result";
import type { PrDescriptionStorage } from "./implementation-pr-storage";

const positive = z.number().int().positive().safe();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const TRACKING_MARKER =
  /(?:^|\n)<!-- agent-implementation v=1 ([A-Za-z0-9_-]+) -->\s*$/u;
const trackingSchema = z
  .object({
    grant: z
      .object({
        verb: z.enum(["implement", "implement-pr"]),
        repositoryId: positive,
        repositoryFullName: z.string(),
        issueNumber: positive,
        triggerCommentId: positive,
        triggerDigest: digest,
        planCommentId: positive,
        planDigest: digest,
        baseBranch: z.string().min(1),
        baseSha: sha,
      })
      .strict(),
    status: z.enum([
      "running",
      "branch-pushed",
      "published",
      "no-change",
      "failed",
    ]),
    phase: z.enum(["capture", "publish-branch", "publish-draft-pr"]),
    errorCode: z
      .string()
      .regex(/^[A-Z_]+$/)
      .optional(),
    errorMessage: z.string().max(512).optional(),
    head: sha.optional(),
    baseTip: sha.optional(),
    commitCount: z.number().int().min(0).max(20).optional(),
    changedPathCount: z.number().int().min(0).max(200).optional(),
    reviewPathCount: z.number().int().min(0).max(200).optional(),
    reviewPaths: z.array(z.string().max(128)).max(16).optional(),
    diffBytes: z
      .number()
      .int()
      .min(0)
      .max(10 * 1024 * 1024)
      .optional(),
    prNumber: positive.optional(),
    description: z
      .object({ artifactId: positive, runId: positive, digest })
      .strict()
      .optional(),
  })
  .strict();
type TrackingState = z.infer<typeof trackingSchema>;
type SealedCandidate = Awaited<
  ReturnType<Awaited<ReturnType<typeof prepareImplementationGit>>["seal"]>
>;

export interface ImplementationPublicationReceipt {
  readonly status: "published" | "no-change" | "failed";
  readonly commitSha: string;
  readonly branchName: string;
  readonly prNumber: number | null;
  readonly prUrl: string;
  readonly baseAdvanced: boolean;
  readonly baseTip: string;
  readonly commitCount: number;
  readonly changedPathCount: number;
  readonly reviewPathCount: number;
  readonly reviewPaths: readonly string[];
  readonly diffBytes: number;
}

export class ImplementationPublicationError extends Error {
  constructor(
    readonly code: "TASK_CONFLICT" | "PR_PUBLICATION_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "ImplementationPublicationError";
  }
}

function conflict(message: string): never {
  throw new ImplementationPublicationError("TASK_CONFLICT", message);
}

export class ImplementationPublisher {
  readonly #credentials: readonly string[];
  readonly #api: Octokit;
  readonly #repo: { owner: string; repo: string };
  readonly #branch: string;
  readonly #storage: PrDescriptionStorage | undefined;
  readonly #revalidate: (grant: FrozenIssueAuthorization) => Promise<string>;
  readonly #push: (head: string) => Promise<void>;
  #state: TrackingState;
  #commentId: number | undefined;

  constructor(input: {
    readonly octokit: Octokit;
    readonly owner: string;
    readonly repo: string;
    readonly grant: FrozenIssueAuthorization;
    readonly credentials?: readonly string[];
    readonly storage?: PrDescriptionStorage;
    readonly revalidate: (grant: FrozenIssueAuthorization) => Promise<string>;
    readonly push: (head: string) => Promise<void>;
  }) {
    this.#api = input.octokit;
    this.#credentials = input.credentials ?? [];
    this.#repo = { owner: input.owner, repo: input.repo };
    this.#branch = `agent/issue-${input.grant.issueNumber}-c${input.grant.triggerCommentId}`;
    this.#storage = input.storage;
    this.#revalidate = input.revalidate;
    this.#push = input.push;
    this.#state = { grant: input.grant, status: "running", phase: "capture" };
  }

  get grant(): FrozenIssueAuthorization {
    return this.#state.grant;
  }

  async #remoteHead(): Promise<string | undefined> {
    try {
      const response = await this.#api.git.getRef({
        ...this.#repo,
        ref: `heads/${this.#branch}`,
      });
      if (
        Array.isArray(response.data) ||
        response.data.ref !== `refs/heads/${this.#branch}` ||
        response.data.object.type !== "commit" ||
        !sha.safeParse(response.data.object.sha).success
      )
        conflict("The task ref is invalid.");
      return response.data.object.sha;
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        error.status === 404
      )
        return undefined;
      throw error;
    }
  }

  async #tracking(next: TrackingState): Promise<void> {
    const nextState = trackingSchema.parse(next);
    const marker = Buffer.from(JSON.stringify(nextState)).toString("base64url");
    const lines = [
      `Issue implementation status: **${next.status}**.`,
      `Phase: \`${next.phase}\`.`,
      ...(next.errorCode === undefined
        ? []
        : [`Error: \`${next.errorCode}\`. ${next.errorMessage ?? ""}`]),
      ...(next.head === undefined
        ? []
        : [`Branch: \`${this.#branch}\` at \`${next.head}\`.`]),
      ...(next.prNumber === undefined ? [] : [`Draft PR: #${next.prNumber}.`]),
      ...(next.baseTip === undefined || next.baseTip === next.grant.baseSha
        ? []
        : [`base_advanced: \`${next.baseTip}\`.`]),
      ...(next.reviewPathCount
        ? [`Changed paths marked for review: ${next.reviewPathCount}.`]
        : []),
      "",
      `<!-- agent-implementation v=1 ${marker} -->`,
    ];
    const body = lines.join("\n");
    if (this.#commentId === undefined) {
      const created = await this.#api.issues.createComment({
        ...this.#repo,
        issue_number: next.grant.issueNumber,
        body,
      });
      this.#commentId = created.data.id;
    } else {
      await this.#api.issues.updateComment({
        ...this.#repo,
        comment_id: this.#commentId,
        body,
      });
    }
    this.#state = nextState;
  }

  async start(): Promise<
    "run-agent" | "no-change" | "branch-pushed" | "published"
  > {
    const grant = this.#state.grant;
    const comments = await this.#api.paginate(this.#api.issues.listComments, {
      ...this.#repo,
      issue_number: grant.issueNumber,
      per_page: 100,
    });
    for (const comment of comments) {
      if (
        comment.user?.id !== GITHUB_ACTIONS_BOT_ID ||
        comment.user.login !== GITHUB_ACTIONS_BOT_LOGIN ||
        comment.user.type !== "Bot"
      )
        continue;
      const marker = TRACKING_MARKER.exec(comment.body ?? "")?.[1];
      if (!marker || marker.length > 8192) continue;
      let record: TrackingState;
      try {
        record = trackingSchema.parse(
          JSON.parse(Buffer.from(marker, "base64url").toString("utf8")),
        );
      } catch {
        continue;
      }
      if (record.grant.triggerCommentId !== grant.triggerCommentId) continue;
      if (
        this.#commentId !== undefined ||
        record.grant.repositoryId !== grant.repositoryId ||
        record.grant.repositoryFullName !== grant.repositoryFullName ||
        record.grant.issueNumber !== grant.issueNumber ||
        record.grant.verb !== grant.verb ||
        record.grant.baseBranch !== grant.baseBranch ||
        record.grant.planCommentId !== grant.planCommentId ||
        record.grant.planDigest !== grant.planDigest ||
        record.grant.triggerDigest !== grant.triggerDigest
      )
        conflict("The previous tracking receipt conflicts with this trigger.");
      this.#state = record;
      this.#commentId = comment.id;
    }
    const baseTip = await this.#revalidate(this.#state.grant);
    const actualHead = await this.#remoteHead();
    if (actualHead !== undefined && actualHead !== this.#state.head)
      conflict("An unexpected task branch already exists.");
    if (this.#state.status === "no-change") return "no-change";
    if (actualHead !== undefined) {
      if (this.#state.status === "published") return "published";
      return "branch-pushed";
    }
    if (
      this.#state.status === "published" ||
      this.#state.status === "branch-pushed" ||
      (this.#state.status === "failed" &&
        this.#state.phase === "publish-draft-pr")
    ) {
      conflict("The tracked task branch is missing.");
    }
    await this.#tracking({
      grant: this.#state.grant,
      status: "running",
      phase: "capture",
      baseTip,
    });
    return "run-agent";
  }

  #receipt(
    status: ImplementationPublicationReceipt["status"],
    prUrl = "",
  ): ImplementationPublicationReceipt {
    const state = this.#state;
    return {
      status,
      commitSha: state.head ?? "",
      branchName: state.head === undefined ? "" : this.#branch,
      prNumber: state.prNumber ?? null,
      prUrl,
      baseAdvanced:
        state.baseTip !== undefined && state.baseTip !== state.grant.baseSha,
      baseTip: state.baseTip ?? state.grant.baseSha,
      commitCount: state.commitCount ?? 0,
      changedPathCount: state.changedPathCount ?? 0,
      reviewPathCount: state.reviewPathCount ?? 0,
      reviewPaths: state.reviewPaths ?? [],
      diffBytes: state.diffBytes ?? 0,
    };
  }

  async publishBranch(
    candidate: SealedCandidate,
    result: ImplementationResult,
  ): Promise<ImplementationPublicationReceipt> {
    try {
      return await this.#publishBranch(candidate, result);
    } catch (error) {
      await this.#recordPublishFailure("publish-branch", error);
      throw error;
    }
  }

  async #recordPublishFailure(
    phase: "publish-branch" | "publish-draft-pr",
    error: unknown,
  ) {
    const known =
      error instanceof ImplementationGitError ||
      error instanceof IssueImplementationAuthorizationError ||
      error instanceof ImplementationPublicationError;
    await this.#tracking({
      ...this.#state,
      status: "failed",
      phase,
      errorCode: known
        ? error.code
        : phase === "publish-branch"
          ? "BRANCH_PUSH_FAILED"
          : "PR_PUBLICATION_FAILED",
      errorMessage: known
        ? error.message
        : "The Host publication operation failed.",
    }).catch(() => {});
  }

  async #publishBranch(
    candidate: SealedCandidate,
    result: ImplementationResult,
  ): Promise<ImplementationPublicationReceipt> {
    const { grant } = this.#state;
    const baseTip = await this.#revalidate(grant);
    if ((await this.#remoteHead()) !== undefined)
      conflict("The task branch exists before publication.");
    if (candidate.baseSha !== grant.baseSha)
      conflict("The sealed base does not match the authorized base.");
    if (candidate.headSha === grant.baseSha) {
      await this.#tracking({
        grant,
        status: "no-change",
        phase: "publish-branch",
        baseTip,
        commitCount: 0,
      });
      return this.#receipt("no-change");
    }
    let description: TrackingState["description"];
    if (grant.verb === "implement-pr") {
      if (
        !this.#storage ||
        result.prTitle === undefined ||
        result.prBody === undefined
      ) {
        throw new ImplementationPublicationError(
          "PR_PUBLICATION_FAILED",
          "Validated PR prose could not be persisted for recovery.",
        );
      }
      if (
        !implementationResultContract(
          grant.issueNumber,
          this.#credentials,
        ).validateItem(result, undefined).ok
      ) {
        throw new ImplementationPublicationError(
          "PR_PUBLICATION_FAILED",
          "The draft PR description failed publication validation.",
        );
      }
      description = await this.#storage.save({
        prTitle: result.prTitle,
        prBody: result.prBody,
      });
    }
    const next = {
      grant,
      phase: "publish-branch" as const,
      head: candidate.headSha,
      commitCount: candidate.commits.length,
      changedPathCount: candidate.changedPaths.length,
      reviewPathCount: candidate.reviewPaths.length,
      reviewPaths: candidate.reviewPaths
        .slice(0, 16)
        .map((path) => Buffer.from(path).subarray(0, 96).toString("utf8")),
      diffBytes: candidate.diffBytes,
      baseTip,
      ...(description === undefined ? {} : { description }),
    };
    await this.#tracking({ ...next, status: "running" });
    await this.#revalidate(grant);
    await this.#push(candidate.headSha);
    if ((await this.#remoteHead()) !== candidate.headSha)
      conflict("The remote task branch did not match the sealed commit.");
    await this.#tracking({
      ...next,
      status: grant.verb === "implement" ? "published" : "branch-pushed",
    });
    return this.#receipt("published");
  }

  async publishPr(): Promise<ImplementationPublicationReceipt> {
    try {
      return await this.#publishPr();
    } catch (error) {
      await this.#recordPublishFailure("publish-draft-pr", error);
      throw error;
    }
  }

  async #publishPr(): Promise<ImplementationPublicationReceipt> {
    const state = this.#state;
    const { grant } = state;
    const baseTip = await this.#revalidate(grant);
    if (state.status === "no-change") return this.#receipt("no-change");
    if (
      grant.verb !== "implement-pr" ||
      state.head === undefined ||
      (await this.#remoteHead()) !== state.head
    ) {
      conflict("A verified task branch is required for draft PR publication.");
    }
    const matching = await this.#api.paginate(this.#api.pulls.list, {
      ...this.#repo,
      state: "open",
      head: `${this.#repo.owner}:${this.#branch}`,
      per_page: 100,
    });
    if (
      matching.length > 1 ||
      (state.prNumber !== undefined && matching[0]?.number !== state.prNumber)
    ) {
      conflict("The open draft PRs do not match the tracking receipt.");
    }
    let pr:
      | Pick<
          (typeof matching)[number],
          "draft" | "base" | "head" | "number" | "html_url"
        >
      | undefined = matching[0];
    const next = { ...state, baseTip, phase: "publish-draft-pr" as const };
    if (pr === undefined) {
      try {
        if (state.description === undefined || this.#storage === undefined)
          throw new Error("Missing sealed description");
        const description = await this.#storage.load(state.description);
        if (
          !implementationResultContract(
            grant.issueNumber,
            this.#credentials,
          ).validateItem(description, undefined).ok
        ) {
          throw new Error("Stored description violates the PR contract");
        }
        await this.#revalidate(grant);
        pr = (
          await this.#api.pulls.create({
            ...this.#repo,
            head: this.#branch,
            base: grant.baseBranch,
            draft: true,
            title: description.prTitle,
            body: `${description.prBody}\n\n<!-- agent-implementation-pr v=1 trigger=issue-comment:${grant.triggerCommentId} -->`,
          })
        ).data;
      } catch (error) {
        if (
          error instanceof IssueImplementationAuthorizationError ||
          error instanceof ImplementationGitError
        ) {
          throw error;
        }
        throw new ImplementationPublicationError(
          "PR_PUBLICATION_FAILED",
          "Draft PR publication failed. The task branch was retained.",
        );
      }
    }
    if (
      !pr.draft ||
      pr.base.ref !== grant.baseBranch ||
      pr.head.ref !== this.#branch ||
      pr.head.sha !== state.head ||
      pr.head.repo?.id !== grant.repositoryId ||
      pr.base.repo.id !== grant.repositoryId
    )
      conflict(
        "The draft PR does not match the authorized repository and refs.",
      );
    if (state.status !== "published" || baseTip !== state.baseTip) {
      await this.#tracking({
        ...next,
        status: "published",
        prNumber: pr.number,
        errorCode: undefined,
        errorMessage: undefined,
      });
    }
    return this.#receipt("published", pr.html_url);
  }

  async useExistingBranch(): Promise<ImplementationPublicationReceipt> {
    if (this.#state.status === "no-change") return this.#receipt("no-change");
    if (
      this.#state.head === undefined ||
      (await this.#remoteHead()) !== this.#state.head
    ) {
      conflict("The recorded branch no longer matches its sealed commit.");
    }
    if (
      this.#state.grant.verb === "implement" &&
      this.#state.status !== "published"
    ) {
      await this.#tracking({
        ...this.#state,
        phase: "publish-branch",
        status: "published",
        errorCode: undefined,
        errorMessage: undefined,
      });
    }
    return this.#receipt("published");
  }

  async failCapture(): Promise<void> {
    if (this.#state.phase === "capture" && this.#state.status === "running") {
      await this.#tracking({ ...this.#state, status: "failed" });
    }
  }

  async failedReceipt(): Promise<ImplementationPublicationReceipt | undefined> {
    const head = this.#state.head;
    return head !== undefined && (await this.#remoteHead()) === head
      ? this.#receipt("failed")
      : undefined;
  }
}
