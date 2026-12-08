import type { Octokit } from "@octokit/rest";

import {
  isPullRequestReviewCommentEvent,
  type ParsedGitHubContext,
} from "../github/context";
import {
  publishPrReviewResult,
  revalidatePrAgentReview,
  type PrAgentReviewPublicationResult,
  type PrAgentReviewSnapshot,
  type PrAgentReviewSourceSnapshot,
} from "../github/pr-agent-review";
import {
  COMMENT_REPLY_CONTRACT_ID,
  PR_REVIEW_REPORT_CONTRACT_ID,
  commentReplyContract,
  prReviewReportContract,
  type CommentReplyResult,
  type PrReviewReportItem,
  type PrReviewReportResult,
  type PrReviewValidationContext,
  type ResultContract,
  type ResultContractDescriptor,
  type ResultItemKindDescriptor,
} from "../mcp/result-contracts";
import type { ResultDraftLike } from "../mcp/result-broker";
import {
  ResultDraft,
  type FinalizedResult,
  type ResultDraftEntry,
  type ResultDraftLimits,
  type SubmitResultInput,
  type SubmitResultReceipt,
  type UpdateResultInput,
  type UpdateResultReceipt,
} from "../mcp/result-draft";
import { buildReviewDiffContext } from "./review-diff-context";
import { FLOW_IDS, type FlowId, type FlowScope } from "./schema";

export const OUTPUT_CONTRACT_IDS = Object.freeze([
  COMMENT_REPLY_CONTRACT_ID,
  PR_REVIEW_REPORT_CONTRACT_ID,
] as const);
export type OutputContractId = (typeof OUTPUT_CONTRACT_IDS)[number];

export const PUBLISH_IDS = Object.freeze([
  "github-reply",
  "github-pr-review",
] as const);
export type PublishId = (typeof PUBLISH_IDS)[number];

export type ResultSourceKind = "mention" | "review";
export type ResultSnapshotRequirement = "optional" | "required";
export type ResultFreshnessRequirement =
  | "pull-request-if-present"
  | "pull-request-required";
export type ResultPublicationKind = "comment-reply" | "pr-review-report";

export interface ResultPublicationCapabilities {
  readonly resultMcp: "required";
  readonly sourceKind: ResultSourceKind;
  readonly requiredScopes: readonly FlowScope[];
  readonly snapshot: ResultSnapshotRequirement;
  readonly freshness: ResultFreshnessRequirement;
  readonly publicationKind: ResultPublicationKind;
}

export interface OutputContractDescriptor {
  readonly id: OutputContractId;
  readonly itemKinds: readonly ResultItemKindDescriptor[];
  readonly wholeRule: string;
  readonly description: string;
}

export interface PublisherDescriptor {
  readonly id: PublishId;
  readonly targetKinds: readonly string[];
  readonly description: string;
}

export interface PublisherPlan extends PublisherDescriptor {
  readonly acceptedContract: OutputContractId;
  readonly capabilities: ResultPublicationCapabilities;
}

export interface ResultDraftContextInput {
  readonly reviewSnapshot?: PrAgentReviewSnapshot;
}

export interface ResultDraftHandle extends ResultDraftLike {
  readonly contractId: string;
  finalize(): Promise<FinalizedResult<unknown, unknown>>;
}

export interface ResultPublicationOutcome {
  readonly status: "published" | "skipped-stale";
  readonly message: string;
}

export interface ResultPublicationAdapterInput<TResult> {
  readonly octokit: Octokit;
  readonly context: ParsedGitHubContext;
  readonly finalized: FinalizedResult<unknown, TResult>;
  readonly sourceSnapshot?: PrAgentReviewSourceSnapshot;
  readonly reviewSnapshot?: PrAgentReviewSnapshot;
  readonly signal: AbortSignal;
}

export type ResultPublicationAdapter<TResult> = (
  input: ResultPublicationAdapterInput<TResult>,
) => Promise<ResultPublicationOutcome>;

export interface ResultPublicationMessages {
  readonly published: string;
  readonly skippedStale: string;
}

