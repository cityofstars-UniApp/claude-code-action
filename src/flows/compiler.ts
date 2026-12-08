import {
  FLOW_PLAN_VERSION,
  FLOW_SCOPES,
  type AgentBackend,
  type FlowId,
  type FlowScope,
  type RepositorySettings,
  type ToolCapability,
} from "./schema";
import {
  resolveModelPair,
  type ModelProtocol,
} from "../providers/model-routing";
import {
  findBackendRegistration,
  loadFlowDefinition,
  type BackendRegistration,
  type OutputRegistration,
  type PublishRegistration,
  type ResolvedFlowDefinition,
  type ToolMapping,
} from "./registry";
import { executionPlanSchema } from "./plan-schema";

export interface ExecutionScopePlan {
  readonly scope: FlowScope;
  readonly sourcePath: `scopes/${string}`;
  readonly mountPath: "/agent/workspace" | "/agent/base" | "/agent/review";
  readonly writable: boolean;
}

export interface ExecutionResourcePlan {
  readonly kind: "prompt" | "skill" | "subagent";
  readonly id: string;
  readonly path: string;
}

export interface ExecutionToolPlan {
  readonly capability: ToolCapability;
  readonly backendTools: readonly string[];
  readonly constraint: string;
}

export type ExecutionModelPlan =
  | {
      readonly mode: "dual";
      readonly backend: "codex" | "claude";
      readonly main: {
        readonly role: "main";
        readonly reference: string;
        readonly nativeModel: string;
        readonly protocol: ModelProtocol;
      };
      readonly subagent: {
        readonly role: "subagent";
        readonly reference: string;
        readonly nativeModel: string;
        readonly protocol: ModelProtocol;
      };
    }
  | {
      readonly mode: "single";
      readonly backend: "codebuddy";
      readonly main: {
        readonly role: "main";
        readonly nativeModel: string | null;
      };
      readonly subagent: {
        readonly role: "subagent";
        readonly inherits: "main";
      };
    };

export interface ExecutionPlan {
  readonly planVersion: typeof FLOW_PLAN_VERSION;
  readonly flowId: FlowId;
  readonly flowVersion: number;
  readonly backend: AgentBackend;
  readonly backendCapabilities: {
    readonly nativeSubagents: boolean;
    readonly sessionResume: boolean;
    readonly modelRoles: BackendRegistration["modelRoles"];
  };
  readonly scope: readonly ExecutionScopePlan[];
  readonly workingDirectory: "/agent/workspace";
  readonly readOnly: boolean;
  readonly prompt: ExecutionResourcePlan;
  readonly agents: {
    readonly main: {
      readonly name: "main";
      readonly modelRole: "main";
      readonly tools: readonly ToolCapability[];
    };
    readonly subagents: readonly {
      readonly name: string;
      readonly modelRole: "main" | "subagent";
      readonly tools: readonly ToolCapability[];
      readonly instructions: ExecutionResourcePlan;
    }[];
  };
  readonly skills: readonly ExecutionResourcePlan[];
  readonly tools: readonly ExecutionToolPlan[];
  readonly models: ExecutionModelPlan;
  readonly timeoutSeconds: number;
  readonly diagnosticMode: RepositorySettings["diagnosticMode"];
  readonly output: OutputRegistration;
  readonly publish: PublishRegistration;
}

export class FlowCompilationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowCompilationError";
  }
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested);
  }
  return value;
}

function scopePlan(
  definitions: ResolvedFlowDefinition,
): readonly ExecutionScopePlan[] {
  const selected = new Set(definitions.config.scope);
  return FLOW_SCOPES.filter((scope) => selected.has(scope)).map((scope) => {
    if (scope === "base") {
      return {
        scope,
        sourcePath: "scopes/base" as const,
        mountPath: "/agent/base" as const,
        writable: false,
      };
    }
    if (scope === "diff") {
      return {
        scope,
        sourcePath: "scopes/review" as const,
        mountPath: "/agent/review" as const,
        writable: false,
      };
    }
    return {
      scope,
      sourcePath: `scopes/${scope}` as const,
      mountPath: "/agent/workspace" as const,
      writable: scope === "worktree",
    };
  });
}

