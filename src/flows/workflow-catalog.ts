import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  WORKFLOW_REGISTRY,
  actionPath,
  validateWorkflowRegistry,
  type WorkflowRegistration,
} from "./registry";
import {
  compileWorkflowYaml,
  WorkflowCompilationError,
  type WorkflowCompileContext,
} from "./workflow-compiler";
import type { WorkflowPlan } from "./workflow-plan";

export interface LoadRegisteredWorkflowInput {
  readonly root: string;
  readonly flowId: string;
  readonly context: WorkflowCompileContext;
}

export function registeredWorkflow(
  flowId: string,
): WorkflowRegistration | undefined {
  return WORKFLOW_REGISTRY.workflows.find(({ id }) => id === flowId);
}

export function registeredWorkflowIds(): readonly string[] {
  return Object.freeze(WORKFLOW_REGISTRY.workflows.map(({ id }) => id));
}

function catalogFailure(
  code: "WF_SCHEMA_INVALID" | "WF_ENVIRONMENT_INVALID",
  message: string,
): never {
  throw new WorkflowCompilationError(code, ["workflow"], message);
}

function samePath(left: string, right: string): boolean {
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function pathWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return (
    path.length === 0 ||
    (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  );
}

async function canonicalRegistrationPath(
  root: string,
  registration: WorkflowRegistration,
): Promise<string> {
  const rootPath = resolve(root);
  let rootInfo;
  try {
    rootInfo = await lstat(rootPath);
  } catch {
    return catalogFailure(
      "WF_ENVIRONMENT_INVALID",
      "The registered workflow root is unavailable.",
    );
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return catalogFailure(
      "WF_ENVIRONMENT_INVALID",
      "The registered workflow root must be a real directory.",
    );
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = resolve(await realpath(rootPath));
  } catch {
    return catalogFailure(
      "WF_ENVIRONMENT_INVALID",
      "The registered workflow root cannot be canonicalized.",
    );
  }
  if (
    !samePath(canonicalRoot, rootPath) ||
    !pathWithin(canonicalRoot, rootPath)
  ) {
    return catalogFailure(
      "WF_ENVIRONMENT_INVALID",
      "The registered workflow root traverses a link.",
    );
  }

  const candidate = actionPath(canonicalRoot, registration.configPath);
  let info;
  try {
    info = await lstat(candidate);
  } catch {
    return catalogFailure(
      "WF_SCHEMA_INVALID",
      "The registered workflow configuration is unavailable.",
    );
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return catalogFailure(
      "WF_SCHEMA_INVALID",
      "The registered workflow configuration must be a real file.",
    );
  }

  let canonicalCandidate: string;
  try {
    canonicalCandidate = resolve(await realpath(candidate));
  } catch {
    return catalogFailure(
      "WF_SCHEMA_INVALID",
      "The registered workflow configuration cannot be canonicalized.",
    );
  }
  if (
    !samePath(candidate, canonicalCandidate) ||
    !pathWithin(canonicalRoot, canonicalCandidate)
  ) {
    return catalogFailure(
      "WF_SCHEMA_INVALID",
      "The registered workflow configuration escapes or traverses a link.",
    );
  }
  return canonicalCandidate;
}

/**
 * Loads only a statically registered workflow ID. Callers cannot provide YAML,
 * an alternate registry, or an arbitrary filesystem path.
 */
export async function loadRegisteredWorkflowPlan(
  input: LoadRegisteredWorkflowInput,
): Promise<WorkflowPlan> {
  validateWorkflowRegistry();
  const registration = registeredWorkflow(input.flowId);
  if (registration === undefined) {
    throw new WorkflowCompilationError(
      "WF_UNKNOWN_WORKFLOW",
      ["workflow"],
      "Unknown workflow",
    );
  }
  const sourcePath = await canonicalRegistrationPath(input.root, registration);
  let source: string;
  try {
    source = await readFile(sourcePath, "utf8");
  } catch {
    return catalogFailure(
      "WF_SCHEMA_INVALID",
      "The registered workflow configuration could not be read.",
    );
  }
  const plan = compileWorkflowYaml(source, { context: input.context });
  if (plan.workflowId !== registration.id) {
    throw new WorkflowCompilationError(
      "WF_UNKNOWN_WORKFLOW",
      ["workflow"],
      "A registered workflow resolved to a different workflow ID",
    );
  }
  return plan;
}