export interface ResultPublicationRegistration {
  readonly flowIds: readonly FlowId[];
  readonly outputId: OutputContractId;
  readonly publishId: PublishId;
  readonly output: OutputContractDescriptor;
  readonly publisher: PublisherPlan;
  readonly publicationMessages: ResultPublicationMessages;
  createDraft(
    input: ResultDraftContextInput,
    options?: {
      readonly limits?: Partial<ResultDraftLimits>;
      readonly resultIdFactory?: (sequence: number) => string;
    },
  ): ResultDraftHandle;
  publish(
    input: Omit<ResultPublicationAdapterInput<unknown>, "finalized"> & {
      readonly finalized: FinalizedResult<unknown, unknown>;
    },
  ): Promise<ResultPublicationOutcome>;
}

export interface ResultPublicationPlanReference {
  readonly flowId: FlowId;
  readonly output: OutputContractDescriptor;
  readonly publish: PublisherPlan;
}

export interface DraftExecutionContext {
  readonly itemContext: unknown;
  readonly resultContext: unknown;
}

interface RegistrationDefinition<TItem, TResult, TItemContext, TResultContext> {
  readonly flowIds: readonly FlowId[];
  readonly outputId: OutputContractId;
  readonly publishId: PublishId;
  readonly output: OutputContractDescriptor;
  readonly publish: PublisherPlan;
  readonly publicationMessages: ResultPublicationMessages;
  readonly contract: ResultContract<
    TItem,
    TResult,
    TItemContext,
    TResultContext
  >;
  createContext(input: ResultDraftContextInput): DraftExecutionContext & {
    readonly itemContext: TItemContext;
    readonly resultContext: TResultContext;
  };
  readonly adapter: ResultPublicationAdapter<TResult>;
}

export class ResultPublicationResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResultPublicationResolutionError";
  }
}

function outputDescriptorFor(
  id: OutputContractId,
  descriptor: ResultContractDescriptor,
): OutputContractDescriptor {
  if (descriptor.id !== id) {
    throw new ResultPublicationResolutionError(
      `Result contract ${id} descriptor ID mismatch: ${descriptor.id}`,
    );
  }
  const output: OutputContractDescriptor = {
    id,
    itemKinds: descriptor.itemKinds,
    wholeRule: descriptor.wholeRule,
    description: descriptor.description,
  };
  return Object.freeze(output);
}

function publisherPlan(
  id: PublishId,
  acceptedContract: OutputContractId,
  targetKinds: readonly string[],
  description: string,
  capabilities: ResultPublicationCapabilities,
): PublisherPlan {
  const publisher: PublisherPlan = {
    id,
    acceptedContract,
    targetKinds: Object.freeze([...targetKinds]),
    description,
    capabilities: Object.freeze({
      ...capabilities,
      requiredScopes: Object.freeze([...capabilities.requiredScopes]),
    }),
  };
  return Object.freeze(publisher);
}

function defineResultPublication<TItem, TResult, TItemContext, TResultContext>(
  definition: RegistrationDefinition<
    TItem,
    TResult,
    TItemContext,
    TResultContext
  >,
): ResultPublicationRegistration {
  if (definition.outputId !== definition.contract.id) {
    throw new ResultPublicationResolutionError(
      `Output ${definition.outputId} does not match contract ${definition.contract.id}`,
    );
  }

  const registration: ResultPublicationRegistration = {
    flowIds: Object.freeze([...definition.flowIds]),
    outputId: definition.outputId,
    publishId: definition.publishId,
    output: definition.output,
    publisher: definition.publish,
    publicationMessages: Object.freeze({ ...definition.publicationMessages }),
    createDraft(input, options = {}) {
      const contexts = definition.createContext(input);
      const draft = new ResultDraft({
        contract: definition.contract,
        itemContext: contexts.itemContext,
        resultContext: contexts.resultContext,
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        ...(options.resultIdFactory === undefined
          ? {}
          : { resultIdFactory: options.resultIdFactory }),
      });
      return Object.freeze({
        contractId: draft.contractId,
        submitResult(input: SubmitResultInput): SubmitResultReceipt {
          return draft.submitResult(input);
        },
        updateResult(input: UpdateResultInput): UpdateResultReceipt {
          return draft.updateResult(input);
        },
        finalize: async () => {
          const finalized = await draft.finalize();
          return Object.freeze({
            contractId: finalized.contractId,
            entries: finalized.entries as readonly ResultDraftEntry<unknown>[],
            value: finalized.value as unknown,
          });
        },
      });
    },
    async publish(input) {
      if (input.finalized.contractId !== definition.outputId) {
        throw new ResultPublicationResolutionError(
          `Finalized contract ${input.finalized.contractId} does not match ${definition.outputId}`,
        );
      }
      return definition.adapter({
        ...input,
        finalized: input.finalized as FinalizedResult<unknown, TResult>,
      });
    },
  };
  return Object.freeze(registration);
}

