import { createHash } from "node:crypto";

import type {
  AgentResumeErrorCode,
  WorkflowCondition,
  WorkflowExecutionStatus,
  WorkflowNodeType,
  WorkflowScope,
  WorkflowTool,
} from "./workflow-schema";

export const WORKFLOW_PLAN_FORMAT = "workflow-plan@1" as const;

export type WorkflowPathType =
  | "null"
  | "boolean"
  | "number"
  | "string"
  | "array"
  | "object"
  | "unknown";

export interface CompiledResultReference {
  readonly raw: string;
  readonly nodeId: string;
  readonly outputName: string;
  readonly path: readonly (string | number)[];
  readonly contractId: string;
  readonly valueType: WorkflowPathType;
}

export interface CompiledResultReferenceList {
  readonly kind: "list";
  readonly items: readonly CompiledResultReference[];
}

export type CompiledInputBinding =
  | (CompiledResultReference & { readonly kind: "ref" })
  | CompiledResultReferenceList;

export type CompiledCondition =
  | {
      readonly operator: "all";
      readonly conditions: readonly CompiledCondition[];
    }
  | {
      readonly operator: "any";
      readonly conditions: readonly CompiledCondition[];
    }
  | { readonly operator: "not"; readonly condition: CompiledCondition }
  | {
      readonly operator: "nodeStatus";
      readonly nodeId: string;
      readonly equals?: WorkflowExecutionStatus;
      readonly in?: readonly WorkflowExecutionStatus[];
    }
  | {
      readonly operator: "equals";
      readonly ref: CompiledResultReference;
      readonly value: unknown;
    }
  | {
      readonly operator: "notEquals";
      readonly ref: CompiledResultReference;
      readonly value: unknown;
    }
  | {
      readonly operator: "contains";
      readonly ref: CompiledResultReference;
      readonly value: unknown;
    }
  | {
      readonly operator: "exists";
      readonly ref: CompiledResultReference;
      readonly value: boolean;
    };

export interface WorkflowOutputPlan {
  readonly name: string;
  readonly contractId: string;
  readonly canonical: boolean;
  readonly derivedFrom?: string;
  readonly rootType: WorkflowPathType;
  readonly pathTypes: Readonly<Record<string, WorkflowPathType>>;
}

interface WorkflowNodePlanBase {
  readonly id: string;
  readonly type: WorkflowNodeType;
  readonly outputs: Readonly<Record<string, WorkflowOutputPlan>>;
  readonly dependencies: readonly string[];
  readonly when?: CompiledCondition;
}

export interface WorkflowAgentNodePlan extends WorkflowNodePlanBase {
  readonly type: "agent";
  readonly agent: {
    readonly agentName: string;
    readonly prompt: { readonly id: string; readonly path: string };
    readonly resume?: {
      readonly maxResumes: 0 | 1;
      readonly prompts: Readonly<
        Partial<
          Record<
            AgentResumeErrorCode,
            { readonly id: string; readonly path: string }
          >
        >
      >;
    };
    readonly modelRole: "main" | "subagent";
    readonly skills: readonly { readonly id: string; readonly path: string }[];
    readonly context: {
      readonly scopes: readonly WorkflowScope[];
      readonly results: readonly CompiledResultReference[];
    };
    readonly tools: readonly WorkflowTool[];
    readonly sandbox: "read-only" | "workspace-write";
  };
}

export interface WorkflowReduceNodePlan extends WorkflowNodePlanBase {
  readonly type: "reduce";
  readonly reduce: {
    readonly handler: string;
    readonly inputs: Readonly<Record<string, CompiledInputBinding>>;
  };
}

export interface WorkflowPublishNodePlan extends WorkflowNodePlanBase {
  readonly type: "publish";
  readonly publish: {
    readonly handler: string;
    readonly input: CompiledResultReference;
  };
}

export type WorkflowNodePlan =
  | WorkflowAgentNodePlan
  | WorkflowReduceNodePlan
  | WorkflowPublishNodePlan;

export interface WorkflowPublicationPlan {
  readonly nodeId: string;
  readonly handler: string;
  readonly acceptedContract: string;
  readonly outputContract: string;
  readonly outputName: string;
  readonly requiredScopes: readonly WorkflowScope[];
  readonly freshness:
    | "pull-request-if-present"
    | "pull-request-required"
    | "issue-implementation";
}

export interface WorkflowPlanLimits {
  readonly maxNodes: number;
  readonly maxEdges: number;
  readonly maxOutputsPerNode: number;
  readonly maxContextBytes: number;
  readonly workflowTimeoutSeconds: number;
}

export interface WorkflowPlan {
  readonly format: typeof WORKFLOW_PLAN_FORMAT;
  readonly schemaVersion: 2;
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly runtime: "linux-bubblewrap";
  readonly scope: readonly WorkflowScope[];
  readonly snapshotPolicy: "once";
  readonly execution: {
    readonly mode: "serial-topological";
    readonly order: "declaration";
    readonly failFast: true;
  };
  readonly nodes: readonly WorkflowNodePlan[];
  readonly evaluationOrder: readonly string[];
  readonly publications: readonly WorkflowPublicationPlan[];
  readonly limits: WorkflowPlanLimits;
  readonly digest: string;
}

