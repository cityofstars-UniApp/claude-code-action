import type { ParsedGitHubContext } from "../github/context";
import { WORKFLOW_V2_IDS, type WorkflowV2Id } from "./registry";
import {
  agentBackendSchema,
  type AgentBackend,
  type RepositorySettings,
} from "./schema";
import type { WorkflowCompileContext } from "./workflow-compiler";
import type { WorkflowPlan } from "./workflow-plan";
import { loadRegisteredWorkflowPlan } from "./workflow-catalog";
import {
  deriveWorkflowTrigger,
  type WorkflowTriggerContext,
} from "./trigger-context";

const DEFAULT_BACKEND = "codex" as const;
const REPOSITORY_DEFAULT = "repository-default" as const;
const ALLOWED_CALLER_KEYS = new Set(["requestedFlowId"]);

export class WorkflowTriggerRoutingError extends Error {
  readonly code:
    | "WF_SCHEMA_INVALID"
    | "WF_UNKNOWN_WORKFLOW"
    | "WF_ENVIRONMENT_INVALID";

  constructor(
    code:
      | "WF_SCHEMA_INVALID"
      | "WF_UNKNOWN_WORKFLOW"
      | "WF_ENVIRONMENT_INVALID",
    message: string,
  ) {
    super(message);
    this.name = "WorkflowTriggerRoutingError";
    this.code = code;
  }
}

export interface RoutedWorkflowTrigger {
  readonly trigger: WorkflowTriggerContext;
  readonly flowId: WorkflowV2Id;
}

export interface ResolvedWorkflowTrigger extends RoutedWorkflowTrigger {
  readonly plan: WorkflowPlan;
}

export interface ReusableCallerInput {
  readonly requestedFlowId?: string;
}

export interface RunBackendSelection {
  readonly explicitBackend?: string | null;
  readonly repositoryDefaultBackend?: string | null;
}

function routedFlow(trigger: WorkflowTriggerContext): WorkflowV2Id {
  return trigger.command === "review-pr" ? "pr-review" : trigger.command;
}

function normalizeBackend(
  value: string | null | undefined,
  label: string,
): AgentBackend | undefined {
  const candidate = value?.trim();
  if (candidate === undefined || candidate.length === 0) return undefined;
  if (candidate === REPOSITORY_DEFAULT) return undefined;
  const parsed = agentBackendSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new WorkflowTriggerRoutingError(
      "WF_ENVIRONMENT_INVALID",
      `${label} must be codex, claude, codebuddy, or repository-default`,
    );
  }
  return parsed.data;
}

export function resolveRunBackend(
  input: RunBackendSelection = {},
): AgentBackend {
  return (
    normalizeBackend(input.explicitBackend, "Explicit backend") ??
    normalizeBackend(input.repositoryDefaultBackend, "Repository backend") ??
    DEFAULT_BACKEND
  );
}

export function workflowCompileContextForRun(
  settings: RepositorySettings,
): WorkflowCompileContext {
  return Object.freeze({
    backend: settings.backend,
    mainModel: settings.mainModel,
    subagentModel: settings.subagentModel,
  });
}

function requestedFlow(
  input: Readonly<Record<string, unknown>>,
): WorkflowV2Id | undefined {
  for (const key of Object.keys(input)) {
    if (!ALLOWED_CALLER_KEYS.has(key)) {
      throw new WorkflowTriggerRoutingError(
        "WF_SCHEMA_INVALID",
        "Reusable callers cannot submit workflow YAML.",
      );
    }
  }
  const raw = input.requestedFlowId;
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    throw new WorkflowTriggerRoutingError(
      "WF_UNKNOWN_WORKFLOW",
      "The requested workflow ID is not registered.",
    );
  }
  if (!WORKFLOW_V2_IDS.includes(raw as WorkflowV2Id)) {
    throw new WorkflowTriggerRoutingError(
      "WF_UNKNOWN_WORKFLOW",
      "The requested workflow ID is not registered.",
    );
  }
  return raw as WorkflowV2Id;
}

export function routeReusableWorkflow(
  context: ParsedGitHubContext,
  callerInput: Readonly<Record<string, unknown>> = {},
): RoutedWorkflowTrigger | null {
  const requested = requestedFlow(callerInput);
  const trigger = deriveWorkflowTrigger(context);
  if (trigger === null) return null;
  const expected = routedFlow(trigger);
  if (requested !== undefined && requested !== expected) {
    throw new WorkflowTriggerRoutingError(
      "WF_UNKNOWN_WORKFLOW",
      "The requested workflow is incompatible with this event.",
    );
  }
  return Object.freeze({ trigger, flowId: expected });
}

export async function loadTriggeredWorkflow(input: {
  readonly root: string;
  readonly context: ParsedGitHubContext;
  readonly settings: RepositorySettings;
  readonly callerInput?: Readonly<Record<string, unknown>>;
}): Promise<ResolvedWorkflowTrigger | null> {
  const routed = routeReusableWorkflow(input.context, input.callerInput ?? {});
  if (routed === null) return null;
  const plan = await loadRegisteredWorkflowPlan({
    root: input.root,
    flowId: routed.flowId,
    context: workflowCompileContextForRun(input.settings),
  });
  return Object.freeze({ ...routed, plan });
}
