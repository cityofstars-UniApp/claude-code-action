import { z } from "zod";

export const FLOW_IDS = [
  "comment",
  "pr-review",
  "implement",
  "implement-pr",
] as const;
export type FlowId = (typeof FLOW_IDS)[number];

export const AGENT_BACKENDS = ["codex", "claude", "codebuddy", "fake"] as const;
export type AgentBackend = (typeof AGENT_BACKENDS)[number];

export const DIAGNOSTIC_MODES = ["summary", "full"] as const;
export type DiagnosticMode = (typeof DIAGNOSTIC_MODES)[number];

export const flowIdSchema = z.enum(FLOW_IDS);
export const agentBackendSchema = z.enum(AGENT_BACKENDS);
export const diagnosticModeSchema = z.enum(DIAGNOSTIC_MODES);

const modelSelectionSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_./:+-]+$/)
  .nullable();

export const repositorySettingsSchema = z
  .object({
    backend: agentBackendSchema,
    mainModel: modelSelectionSchema,
    subagentModel: modelSelectionSchema,
    timeoutSeconds: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    diagnosticMode: diagnosticModeSchema,
    maxParallelNodes: z.number().int().min(1).max(8),
  })
  .strict()
  .superRefine((settings, context) => {
    if (
      settings.backend === "codebuddy" &&
      settings.mainModel !== settings.subagentModel
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["subagentModel"],
        message: "CodeBuddy subagents inherit mainModel",
      });
    }
    if (
      settings.backend === "fake" &&
      (settings.mainModel !== "fake/local" ||
        settings.subagentModel !== "fake/local")
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mainModel"],
        message: "Fake backend requires fake/local for both model roles",
      });
    }
  });

export type RepositorySettings = z.infer<typeof repositorySettingsSchema>;

export interface SchemaFieldMetadata {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly allowedValues?: readonly string[];
  readonly description: string;
}

export const REPOSITORY_SETTINGS_FIELD_METADATA: readonly SchemaFieldMetadata[] =
  Object.freeze([
    {
      name: "backend",
      type: "enum",
      required: true,
      allowedValues: AGENT_BACKENDS,
      description: "CLI backend selected for the task.",
    },
    {
      name: "mainModel",
      type: "string | null",
      required: true,
      description:
        "Main model selection. Codex and Claude require a catalog provider/model reference.",
    },
    {
      name: "subagentModel",
      type: "string | null",
      required: true,
      description:
        "Subagent model selection. CodeBuddy requires this to equal mainModel.",
    },
    {
      name: "timeoutSeconds",
      type: "positive integer",
      required: true,
      description: "Whole-run deadline, including a potential resume turn.",
    },
    {
      name: "diagnosticMode",
      type: "enum",
      required: true,
      allowedValues: DIAGNOSTIC_MODES,
      description: "Managed diagnostic capture level.",
    },
    {
      name: "maxParallelNodes",
      type: "integer",
      required: true,
      description:
        "Maximum simultaneously running workflow nodes, from 1 to 8.",
    },
  ]);
