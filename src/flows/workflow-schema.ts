import { z } from "zod";

export const WORKFLOW_SCHEMA_VERSION = 2 as const;
export const WORKFLOW_RUNTIME = "linux-bubblewrap" as const;

export const WORKFLOW_SCOPES = ["head", "base", "diff", "worktree"] as const;
export type WorkflowScope = (typeof WORKFLOW_SCOPES)[number];

export const WORKFLOW_TOOLS = [
  "read",
  "glob",
  "grep",
  "write",
  "shell",
] as const;
export type WorkflowTool = (typeof WORKFLOW_TOOLS)[number];

export const WORKFLOW_EXECUTION_STATUSES = ["succeeded", "skipped"] as const;
export type WorkflowExecutionStatus =
  (typeof WORKFLOW_EXECUTION_STATUSES)[number];

export const WORKFLOW_NODE_TYPES = ["agent", "reduce", "publish"] as const;
export type WorkflowNodeType = (typeof WORKFLOW_NODE_TYPES)[number];

export const WORKFLOW_ERROR_CODES = [
  "WF_SCHEMA_INVALID",
  "WF_DUPLICATE_NODE_ID",
  "WF_NODE_PAYLOAD",
  "WF_CANONICAL_OUTPUT_INVALID",
  "WF_DERIVED_OUTPUT_INVALID",
  "WF_UNKNOWN_DEPENDENCY",
  "WF_SELF_DEPENDENCY",
  "WF_DEPENDENCY_CYCLE",
  "WF_UNKNOWN_RESULT_REF",
  "WF_UNKNOWN_OUTPUT",
  "WF_OUTPUT_PATH_INVALID",
  "WF_CONDITION_TYPE_MISMATCH",
  "WF_UNKNOWN_WORKFLOW",
  "WF_UNKNOWN_PROMPT",
  "WF_UNKNOWN_AGENT",
  "WF_UNKNOWN_SKILL",
  "WF_UNKNOWN_HANDLER",
  "WF_HANDLER_INVALID",
  "WF_UNSUPPORTED_RUNTIME",
  "WF_UNSUPPORTED_SCOPE",
  "WF_CONTRACT_NOT_REGISTERED",
  "WF_UNKNOWN_TOOL",
  "WF_UNSUPPORTED_MODEL_ROLE",
  "WF_ENVIRONMENT_INVALID",
  "WF_MOUNT_CONFLICT",
  "WF_PUBLISHER_INVALID",
  "WF_LIMIT_EXCEEDED",
] as const;
export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

const identifierPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const contractPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*@[1-9][0-9]*$/;
const outputNamePattern = /^(?!meta$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const resultRefPattern =
  /^results\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[A-Za-z_][A-Za-z0-9_-]*|\.[0-9]+)*$/;
const wholeResultRefPattern =
  /^results\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export const workflowIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(identifierPattern, "must be a lower-case identifier");
export const nodeIdSchema = z
  .string()
  .min(1)
  .max(96)
  .regex(identifierPattern, "must be a lower-case identifier");
export const resourceIdSchema = z
  .string()
  .min(1)
  .max(96)
  .regex(identifierPattern, "must be a lower-case identifier");
export const contractIdSchema = z
  .string()
  .min(3)
  .max(128)
  .regex(contractPattern, "must be a lower-case versioned contract ID");
export const handlerIdSchema = z
  .string()
  .min(3)
  .max(128)
  .regex(contractPattern, "must be a lower-case versioned handler ID");
export const outputNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(outputNamePattern, "must be a lower-case output name other than meta");
export const relativePathSchema = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      value !== ".." &&
      !value.startsWith("../") &&
      !value.includes("/../"),
    "must be a repository-relative path",
  );
export const workflowScopeSchema = z.enum(WORKFLOW_SCOPES);
export const workflowToolSchema = z.enum(WORKFLOW_TOOLS);
export const workflowExecutionStatusSchema = z.enum(
  WORKFLOW_EXECUTION_STATUSES,
);
export const resultRefSchema = z
  .string()
  .min(11)
  .max(320)
  .regex(resultRefPattern, "must be a valid result reference");
