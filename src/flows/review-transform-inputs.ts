import { NodeResultStore, NodeResultStoreError } from "./node-result-store";
import { nodeIdSchema, outputNameSchema } from "./node-meta";
import {
  ReviewTransformError,
  type ResolvedReviewCandidateInput,
  type ResolvedTransformResult,
  type ReviewSpecialistBinding,
} from "./review-transform-contracts";
import {
  REVIEW_CANDIDATES_CONTRACT_ID,
  REVIEW_SPECIALIST_ROLES,
  type ReviewCandidatesResult,
} from "./review-stage-contracts";
import { wholeResultRefSchema } from "./workflow-schema";

interface ParsedResultReference {
  readonly nodeId: string;
  readonly outputName: string;
}

function parseResultReference(ref: string): ParsedResultReference {
  if (!wholeResultRefSchema.safeParse(ref).success) {
    throw new ReviewTransformError(
      "TRANSFORM_INPUT_CONTRACT_MISMATCH",
      "ref",
      "A transform input must be one whole named result reference.",
    );
  }
  const parts = ref.split(".");
  const nodeId = nodeIdSchema.safeParse(parts[1]);
  const outputName = outputNameSchema.safeParse(parts[2]);
  if (!nodeId.success || !outputName.success) {
    throw new ReviewTransformError(
      "TRANSFORM_INPUT_CONTRACT_MISMATCH",
      "ref",
      "A transform result reference contains an invalid node or output name.",
    );
  }
  return Object.freeze({ nodeId: nodeId.data, outputName: outputName.data });
}

function unavailable(path: string): never {
  throw new ReviewTransformError(
    "TRANSFORM_INPUT_UNAVAILABLE",
    path,
    "A transform input result is unavailable.",
  );
}

export async function resolveTransformResult(
  store: NodeResultStore,
  ref: string,
  expectedContract: string,
): Promise<ResolvedTransformResult> {
  const reference = parseResultReference(ref);
  let result;
  try {
    result = await store.readResult(reference.nodeId);
  } catch (error) {
    if (error instanceof NodeResultStoreError) unavailable("input");
    throw error;
  }

  const base = {
    ref,
    nodeId: reference.nodeId,
    nodeType: result.meta.nodeType,
    outputName: reference.outputName,
    contractId: expectedContract,
  } as const;
  if (result.status === "skipped") {
    return Object.freeze({ ...base, status: "skipped" as const, value: null });
  }
  if (result.status !== "succeeded") unavailable("status");

  if (!Object.hasOwn(result.outputs, reference.outputName)) {
    throw new ReviewTransformError(
      "TRANSFORM_INVARIANT_VIOLATION",
      "output",
      "A succeeded transform input is missing its declared output.",
    );
  }
  const output = result.outputs[reference.outputName]!;
  if (output.contract !== expectedContract) {
    throw new ReviewTransformError(
      "TRANSFORM_INPUT_CONTRACT_MISMATCH",
      "contract",
      "A transform input output has an unexpected contract.",
    );
  }
  let value: unknown;
  try {
    value = await result.readOutput(reference.outputName);
  } catch (error) {
    if (error instanceof NodeResultStoreError) {
      throw new ReviewTransformError(
        "TRANSFORM_INVARIANT_VIOLATION",
        "output",
        "A succeeded transform input output could not be read as valid JSON.",
      );
    }
    throw error;
  }
  return Object.freeze({
    ...base,
    contractId: output.contract,
    status: "succeeded" as const,
    value,
  });
}

export async function resolveReviewCandidateInputs(
  store: NodeResultStore,
  bindings: readonly ReviewSpecialistBinding[],
): Promise<readonly ResolvedReviewCandidateInput[]> {
  if (bindings.length === 0) {
    throw new ReviewTransformError(
      "TRANSFORM_INPUT_CONTRACT_MISMATCH",
      "candidates",
      "The review Normalizer requires at least one specialist binding.",
    );
  }
  const roles = new Set<string>();
  const nodeIds = new Set<string>();
  const refs = new Set<string>();
  const resolved: ResolvedReviewCandidateInput[] = [];
  for (const binding of bindings) {
    if (
      !REVIEW_SPECIALIST_ROLES.includes(binding.role) ||
      (binding.selected !== undefined && typeof binding.selected !== "boolean")
    ) {
      throw new ReviewTransformError(
        "TRANSFORM_INPUT_CONTRACT_MISMATCH",
        "candidates",
        "A specialist binding is invalid.",
      );
    }
    const reference = parseResultReference(binding.ref);
    if (
      roles.has(binding.role) ||
      nodeIds.has(reference.nodeId) ||
      refs.has(binding.ref)
    ) {
      throw new ReviewTransformError(
        "TRANSFORM_INVARIANT_VIOLATION",
        "candidates",
        "Specialist result bindings must use unique roles, nodes, and references.",
      );
    }
    roles.add(binding.role);
    nodeIds.add(reference.nodeId);
    refs.add(binding.ref);
    if (binding.selected === false) {
      resolved.push(
        Object.freeze({
          ref: binding.ref,
          role: binding.role,
          nodeId: reference.nodeId,
          nodeType: "agent" as const,
          outputName: reference.outputName,
          contractId: REVIEW_CANDIDATES_CONTRACT_ID,
          status: "skipped" as const,
          value: null,
        }) satisfies ResolvedReviewCandidateInput,
      );
      continue;
    }
    const input = await resolveTransformResult(
      store,
      binding.ref,
      REVIEW_CANDIDATES_CONTRACT_ID,
    );
    if (input.nodeType !== "agent") {
      throw new ReviewTransformError(
        "TRANSFORM_INVARIANT_VIOLATION",
        "nodeType",
        "A specialist candidate input must come from an agent node.",
      );
    }
    resolved.push(
      Object.freeze({
        ...input,
        role: binding.role,
        value: input.value as ReviewCandidatesResult | null,
      }) satisfies ResolvedReviewCandidateInput,
    );
  }
  return Object.freeze(resolved);
}
