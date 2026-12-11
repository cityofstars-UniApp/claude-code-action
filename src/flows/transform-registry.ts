import {
  WORKFLOW_REGISTRY,
  type WorkflowHandlerRegistration,
} from "./registry";
import {
  compileReviewReport,
  normalizeReviewCandidates,
} from "./review-transforms";
import {
  NORMALIZED_CANDIDATES_CONTRACT_ID,
  REVIEW_NORMALIZER_HANDLER_ID,
  REVIEW_REPORT_COMPILER_HANDLER_ID,
  ReviewTransformError,
  type ReviewTransformContext,
} from "./review-transform-contracts";
import {
  REVIEW_CANDIDATES_CONTRACT_ID,
  REVIEW_JUDGE_REPORT_CONTRACT_ID,
} from "./review-stage-contracts";
import { PR_REVIEW_REPORT_CONTRACT_ID } from "../mcp/result-contracts";

export interface TransformHandler<TInput = unknown, TOutput = unknown>
  extends WorkflowHandlerRegistration {
  execute(
    input: TInput,
    context: ReviewTransformContext,
  ): TOutput | Promise<TOutput>;
}

export interface TransformRegistryOptions {
  readonly handlers?: readonly TransformHandler<unknown, unknown>[];
  readonly workflowHandlers?: readonly WorkflowHandlerRegistration[];
}

function contractMapEqual(
  left: Readonly<Record<string, string | readonly string[]>>,
  right: Readonly<Record<string, string | readonly string[]>>,
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.join("\0") !== rightKeys.join("\0")) return false;
  return leftKeys.every((key) => {
    const leftValue = left[key];
    const rightValue = right[key];
    if (leftValue === undefined || rightValue === undefined) return false;
    if (typeof leftValue === "string" || typeof rightValue === "string")
      return leftValue === rightValue;
    return leftValue.join("\0") === rightValue.join("\0");
  });
}

function registryError(path: string, message: string): never {
  throw new ReviewTransformError(
    "TRANSFORM_INPUT_CONTRACT_MISMATCH",
    path,
    message,
  );
}

export class TransformRegistry {
  readonly #handlers: ReadonlyMap<string, TransformHandler<unknown, unknown>>;

  constructor(options: TransformRegistryOptions = {}) {
    const handlers = options.handlers ?? DEFAULT_TRANSFORM_HANDLERS;
    const workflowHandlers =
      options.workflowHandlers ?? WORKFLOW_REGISTRY.handlers;
    const registered = new Map(
      workflowHandlers.map((handler) => [handler.id, handler]),
    );
    const contractIds = new Set(
      WORKFLOW_REGISTRY.contracts.map((contract) => contract.id),
    );
    const implementations = new Map<
      string,
      TransformHandler<unknown, unknown>
    >();
    for (const handler of handlers) {
      if (implementations.has(handler.id)) {
        registryError("handler", "A transform handler is registered twice.");
      }
      const expected = registered.get(handler.id);
      if (expected === undefined) {
        registryError("handler", "A transform handler is not supported.");
      }
      if (
        handler.outputContract !== expected.outputContract ||
        !contractMapEqual(handler.inputContracts, expected.inputContracts)
      ) {
        registryError(
          "contract",
          "A transform handler contract does not match its compile registration.",
        );
      }
      if (
        !contractIds.has(handler.outputContract) ||
        Object.values(handler.inputContracts).some((contract) =>
          (Array.isArray(contract) ? contract : [contract]).some(
            (contractId) => !contractIds.has(contractId),
          ),
        )
      ) {
        registryError(
          "contract",
          "A transform handler references an unknown contract.",
        );
      }
      implementations.set(handler.id, handler);
    }
    this.#handlers = implementations;
  }

  has(handlerId: string): boolean {
    return this.#handlers.has(handlerId);
  }

  get(handlerId: string): TransformHandler<unknown, unknown> {
    const handler = this.#handlers.get(handlerId);
    if (handler === undefined) {
      registryError(
        "handler",
        "The requested transform handler is unsupported.",
      );
    }
    return handler;
  }

  async execute(
    handlerId: string,
    input: unknown,
    context: ReviewTransformContext,
  ): Promise<unknown> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      registryError("input", "A transform handler input must be an object.");
    }
    return await this.get(handlerId).execute(input, context);
  }
}

const reviewNormalizerHandler: TransformHandler = Object.freeze({
  id: REVIEW_NORMALIZER_HANDLER_ID,
  inputContracts: Object.freeze({
    candidates: Object.freeze([REVIEW_CANDIDATES_CONTRACT_ID]),
  }),
  outputContract: NORMALIZED_CANDIDATES_CONTRACT_ID,
  execute(input: unknown, context: ReviewTransformContext) {
    return normalizeReviewCandidates(input, context);
  },
});

const reviewReportCompilerHandler: TransformHandler = Object.freeze({
  id: REVIEW_REPORT_COMPILER_HANDLER_ID,
  inputContracts: Object.freeze({
    report: REVIEW_JUDGE_REPORT_CONTRACT_ID,
    candidates: NORMALIZED_CANDIDATES_CONTRACT_ID,
  }),
  outputContract: PR_REVIEW_REPORT_CONTRACT_ID,
  execute(input: unknown, context: ReviewTransformContext) {
    return compileReviewReport(input, context);
  },
});

export const DEFAULT_TRANSFORM_HANDLERS: readonly TransformHandler[] =
  Object.freeze([reviewNormalizerHandler, reviewReportCompilerHandler]);

export const TRANSFORM_REGISTRY = new TransformRegistry();