export const wholeResultRefSchema = z
  .string()
  .min(11)
  .max(192)
  .regex(wholeResultRefPattern, "must be a whole named-output reference");

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type WorkflowCondition =
  | { readonly all: readonly WorkflowCondition[] }
  | { readonly any: readonly WorkflowCondition[] }
  | { readonly not: WorkflowCondition }
  | {
      readonly nodeStatus: {
        readonly node: string;
        readonly equals?: WorkflowExecutionStatus;
        readonly in?: readonly WorkflowExecutionStatus[];
      };
    }
  | { readonly ref: string; readonly equals: JsonValue }
  | { readonly ref: string; readonly notEquals: JsonValue }
  | { readonly ref: string; readonly contains: JsonValue }
  | { readonly ref: string; readonly exists: boolean };

export const conditionSchema: z.ZodType<WorkflowCondition> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(conditionSchema).min(1) }).strict(),
    z.object({ any: z.array(conditionSchema).min(1) }).strict(),
    z.object({ not: conditionSchema }).strict(),
    z
      .object({
        nodeStatus: z
          .object({
            node: nodeIdSchema,
            equals: workflowExecutionStatusSchema.optional(),
            in: z.array(workflowExecutionStatusSchema).min(1).optional(),
          })
          .strict()
          .superRefine((value, context) => {
            if ((value.equals === undefined) === (value.in === undefined)) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                path: [],
                message: "nodeStatus requires exactly one of equals or in",
                params: { workflowCode: "WF_SCHEMA_INVALID" },
              });
            }
            if (
              value.in !== undefined &&
              new Set(value.in).size !== value.in.length
            ) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["in"],
                message: "nodeStatus.in entries must be unique",
                params: { workflowCode: "WF_SCHEMA_INVALID" },
              });
            }
          }),
      })
      .strict(),
    z.object({ ref: resultRefSchema, equals: jsonValueSchema }).strict(),
    z.object({ ref: resultRefSchema, notEquals: jsonValueSchema }).strict(),
    z.object({ ref: resultRefSchema, contains: jsonValueSchema }).strict(),
    z.object({ ref: resultRefSchema, exists: z.boolean() }).strict(),
  ]),
);

export const resultRefListSchema = z.array(resultRefSchema).min(1);
export const inputBindingSchema = z.union([
  resultRefSchema,
  resultRefListSchema,
]);

export const outputSpecSchema = z
  .object({
    contract: contractIdSchema,
    canonical: z.boolean(),
    derivedFrom: outputNameSchema.optional(),
  })
  .strict();

export const outputsSchema = z
  .record(outputNameSchema, outputSpecSchema)
  .refine(
    (outputs) => Object.keys(outputs).length >= 1,
    "a node must declare at least one output",
  );
export type WorkflowOutputs = z.infer<typeof outputsSchema>;

export const nodeMetaSchema = z
  .object({
    id: nodeIdSchema,
    type: z.enum(WORKFLOW_NODE_TYPES),
    when: conditionSchema.optional(),
    outputs: outputsSchema,
  })
  .strict();
export type WorkflowNodeMeta = z.infer<typeof nodeMetaSchema>;

export const agentContextSchema = z
  .object({
    scopes: z.array(workflowScopeSchema).min(1),
    results: z.array(wholeResultRefSchema).optional(),
  })
  .strict();
export type WorkflowAgentContext = z.infer<typeof agentContextSchema>;

export const AGENT_RESUME_ERROR_CODES = [
  "RESULT_MISSING",
  "RESULT_INVALID",
  "UNCOMMITTED_CHANGES",
] as const;
export type AgentResumeErrorCode = (typeof AGENT_RESUME_ERROR_CODES)[number];

const agentResumeSchema = z
  .object({
    maxResumes: z.union([z.literal(0), z.literal(1)]).default(1),
    prompts: z
      .record(z.enum(AGENT_RESUME_ERROR_CODES), resourceIdSchema)
      .refine((prompts) => Object.keys(prompts).length > 0, {
        message: "At least one resume prompt is required",
      }),
  })
  .strict();

export const agentPayloadSchema = z
  .object({
    agentName: resourceIdSchema,
    prompt: resourceIdSchema,
    resume: agentResumeSchema.optional(),
    modelRole: z.enum(["main", "subagent"]),
    skills: z.array(resourceIdSchema).optional(),
    context: agentContextSchema.optional(),
    tools: z.array(workflowToolSchema).min(1).optional(),
  })
  .strict();
export type WorkflowAgentPayload = z.infer<typeof agentPayloadSchema>;

export const reducePayloadSchema = z
  .object({
    handler: handlerIdSchema,
    inputs: z.record(z.string().min(1), inputBindingSchema),
  })
  .strict();