function modelPlan(settings: RepositorySettings): ExecutionModelPlan {
  if (settings.backend === "codebuddy") {
    return {
      mode: "single",
      backend: "codebuddy",
      main: {
        role: "main",
        nativeModel: settings.mainModel,
      },
      subagent: {
        role: "subagent",
        inherits: "main",
      },
    };
  }

  let pair;
  try {
    pair = resolveModelPair(
      settings.backend,
      settings.mainModel,
      settings.subagentModel,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new FlowCompilationError(
      `Repository model settings are not executable by ${settings.backend}: ${reason}`,
    );
  }
  return {
    mode: "dual",
    backend: settings.backend,
    main: {
      role: "main",
      reference: pair.main.reference,
      nativeModel: pair.main.model,
      protocol: pair.protocol,
    },
    subagent: {
      role: "subagent",
      reference: pair.sub.reference,
      nativeModel: pair.sub.model,
      protocol: pair.protocol,
    },
  };
}

function requiredCapabilities(
  definitions: ResolvedFlowDefinition,
): ToolCapability[] {
  const capabilities = new Set<ToolCapability>(definitions.agents.main.tools);
  for (const agent of definitions.agents.subagents) {
    for (const capability of agent.tools) capabilities.add(capability);
  }
  return [...capabilities];
}

function toolPlan(
  backend: BackendRegistration,
  capabilities: readonly ToolCapability[],
): readonly ExecutionToolPlan[] {
  return capabilities.map((capability) => {
    const selected: ToolMapping | undefined = backend.tools.find(
      (entry) => entry.capability === capability,
    );
    if (!selected) {
      throw new FlowCompilationError(
        `Backend ${backend.id} has no mapping for capability ${capability}`,
      );
    }
    return {
      capability,
      backendTools: selected.tools,
      constraint: selected.constraint,
    };
  });
}

function validateModelsAgainstFlow(
  plan: ExecutionModelPlan,
  definitions: ResolvedFlowDefinition,
  backend: BackendRegistration,
): void {
  if (definitions.agents.subagents.length > 0 && !backend.nativeSubagents) {
    throw new FlowCompilationError(
      `Backend ${backend.id} cannot execute the native subagents requested by ${definitions.flow.id}`,
    );
  }
  if (
    definitions.agents.subagents.length > 0 &&
    plan.mode === "single" &&
    !backend.nativeSubagents
  ) {
    throw new FlowCompilationError(
      `Backend ${backend.id} subagents do not inherit a supported main model`,
    );
  }
}

export async function compileFlow(options: {
  readonly root: string;
  readonly flowId: FlowId;
  readonly settings: RepositorySettings;
}): Promise<ExecutionPlan> {
  const definitions = await loadFlowDefinition(options.root, options.flowId);
  const backend = findBackendRegistration(options.settings.backend);
  const models = modelPlan(options.settings);
  validateModelsAgainstFlow(models, definitions, backend);

  const scopes = scopePlan(definitions);
  const writable = scopes.some(({ writable: isWritable }) => isWritable);
  if (definitions.flow.readOnly && writable) {
    throw new FlowCompilationError(`Flow ${definitions.flow.id} is read-only`);
  }

  const tools = toolPlan(backend, requiredCapabilities(definitions));
  if (
    definitions.flow.readOnly &&
    tools.some(({ capability }) => capability === "write")
  ) {
    throw new FlowCompilationError(
      `Flow ${definitions.flow.id} cannot request write capability`,
    );
  }

  const subagentModelRole = models.mode === "dual" ? "subagent" : "main";
  const plan: ExecutionPlan = {
    planVersion: FLOW_PLAN_VERSION,
    flowId: definitions.flow.id,
    flowVersion: definitions.config.version,
    backend: backend.id,
    backendCapabilities: {
      nativeSubagents: backend.nativeSubagents,
      sessionResume: backend.sessionResume,
      modelRoles: backend.modelRoles,
    },
    scope: scopes,
    workingDirectory: "/agent/workspace",
    readOnly: !writable,
    prompt: {
      kind: "prompt",
      id: definitions.prompt.id,
      path: definitions.prompt.path,
    },
    agents: {
      main: {
        name: "main",
        modelRole: "main",
        tools: definitions.agents.main.tools,
      },
      subagents: definitions.agents.subagents.map((agent) => ({
        name: agent.name,
        modelRole: subagentModelRole,
        tools: agent.tools,
        instructions: {
          kind: "subagent",
          id: agent.resource.id,
          path: agent.resource.path,
        },
      })),
    },
    skills: definitions.skills.map((skill) => ({
      kind: "skill" as const,
      id: skill.id,
      path: skill.path,
    })),
    tools,
    models,
    timeoutSeconds: options.settings.timeoutSeconds,
    diagnosticMode: options.settings.diagnosticMode,
    output: definitions.output,
    publish: definitions.publish,
  };
  return deepFreeze(executionPlanSchema.parse(plan) as ExecutionPlan);
}