function publicationOutcome(
  publication: PrAgentReviewPublicationResult,
  signal: AbortSignal,
): ResultPublicationOutcome {
  if (publication.status === "published") {
    return Object.freeze({
      status: "published" as const,
      message: publication.message,
    });
  }
  if (publication.status === "stale") {
    return Object.freeze({
      status: "skipped-stale" as const,
      message: publication.message,
    });
  }
  if (publication.status === "aborted") signal.throwIfAborted();
  throw new ResultPublicationResolutionError(publication.message);
}

async function publishCommentReply(
  input: ResultPublicationAdapterInput<CommentReplyResult>,
): Promise<ResultPublicationOutcome> {
  if (input.sourceSnapshot) {
    try {
      await revalidatePrAgentReview(
        input.octokit,
        input.sourceSnapshot,
        input.signal,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/changed|no longer open|stale/i.test(message)) {
        return Object.freeze({
          status: "skipped-stale" as const,
          message: "The source snapshot changed and publication was skipped.",
        });
      }
      throw error;
    }
  }

  const owner = input.context.repository.owner;
  const repo = input.context.repository.repo;
  if (isPullRequestReviewCommentEvent(input.context)) {
    if (!input.context.isPR) {
      throw new ResultPublicationResolutionError(
        "Inline comment target is not a pull request",
      );
    }
    await input.octokit.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: input.context.entityNumber,
      comment_id: input.context.payload.comment.id,
      body: input.finalized.value.reply.body,
      request: { signal: input.signal },
    });
    return Object.freeze({
      status: "published" as const,
      message: "Published one validated comment reply.",
    });
  }

  await input.octokit.issues.createComment({
    owner,
    repo,
    issue_number: input.context.entityNumber,
    body: input.finalized.value.reply.body,
    request: { signal: input.signal },
  });
  return Object.freeze({
    status: "published" as const,
    message: "Published one validated comment reply.",
  });
}

async function publishReviewReport(
  input: ResultPublicationAdapterInput<PrReviewReportResult>,
): Promise<ResultPublicationOutcome> {
  if (input.reviewSnapshot === undefined) {
    throw new ResultPublicationResolutionError(
      "PR review publication requires a review snapshot",
    );
  }
  const publication = await publishPrReviewResult(
    input.octokit,
    input.reviewSnapshot,
    input.finalized,
    input.signal,
  );
  return publicationOutcome(publication, input.signal);
}

const COMMENT_CAPABILITIES: ResultPublicationCapabilities = Object.freeze({
  resultMcp: "required",
  sourceKind: "mention",
  requiredScopes: Object.freeze(["head"] as const),
  snapshot: "optional",
  freshness: "pull-request-if-present",
  publicationKind: "comment-reply",
});

const PR_REVIEW_CAPABILITIES: ResultPublicationCapabilities = Object.freeze({
  resultMcp: "required",
  sourceKind: "review",
  requiredScopes: Object.freeze(["head", "diff"] as const),
  snapshot: "required",
  freshness: "pull-request-required",
  publicationKind: "pr-review-report",
});