export type WorkflowReducePayload = z.infer<typeof reducePayloadSchema>;

export const publishPayloadSchema = z
  .object({
    handler: resourceIdSchema,
    input: resultRefSchema,
  })
  .strict();
export type WorkflowPublishPayload = z.infer<typeof publishPayloadSchema>;

const agentNodeSchema = z
  .object({
    meta: nodeMetaSchema,
    agent: agentPayloadSchema,
  })
  .strict();
const reduceNodeSchema = z
  .object({
    meta: nodeMetaSchema,
    reduce: reducePayloadSchema,
  })
  .strict();
const publishNodeSchema = z
  .object({
    meta: nodeMetaSchema,
    publish: publishPayloadSchema,
  })
  .strict();

export const workflowNodeSchema = z.union([
  agentNodeSchema,
  reduceNodeSchema,
  publishNodeSchema,
]);
export type WorkflowNode = z.infer<typeof workflowNodeSchema>;

export const workflowSettingsSchema = z
  .object({
    totalTimeoutSeconds: z.number().int().min(1),
    execution: z
      .object({
        mode: z.literal("serial-topological"),
        order: z.literal("declaration"),
      })
      .strict(),
    failFast: z.literal(true),
  })
  .strict();

export const WorkflowDslShape = z
  .object({
    schemaVersion: z.literal(WORKFLOW_SCHEMA_VERSION),
    workflow: workflowIdSchema,
    version: z.number().int().min(1),
    runtime: z.literal(WORKFLOW_RUNTIME),
    scope: z.array(workflowScopeSchema).min(1),
    settings: workflowSettingsSchema,
    nodes: z.array(workflowNodeSchema).min(1),
  })
  .strict();

export type WorkflowDsl = z.infer<typeof WorkflowDslShape>;

