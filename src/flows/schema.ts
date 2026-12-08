import { z } from "zod";

export const FLOW_CONFIG_SCHEMA_VERSION = 1 as const;
export const FLOW_PLAN_VERSION = 2 as const;

export const FLOW_IDS = ["comment", "pr-review", "pr-review-multi"] as const;
export type FlowId = (typeof FLOW_IDS)[number];

export const AGENT_BACKENDS = ["codex", "claude", "codebuddy"] as const;
export type AgentBackend = (typeof AGENT_BACKENDS)[number];

export const FLOW_SCOPES = ["head", "base", "diff", "worktree"] as const;
export type FlowScope = (typeof FLOW_SCOPES)[number];

export const TOOL_CAPABILITIES = [
  "list",
  "read",
  "search",
  "write",
  "shell.exec",
] as const;
export type ToolCapability = (typeof TOOL_CAPABILITIES)[number];

export const DIAGNOSTIC_MODES = ["summary", "full"] as const;
export type DiagnosticMode = (typeof DIAGNOSTIC_MODES)[number];

const identifierPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const versionedIdentifierPattern =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*@[1-9][0-9]*$/;

export const flowIdSchema = z.enum(FLOW_IDS);
export const agentBackendSchema = z.enum(AGENT_BACKENDS);
export const flowScopeSchema = z.enum(FLOW_SCOPES);
export const toolCapabilitySchema = z.enum(TOOL_CAPABILITIES);
export const diagnosticModeSchema = z.enum(DIAGNOSTIC_MODES);

export const promptIdSchema = z
  .string()
  .regex(identifierPattern, "must be a lower-case identifier");
export const agentIdSchema = z
  .string()
  .regex(identifierPattern, "must be a lower-case identifier");
export const skillIdSchema = z
  .string()
  .regex(identifierPattern, "must be a lower-case identifier");
export const outputIdSchema = z
  .string()
  .regex(versionedIdentifierPattern, "must be a lower-case versioned ID");
export const publishIdSchema = z
  .string()
  .regex(identifierPattern, "must be a lower-case identifier");

function uniqueArray<T extends z.ZodTypeAny>(
  schema: T,
  label: string,
  maximum = Number.POSITIVE_INFINITY,
) {
  return z
    .array(schema)
    .max(maximum, `must contain at most ${maximum} ${label}`)
    .superRefine((values: z.output<T>[], context) => {
      const seen = new Set<string>();
      for (const [index, value] of values.entries()) {
        const key = String(value);
        if (seen.has(key)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index],
            message: `${label} must be unique`,
          });
        }
        seen.add(key);
      }
    });
}

export function scopeIssues(scopes: readonly FlowScope[]): string[] {
  const issues: string[] = [];
  if (new Set(scopes).size !== scopes.length) {
    issues.push("scope entries must be unique");
  }
  if (scopes.includes("worktree")) {
    if (scopes.length !== 1) {
      issues.push("worktree must be the only selected scope");
    }
  } else if (!scopes.includes("head")) {
    issues.push("read-only scope must include head");
  }
  if (scopes.length === 0) {
    issues.push("at least one scope is required");
  }
  return issues;
}

export const scopeListSchema = z
  .array(flowScopeSchema)
  .max(FLOW_SCOPES.length)
  .superRefine((scopes, context) => {
    for (const message of scopeIssues(scopes)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message,
      });
    }
  });

export const agentDefinitionSchema = z
  .object({
    tools: uniqueArray(toolCapabilitySchema, "tools"),
  })
  .strict();

export const agentConfigurationSchema = z
  .object({
    main: agentDefinitionSchema,
    subagents: z.record(agentIdSchema, agentDefinitionSchema),
  })
  .strict();

export const flowConfigSchema = z
  .object({
    schemaVersion: z.literal(FLOW_CONFIG_SCHEMA_VERSION),
    version: z.number().int().positive(),
    scope: scopeListSchema,
    prompt: promptIdSchema,
    agents: agentConfigurationSchema,
    skills: uniqueArray(skillIdSchema, "skills"),
    output: outputIdSchema,
    publish: publishIdSchema,
  })
  .strict()
  .superRefine((config, context) => {
    const writable =
      config.scope.length === 1 && config.scope[0] === "worktree";
    const definitions = [
      ["main", config.agents.main] as const,
      ...Object.entries(config.agents.subagents),
    ];
    if (!writable) {
      for (const [name, definition] of definitions) {
        if (definition.tools.includes("write")) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path:
              name === "main"
                ? ["agents", "main", "tools"]
                : ["agents", "subagents", name, "tools"],
            message: "write is available only in the worktree scope",
          });
        }
      }
    }
  });

export type FlowConfig = z.infer<typeof flowConfigSchema>;
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;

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
  });

export type RepositorySettings = z.infer<typeof repositorySettingsSchema>;

export interface SchemaFieldMetadata {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly allowedValues?: readonly string[];
  readonly description: string;
}

export const FLOW_CONFIG_FIELD_METADATA: readonly SchemaFieldMetadata[] =
  Object.freeze([
    {
      name: "schemaVersion",
      type: "literal",
      required: true,
      allowedValues: [String(FLOW_CONFIG_SCHEMA_VERSION)],
      description: "Flow configuration schema version.",
    },
    {
      name: "version",
      type: "positive integer",
      required: true,
      description: "Version of this flow definition.",
    },
    {
      name: "scope",
      type: "array<scope>",
      required: true,
      allowedValues: FLOW_SCOPES,
      description:
        "Visible source scopes. Read-only scopes require head; worktree is writable and exclusive.",
    },
    {
      name: "prompt",
      type: "prompt ID",
      required: true,
      description: "Registered main-agent prompt resource.",
    },
    {
      name: "agents",
      type: "object",
      required: true,
      description: "Main agent and named native subagent definitions.",
    },
    {
      name: "agents.main.tools",
      type: "array<capability>",
      required: true,
      allowedValues: TOOL_CAPABILITIES,
      description: "Logical tools requested by the main agent.",
    },
    {
      name: "agents.subagents",
      type: "map<agent ID, definition>",
      required: true,
      description:
        "Registered native subagents. An empty map keeps the flow main-agent-only.",
    },
    {
      name: "agents.subagents.<name>.tools",
      type: "array<capability>",
      required: true,
      allowedValues: TOOL_CAPABILITIES,
      description: "Logical tools requested by a native subagent.",
    },
    {
      name: "skills",
      type: "array<skill ID>",
      required: true,
      description: "Registered skill resources installed for the task.",
    },
    {
      name: "output",
      type: "versioned output ID",
      required: true,
      description: "Registered structured result contract.",
    },
    {
      name: "publish",
      type: "publish ID",
      required: true,
      description: "Registered host publication target.",
    },
  ]);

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
  ]);
