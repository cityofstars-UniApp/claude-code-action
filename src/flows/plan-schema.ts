import { z } from "zod";

import {
  AGENT_BACKENDS,
  DIAGNOSTIC_MODES,
  FLOW_IDS,
  FLOW_PLAN_VERSION,
  FLOW_SCOPES,
  TOOL_CAPABILITIES,
} from "./schema";
import { OUTPUT_CONTRACT_IDS, PUBLISH_IDS } from "./result-publication";

const itemKindSchema = z
  .object({
    kind: z.string().min(1),
    fields: z.array(z.string().min(1)),
  })
  .strict();

export const outputContractDescriptorSchema = z
  .object({
    id: z.enum(OUTPUT_CONTRACT_IDS),
    itemKinds: z.array(itemKindSchema),
    wholeRule: z.string().min(1),
    description: z.string().min(1),
  })
  .strict();

export const resultPublicationCapabilitiesSchema = z
  .object({
    resultMcp: z.literal("required"),
    sourceKind: z.enum(["mention", "review"]),
    requiredScopes: z.array(z.enum(FLOW_SCOPES)),
    snapshot: z.enum(["optional", "required"]),
    freshness: z.enum(["pull-request-if-present", "pull-request-required"]),
    publicationKind: z.enum(["comment-reply", "pr-review-report"]),
  })
  .strict();

const publisherPlanSchema = z
  .object({
    id: z.enum(PUBLISH_IDS),
    acceptedContract: z.enum(OUTPUT_CONTRACT_IDS),
    targetKinds: z.array(z.string().min(1)),
    description: z.string().min(1),
    capabilities: resultPublicationCapabilitiesSchema,
  })
  .strict();

const scopePlanSchema = z
  .object({
    scope: z.enum(FLOW_SCOPES),
    sourcePath: z.string().regex(/^scopes\//),
    mountPath: z.enum(["/agent/workspace", "/agent/base", "/agent/review"]),
    writable: z.boolean(),
  })
  .strict();

const resourcePlanSchema = z
  .object({
    kind: z.enum(["prompt", "skill", "subagent"]),
    id: z.string().min(1),
    path: z.string().min(1),
  })
  .strict();

const toolPlanSchema = z
  .object({
    capability: z.enum(TOOL_CAPABILITIES),
    backendTools: z.array(z.string().min(1)),
    constraint: z.string().min(1),
  })
  .strict();

const dualModelPlanSchema = z
  .object({
    mode: z.literal("dual"),
    backend: z.enum(["codex", "claude"]),
    main: z
      .object({
        role: z.literal("main"),
        reference: z.string().min(1),
        nativeModel: z.string().min(1),
        protocol: z.enum(["responses", "messages"]),
      })
      .strict(),
    subagent: z
      .object({
        role: z.literal("subagent"),
        reference: z.string().min(1),
        nativeModel: z.string().min(1),
        protocol: z.enum(["responses", "messages"]),
      })
      .strict(),
  })
  .strict();

const singleModelPlanSchema = z
  .object({
    mode: z.literal("single"),
    backend: z.literal("codebuddy"),
    main: z
      .object({
        role: z.literal("main"),
        nativeModel: z.string().min(1).nullable(),
      })
      .strict(),
    subagent: z
      .object({
        role: z.literal("subagent"),
        inherits: z.literal("main"),
      })
      .strict(),
  })
  .strict();

function ownSymbolKeyPath(
  value: unknown,
  path = "$",
  ancestors = new Set<object>(),
): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (ancestors.has(value)) return undefined;
  ancestors.add(value);
  try {
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "symbol") return `${path}[${String(key)}]`;
      const nested = ownSymbolKeyPath(
        (value as Record<string, unknown>)[key],
        Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`,
        ancestors,
      );
      if (nested !== undefined) return nested;
    }
    return undefined;
  } finally {
    ancestors.delete(value);
  }
}

const planObjectSchema = z
  .object({
    planVersion: z.literal(FLOW_PLAN_VERSION),
    flowId: z.enum(FLOW_IDS),
    flowVersion: z.number().int().positive(),
    backend: z.enum(AGENT_BACKENDS),
    backendCapabilities: z
      .object({
        nativeSubagents: z.boolean(),
        sessionResume: z.boolean(),
        modelRoles: z.enum(["main-and-subagent", "single"]),
      })
      .strict(),
    scope: z.array(scopePlanSchema),
    workingDirectory: z.literal("/agent/workspace"),
    readOnly: z.boolean(),
    prompt: resourcePlanSchema,
    agents: z
      .object({
        main: z
          .object({
            name: z.literal("main"),
            modelRole: z.literal("main"),
            tools: z.array(z.enum(TOOL_CAPABILITIES)),
          })
          .strict(),
        subagents: z.array(
          z
            .object({
              name: z.string().min(1),
              modelRole: z.enum(["main", "subagent"]),
              tools: z.array(z.enum(TOOL_CAPABILITIES)),
              instructions: resourcePlanSchema,
            })
            .strict(),
        ),
      })
      .strict(),
    skills: z.array(resourcePlanSchema),
    tools: z.array(toolPlanSchema),
    models: z.discriminatedUnion("mode", [
      dualModelPlanSchema,
      singleModelPlanSchema,
    ]),
    timeoutSeconds: z.number().int().positive(),
    diagnosticMode: z.enum(DIAGNOSTIC_MODES),
    output: outputContractDescriptorSchema,
    publish: publisherPlanSchema,
  })
  .strict();

export const executionPlanSchema = z
  .unknown()
  .superRefine((value, context) => {
    const symbolPath = ownSymbolKeyPath(value);
    if (symbolPath !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [symbolPath],
        message: "compiled plans must not contain own symbol keys",
      });
    }
  })
  .pipe(planObjectSchema);