export interface WorkflowValidationIssue {
  readonly code: WorkflowErrorCode;
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export class WorkflowSchemaError extends Error {
  readonly code: WorkflowErrorCode;
  readonly issues: readonly WorkflowValidationIssue[];

  constructor(issues: readonly WorkflowValidationIssue[]) {
    const structured = Object.freeze(
      issues.map((issue) =>
        Object.freeze({ ...issue, path: Object.freeze([...issue.path]) }),
      ),
    );
    super(
      structured.map((issue) => issue.message).join("; ") || "Invalid workflow",
    );
    this.name = "WorkflowSchemaError";
    this.code = structured[0]?.code ?? "WF_SCHEMA_INVALID";
    this.issues = structured;
  }
}

function issueCode(issue: z.ZodIssue): WorkflowErrorCode {
  const candidate = (
    issue as z.ZodIssue & {
      readonly params?: Readonly<Record<string, unknown>>;
    }
  ).params?.["workflowCode"];
  return typeof candidate === "string" &&
    WORKFLOW_ERROR_CODES.includes(candidate as WorkflowErrorCode)
    ? (candidate as WorkflowErrorCode)
    : "WF_SCHEMA_INVALID";
}

function addIssue(
  context: z.RefinementCtx,
  code: WorkflowErrorCode,
  path: readonly (string | number)[],
  message: string,
): void {
  context.addIssue({
    code: z.ZodIssueCode.custom,
    path: [...path],
    message,
    params: { workflowCode: code },
  });
}

function payloadKeys(node: WorkflowNode): readonly WorkflowNodeType[] {
  const keys: WorkflowNodeType[] = [];
  if ("agent" in node) keys.push("agent");
  if ("reduce" in node) keys.push("reduce");
  if ("publish" in node) keys.push("publish");
  return keys;
}

function validateScopes(workflow: WorkflowDsl, context: z.RefinementCtx): void {
  if (new Set(workflow.scope).size !== workflow.scope.length) {
    addIssue(
      context,
      "WF_UNSUPPORTED_SCOPE",
      ["scope"],
      "scope entries must be unique",
    );
  }
  if (workflow.scope.includes("worktree")) {
    if (workflow.scope.length !== 1) {
      addIssue(
        context,
        "WF_UNSUPPORTED_SCOPE",
        ["scope"],
        "worktree must be the only selected workflow scope",
      );
    }
  } else if (!workflow.scope.includes("head")) {
    addIssue(
      context,
      "WF_UNSUPPORTED_SCOPE",
      ["scope"],
      "read-only workflows must include head",
    );
  }
}

function validateOutputs(node: WorkflowNode, context: z.RefinementCtx): void {
  const entries = Object.entries(node.meta.outputs);
  const canonical = entries.filter(([, output]) => output.canonical);
  if (canonical.length !== 1) {
    addIssue(
      context,
      "WF_CANONICAL_OUTPUT_INVALID",
      ["nodes", node.meta.id, "meta", "outputs"],
      `node must declare exactly one canonical output, received ${canonical.length}`,
    );
  }

  for (const [name, output] of entries) {
    if (output.canonical && output.derivedFrom !== undefined) {
      addIssue(
        context,
        "WF_CANONICAL_OUTPUT_INVALID",
        ["nodes", node.meta.id, "meta", "outputs", name],
        "canonical outputs must not declare derivedFrom",
      );
    }
    if (!output.canonical && output.derivedFrom === undefined) {
      addIssue(
        context,
        "WF_DERIVED_OUTPUT_INVALID",
        ["nodes", node.meta.id, "meta", "outputs", name],
        "non-canonical outputs must declare derivedFrom",
      );
    }
  }

  for (const [name, output] of entries) {
    if (output.canonical || output.derivedFrom === undefined) continue;
    const seen = new Set<string>();
    let currentName = name;
    let current = output;
    while (!current.canonical) {
      if (seen.has(currentName)) {
        addIssue(
          context,
          "WF_DERIVED_OUTPUT_INVALID",
          ["nodes", node.meta.id, "meta", "outputs", name],
          `derived output ${name} contains a cycle`,
        );
        break;
      }
      seen.add(currentName);
      const parentName = current.derivedFrom;
      if (parentName === undefined) break;
      if (!Object.hasOwn(node.meta.outputs, parentName)) {
        addIssue(
          context,
          "WF_DERIVED_OUTPUT_INVALID",
          ["nodes", node.meta.id, "meta", "outputs", name, "derivedFrom"],
          `derived output ${name} references unknown output ${parentName}`,
        );
        break;
      }
      const parent = node.meta.outputs[parentName]!;
      currentName = parentName;
      current = parent;
    }
    if (current.canonical && seen.size > 0) {
      const canonicalName = currentName;
      if (!canonicalName) {
        addIssue(
          context,
          "WF_DERIVED_OUTPUT_INVALID",
          ["nodes", node.meta.id, "meta", "outputs", name],
          `derived output ${name} does not reach a canonical output`,
        );
      }
    }
  }
}

function conditionStatusTargets(
  condition: WorkflowCondition,
  targets: string[] = [],
): readonly string[] {
  if ("all" in condition) {
    for (const child of condition.all) conditionStatusTargets(child, targets);
  } else if ("any" in condition) {
    for (const child of condition.any) conditionStatusTargets(child, targets);
  } else if ("not" in condition) {
    conditionStatusTargets(condition.not, targets);
  } else if ("nodeStatus" in condition) {
    targets.push(condition.nodeStatus.node);
  }
  return targets;
}

function validateConditions(
  workflow: WorkflowDsl,
  nodeIds: ReadonlySet<string>,
  context: z.RefinementCtx,
): void {
  for (const [index, node] of workflow.nodes.entries()) {
    if (node.meta.when === undefined) continue;
    for (const target of conditionStatusTargets(node.meta.when)) {
      if (!nodeIds.has(target)) {
        addIssue(
          context,
          "WF_UNKNOWN_DEPENDENCY",
          ["nodes", index, "meta", "when"],
          `nodeStatus references unknown node ${target}`,
        );
      } else if (target === node.meta.id) {
        addIssue(
          context,
          "WF_SELF_DEPENDENCY",
          ["nodes", index, "meta", "when"],
          `nodeStatus cannot reference the same node ${target}`,
        );
      }
    }
  }
}

function validateAgentContextScopes(
  workflow: WorkflowDsl,
  node: WorkflowNode,
  context: z.RefinementCtx,
): void {
  if (!("agent" in node) || node.agent.context === undefined) return;
  const scopes = node.agent.context.scopes;
  if (new Set(scopes).size !== scopes.length) {
    addIssue(
      context,
      "WF_UNSUPPORTED_SCOPE",
      ["nodes", node.meta.id, "agent", "context", "scopes"],
      "agent context scopes must be unique",
    );
  }
  const workflowScopes = new Set(workflow.scope);
  for (const scope of scopes) {
    if (!workflowScopes.has(scope)) {
      addIssue(
        context,
        "WF_UNSUPPORTED_SCOPE",
        ["nodes", node.meta.id, "agent", "context", "scopes"],
        `agent context scope ${scope} is not selected by the workflow`,
      );
    }
  }
  if (scopes.includes("worktree") && scopes.length !== 1) {
    addIssue(
      context,
      "WF_UNSUPPORTED_SCOPE",
      ["nodes", node.meta.id, "agent", "context", "scopes"],
      "worktree must be the only agent context scope",
    );
  }
}

export const WorkflowDslSchema = WorkflowDslShape.superRefine(
  (workflow, context) => {
    validateScopes(workflow, context);

    const nodeIds = new Set<string>();
    for (const [index, node] of workflow.nodes.entries()) {
      const payloads = payloadKeys(node);
      if (payloads.length !== 1 || payloads[0] !== node.meta.type) {
        addIssue(
          context,
          "WF_NODE_PAYLOAD",
          ["nodes", index],
          `node ${node.meta.id} must contain exactly one ${node.meta.type} payload`,
        );
      }
      if (nodeIds.has(node.meta.id)) {
        addIssue(
          context,
          "WF_DUPLICATE_NODE_ID",
          ["nodes", index, "meta", "id"],
          `duplicate node id ${node.meta.id}`,
        );
      }
      nodeIds.add(node.meta.id);

      if (Object.keys(node.meta.outputs).length > 16) {
        addIssue(
          context,
          "WF_LIMIT_EXCEEDED",
          ["nodes", index, "meta", "outputs"],
          "a node may declare at most 16 outputs",
        );
      }
      validateOutputs(node, context);
      validateAgentContextScopes(workflow, node, context);

      if ("agent" in node) {
        const skills = node.agent.skills ?? [];
        if (new Set(skills).size !== skills.length) {
          addIssue(
            context,
            "WF_SCHEMA_INVALID",
            ["nodes", index, "agent", "skills"],
            "agent skills must be unique",
          );
        }
        const tools = node.agent.tools ?? [];
        if (new Set(tools).size !== tools.length) {
          addIssue(
            context,
            "WF_SCHEMA_INVALID",
            ["nodes", index, "agent", "tools"],
            "agent tools must be unique",
          );
        }
        if (
          node.agent.context?.results !== undefined &&
          new Set(node.agent.context.results).size !==
            node.agent.context.results.length
        ) {
          addIssue(
            context,
            "WF_SCHEMA_INVALID",
            ["nodes", index, "agent", "context", "results"],
            "agent context result references must be unique",
          );
        }
        if (
          node.agent.context?.results?.includes(`results.${node.meta.id}.meta`)
        ) {
          addIssue(
            context,
            "WF_UNKNOWN_OUTPUT",
            ["nodes", index, "agent", "context", "results"],
            "meta.json cannot be mounted as agent context",
          );
        }
      }

      if ("reduce" in node) {
        const inputNames = Object.keys(node.reduce.inputs);
        if (inputNames.length === 0) {
          addIssue(
            context,
            "WF_SCHEMA_INVALID",
            ["nodes", index, "reduce", "inputs"],
            "reduce inputs must not be empty",
          );
        }
        for (const [inputName, binding] of Object.entries(node.reduce.inputs)) {
          if (
            Array.isArray(binding) &&
            new Set(binding).size !== binding.length
          ) {
            addIssue(
              context,
              "WF_SCHEMA_INVALID",
              ["nodes", index, "reduce", "inputs", inputName],
              "result-ref lists must be unique",
            );
          }
        }
      }
    }

    validateConditions(workflow, nodeIds, context);
  },
);

export function parseWorkflowDsl(
  value: unknown,
  label = "workflow",
): WorkflowDsl {
  const parsed = WorkflowDslSchema.safeParse(value);
  if (!parsed.success) {
    throw new WorkflowSchemaError(
      parsed.error.issues.map((issue) => ({
        code: issueCode(issue),
        path: issue.path,
        message: `${label}: ${
          issue.path.length === 0
            ? issue.message
            : `${issue.path.join(".")}: ${issue.message}`
        }`,
      })),
    );
  }
  return parsed.data;
}

export function workflowDslIssues(
  error: WorkflowSchemaError,
): readonly WorkflowValidationIssue[] {
  return error.issues;
}