const COMMENT_REPLY_REGISTRATION = defineResultPublication({
  flowIds: ["comment"],
  outputId: COMMENT_REPLY_CONTRACT_ID,
  publishId: "github-reply",
  output: outputDescriptorFor(
    COMMENT_REPLY_CONTRACT_ID,
    commentReplyContract.descriptor,
  ),
  publish: publisherPlan(
    "github-reply",
    COMMENT_REPLY_CONTRACT_ID,
    ["issue-conversation", "pull-request-conversation", "review-thread"],
    "Publishes a validated reply to the host-bound original GitHub conversation.",
    COMMENT_CAPABILITIES,
  ),
  publicationMessages: {
    published: "Published one validated comment reply.",
    skippedStale: "The source snapshot changed and publication was skipped.",
  },
  contract: commentReplyContract,
  createContext() {
    return { itemContext: undefined, resultContext: undefined };
  },
  adapter: publishCommentReply,
});

const PR_REVIEW_REPORT_REGISTRATION = defineResultPublication<
  PrReviewReportItem,
  PrReviewReportResult,
  PrReviewValidationContext,
  PrReviewValidationContext
>({
  flowIds: ["pr-review", "pr-review-multi"],
  outputId: PR_REVIEW_REPORT_CONTRACT_ID,
  publishId: "github-pr-review",
  output: outputDescriptorFor(
    PR_REVIEW_REPORT_CONTRACT_ID,
    prReviewReportContract.descriptor,
  ),
  publish: publisherPlan(
    "github-pr-review",
    PR_REVIEW_REPORT_CONTRACT_ID,
    ["pull-request-review"],
    "Publishes one freshness-checked COMMENT review with inline findings.",
    PR_REVIEW_CAPABILITIES,
  ),
  publicationMessages: {
    published: "Published one validated pull request review.",
    skippedStale: "The pull request changed and publication was skipped.",
  },
  contract: prReviewReportContract,
  createContext(input) {
    if (input.reviewSnapshot === undefined) {
      throw new ResultPublicationResolutionError(
        "PR review result context requires a review snapshot",
      );
    }
    const context = buildReviewDiffContext(input.reviewSnapshot.lineRanges);
    return { itemContext: context, resultContext: context };
  },
  adapter: publishReviewReport,
});

export const FLOW_RESULT_PUBLICATION_REGISTRATIONS: readonly ResultPublicationRegistration[] =
  Object.freeze([COMMENT_REPLY_REGISTRATION, PR_REVIEW_REPORT_REGISTRATION]);

export const OUTPUT_REGISTRATIONS = Object.freeze(
  FLOW_RESULT_PUBLICATION_REGISTRATIONS.map(
    (registration) => registration.output,
  ),
);

export const PUBLISH_REGISTRATIONS = Object.freeze(
  FLOW_RESULT_PUBLICATION_REGISTRATIONS.map(
    (registration) => registration.publisher,
  ),
);