function canonicalize(value: unknown, ancestors = new Set<object>()): unknown {
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    throw new Error("Workflow plans must contain only JSON values");
  }
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error("Workflow plans must contain only finite JSON numbers");
    }
    return value;
  }
  if (ancestors.has(value)) {
    throw new Error("Workflow plans must not contain cycles");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => canonicalize(entry, ancestors));
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("Workflow plans must contain only plain JSON objects");
    }
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).sort()) {
      Object.defineProperty(result, key, {
        value: canonicalize((value as Record<string, unknown>)[key], ancestors),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalWorkflowPlanJson(value: unknown): string {
  const json = JSON.stringify(canonicalize(value));
  if (typeof json !== "string") {
    throw new Error("Workflow plans must serialize to a JSON string");
  }
  return json;
}

export function computeWorkflowPlanDigest(
  plan: Omit<WorkflowPlan, "digest">,
): string {
  return `sha256:${createHash("sha256")
    .update(canonicalWorkflowPlanJson(plan), "utf8")
    .digest("hex")}`;
}

export function deepFreezeWorkflowPlan<T>(
  value: T,
  seen = new Set<object>(),
): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreezeWorkflowPlan(nested, seen);
  }
  Object.freeze(value);
  return value;
}

function cloneFrozenJson<T>(value: T, seen = new Map<object, unknown>()): T {
  if (value === null || typeof value !== "object") return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing as T;
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    seen.set(value, result);
    for (const entry of value) result.push(cloneFrozenJson(entry, seen));
    return Object.freeze(result) as T;
  }
  const result = Object.create(null) as Record<string, unknown>;
  seen.set(value, result);
  for (const key of Object.keys(value)) {
    Object.defineProperty(result, key, {
      value: cloneFrozenJson((value as Record<string, unknown>)[key], seen),
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(result) as T;
}

export function freezeWorkflowPathTypes(
  values: Readonly<Record<string, WorkflowPathType>>,
): Readonly<Record<string, WorkflowPathType>> {
  const result = Object.create(null) as Record<string, WorkflowPathType>;
  for (const key of Object.keys(values).sort()) {
    Object.defineProperty(result, key, {
      value: values[key],
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(result);
}

export function finalizeWorkflowPlan(
  plan: Omit<WorkflowPlan, "digest">,
): WorkflowPlan {
  const finalized: WorkflowPlan = {
    ...plan,
    digest: computeWorkflowPlanDigest(plan),
  };
  return deepFreezeWorkflowPlan(finalized);
}

export function isCompiledResultReference(
  binding: CompiledInputBinding,
): binding is CompiledResultReference & { readonly kind: "ref" } {
  return binding.kind === "ref";
}

export function conditionResultReferences(
  condition: CompiledCondition,
  references: CompiledResultReference[] = [],
): readonly CompiledResultReference[] {
  switch (condition.operator) {
    case "all":
    case "any":
      for (const child of condition.conditions) {
        conditionResultReferences(child, references);
      }
      break;
    case "not":
      conditionResultReferences(condition.condition, references);
      break;
    case "nodeStatus":
      break;
    default:
      references.push(condition.ref);
      break;
  }
  return references;
}

export function conditionNodeStatuses(
  condition: CompiledCondition,
  nodeIds: string[] = [],
): readonly string[] {
  switch (condition.operator) {
    case "all":
    case "any":
      for (const child of condition.conditions) {
        conditionNodeStatuses(child, nodeIds);
      }
      break;
    case "not":
      conditionNodeStatuses(condition.condition, nodeIds);
      break;
    case "nodeStatus":
      nodeIds.push(condition.nodeId);
      break;
    default:
      break;
  }
  return nodeIds;
}

export function conditionFromDsl(
  condition: WorkflowCondition,
  resolveReference: (raw: string) => CompiledResultReference,
): CompiledCondition {
  if ("all" in condition) {
    return Object.freeze({
      operator: "all" as const,
      conditions: Object.freeze(
        condition.all.map((child) => conditionFromDsl(child, resolveReference)),
      ),
    });
  }
  if ("any" in condition) {
    return Object.freeze({
      operator: "any" as const,
      conditions: Object.freeze(
        condition.any.map((child) => conditionFromDsl(child, resolveReference)),
      ),
    });
  }
  if ("not" in condition) {
    return Object.freeze({
      operator: "not" as const,
      condition: conditionFromDsl(condition.not, resolveReference),
    });
  }
  if ("nodeStatus" in condition) {
    const status = condition.nodeStatus;
    return Object.freeze({
      operator: "nodeStatus" as const,
      nodeId: status.node,
      ...(status.equals === undefined ? {} : { equals: status.equals }),
      ...(status.in === undefined ? {} : { in: Object.freeze([...status.in]) }),
    });
  }
  if ("equals" in condition) {
    return Object.freeze({
      operator: "equals" as const,
      ref: resolveReference(condition.ref),
      value: cloneFrozenJson(condition.equals),
    });
  }
  if ("notEquals" in condition) {
    return Object.freeze({
      operator: "notEquals" as const,
      ref: resolveReference(condition.ref),
      value: cloneFrozenJson(condition.notEquals),
    });
  }
  if ("contains" in condition) {
    return Object.freeze({
      operator: "contains" as const,
      ref: resolveReference(condition.ref),
      value: cloneFrozenJson(condition.contains),
    });
  }
  return Object.freeze({
    operator: "exists" as const,
    ref: resolveReference(condition.ref),
    value: condition.exists,
  });
}