function sameSerializable(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function registrationKey(
  flowId: FlowId,
  outputId: string,
  publishId: string,
): string {
  return `${flowId}\0${outputId}\0${publishId}`;
}

export function validateResultPublicationCatalog(
  registrations: readonly ResultPublicationRegistration[] = FLOW_RESULT_PUBLICATION_REGISTRATIONS,
): void {
  const pairs = new Set<string>();
  const flowPairs = new Set<string>();
  const coveredFlows = new Set<FlowId>();
  const registeredOutputIds = new Set<string>();
  const registeredPublishIds = new Set<string>();
  for (const registration of registrations) {
    if (registration.flowIds.length === 0) {
      throw new ResultPublicationResolutionError(
        `Result publication ${registration.outputId}/${registration.publishId} has no flow`,
      );
    }
    if (registration.output.id !== registration.outputId) {
      throw new ResultPublicationResolutionError(
        `Output descriptor ${registration.output.id} does not match ${registration.outputId}`,
      );
    }
    if (registration.publisher.id !== registration.publishId) {
      throw new ResultPublicationResolutionError(
        `Publisher descriptor ${registration.publisher.id} does not match ${registration.publishId}`,
      );
    }
    if (registration.publisher.acceptedContract !== registration.outputId) {
      throw new ResultPublicationResolutionError(
        `Publisher ${registration.publishId} accepts ${registration.publisher.acceptedContract}, not ${registration.outputId}`,
      );
    }
    if (!OUTPUT_CONTRACT_IDS.includes(registration.outputId)) {
      throw new ResultPublicationResolutionError(
        `Unknown output contract registration: ${registration.outputId}`,
      );
    }
    if (!PUBLISH_IDS.includes(registration.publishId)) {
      throw new ResultPublicationResolutionError(
        `Unknown publisher registration: ${registration.publishId}`,
      );
    }
    registeredOutputIds.add(registration.outputId);
    registeredPublishIds.add(registration.publishId);
    if (registration.publisher.capabilities.resultMcp !== "required") {
      throw new ResultPublicationResolutionError(
        `Result publication ${registration.publishId} must require Result MCP`,
      );
    }
    const pair = `${registration.outputId}\0${registration.publishId}`;
    if (pairs.has(pair)) {
      throw new ResultPublicationResolutionError(
        `Duplicate result publication pair: ${registration.outputId}/${registration.publishId}`,
      );
    }
    pairs.add(pair);
    for (const flowId of registration.flowIds) {
      if (!FLOW_IDS.includes(flowId)) {
        throw new ResultPublicationResolutionError(
          `Unknown result publication flow: ${flowId}`,
        );
      }
      coveredFlows.add(flowId);
      const flowKey = registrationKey(
        flowId,
        registration.outputId,
        registration.publishId,
      );
      if (flowPairs.has(flowKey)) {
        throw new ResultPublicationResolutionError(
          `Duplicate result publication pair for ${flowId}: ${registration.outputId}/${registration.publishId}`,
        );
      }
      flowPairs.add(flowKey);
    }
  }
  for (const outputId of OUTPUT_CONTRACT_IDS) {
    if (!registeredOutputIds.has(outputId)) {
      throw new ResultPublicationResolutionError(
        `Output contract ${outputId} has no result publication registration`,
      );
    }
  }
  for (const publishId of PUBLISH_IDS) {
    if (!registeredPublishIds.has(publishId)) {
      throw new ResultPublicationResolutionError(
        `Publisher ${publishId} has no result publication registration`,
      );
    }
  }
  for (const flowId of FLOW_IDS) {
    if (!coveredFlows.has(flowId)) {
      throw new ResultPublicationResolutionError(
        `Flow ${flowId} has no result publication registration`,
      );
    }
  }
}

validateResultPublicationCatalog();

export function findResultPublicationRegistration(
  flowId: FlowId,
  outputId: string,
  publishId: string,
  registrations: readonly ResultPublicationRegistration[] = FLOW_RESULT_PUBLICATION_REGISTRATIONS,
): ResultPublicationRegistration {
  const registration = registrations.find(
    (candidate) =>
      candidate.flowIds.includes(flowId) &&
      candidate.outputId === outputId &&
      candidate.publishId === publishId,
  );
  if (!registration) {
    throw new ResultPublicationResolutionError(
      `Flow ${flowId} does not accept result publication pair ${outputId}/${publishId}`,
    );
  }
  return registration;
}

export function createResultPublicationResolver(
  registrations: readonly ResultPublicationRegistration[],
): (plan: ResultPublicationPlanReference) => ResultPublicationRegistration {
  return (plan) => {
    const registration = findResultPublicationRegistration(
      plan.flowId,
      plan.output.id,
      plan.publish.id,
      registrations,
    );
    if (!sameSerializable(plan.output, registration.output)) {
      throw new ResultPublicationResolutionError(
        `Plan output ${plan.output.id} does not match its registration`,
      );
    }
    if (!sameSerializable(plan.publish, registration.publisher)) {
      throw new ResultPublicationResolutionError(
        `Plan publisher ${plan.publish.id} does not match its registration`,
      );
    }
    return registration;
  };
}

export const resolveResultPublicationPlan = createResultPublicationResolver(
  FLOW_RESULT_PUBLICATION_REGISTRATIONS,
);
