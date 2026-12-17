import { parse as parseYaml } from "yaml";
import type { AgentBackend, RepositorySettings } from "./schema";
import {
  WORKFLOW_REGISTRY,
  validateWorkflowRegistry,
  type WorkflowAgentRegistration,
  type WorkflowBackendRegistration,
  type WorkflowContractRegistration,
  type WorkflowHandlerRegistration,
  type WorkflowPromptRegistration,
  type WorkflowPublisherRegistration,
  type WorkflowRegistry,
} from "./registry";
import {
  AGENT_RESUME_ERROR_CODES,
  parseWorkflowDsl,
  type AgentResumeErrorCode,
  WorkflowSchemaError,
  type WorkflowAgentPayload,
  type WorkflowCondition,
  type WorkflowDsl,
  type WorkflowErrorCode,
  type WorkflowNode,
  type WorkflowTool,
} from "./workflow-schema";
import {
  conditionFromDsl,
  conditionNodeStatuses,
  finalizeWorkflowPlan,
  freezeWorkflowPathTypes,
  type CompiledCondition,
  type CompiledInputBinding,
  type CompiledResultReference,
  type WorkflowAgentNodePlan,
  type WorkflowNodePlan,
  type WorkflowPlan,
  type WorkflowPublicationPlan,
  type WorkflowReduceNodePlan,
  type WorkflowPublishNodePlan,
  type WorkflowPathType,
} from "./workflow-plan";

export interface WorkflowCompileContext {
  /** Run-level backend only. Nodes cannot override backend or model settings. */
  readonly backend: AgentBackend;
  readonly mainModel?: string | null;
  readonly subagentModel?: string | null;
}

export interface WorkflowCompileOptions {
  readonly context: WorkflowCompileContext;
  readonly registry?: WorkflowRegistry;
}

export interface WorkflowCompilationIssue {
  readonly code: WorkflowErrorCode;
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export class WorkflowCompilationError extends Error {
  readonly code: WorkflowErrorCode;
  readonly path: readonly (string | number)[];
  readonly issues: readonly WorkflowCompilationIssue[];

  constructor(
    code: WorkflowErrorCode,
    path: readonly (string | number)[],
    message: string,
  ) {
    super(message);
    this.name = "WorkflowCompilationError";
    this.code = code;
    this.path = Object.freeze([...path]);
    this.issues = Object.freeze([
      Object.freeze({ code, path: [...path], message }),
    ]);
  }
}

interface CompileState {
  readonly workflow: WorkflowDsl;
  readonly registry: WorkflowRegistry;
  readonly context: WorkflowCompileContext;
  readonly nodeIndex: ReadonlyMap<string, number>;
  readonly nodeById: ReadonlyMap<string, WorkflowNode>;
  readonly backend: WorkflowBackendRegistration;
  readonly contracts: ReadonlyMap<string, WorkflowContractRegistration>;
  readonly prompts: ReadonlyMap<string, WorkflowPromptRegistration>;
  readonly agents: ReadonlyMap<string, WorkflowAgentRegistration>;
  readonly skills: ReadonlyMap<string, WorkflowRegistry["skills"][number]>;
  readonly tools: ReadonlyMap<WorkflowTool, WorkflowRegistry["tools"][number]>;
  readonly handlers: ReadonlyMap<string, WorkflowHandlerRegistration>;
  readonly publishers: ReadonlyMap<string, WorkflowPublisherRegistration>;
}

function fail(
  code: WorkflowErrorCode,
  path: readonly (string | number)[],
  message: string,
): never {
  throw new WorkflowCompilationError(code, path, message);
}

function indexById<T extends { readonly id: string }>(
  values: readonly T[],
): ReadonlyMap<string, T> {
  return new Map(values.map((value) => [value.id, value]));
}

function compileState(
  workflow: WorkflowDsl,
  options: WorkflowCompileOptions,
): CompileState {
  const registry = options.registry ?? WORKFLOW_REGISTRY;
  validateWorkflowRegistry(registry);

  const workflows = new Set<string>(registry.workflows.map(({ id }) => id));
  if (!workflows.has(workflow.workflow)) {
    fail(
      "WF_UNKNOWN_WORKFLOW",
      ["workflow"],
      `Unknown workflow ${workflow.workflow}`,
    );
  }

  const backend = registry.backends.find(
    ({ id }) => id === options.context.backend,
  );
  if (backend === undefined) {
    fail(
      "WF_ENVIRONMENT_INVALID",
      ["context", "backend"],
      `Backend ${options.context.backend} is not registered`,
    );
  }

  const nodeById = new Map(workflow.nodes.map((node) => [node.meta.id, node]));
  return {
    workflow,
    registry,
    context: options.context,
    nodeIndex: new Map(
      workflow.nodes.map((node, index) => [node.meta.id, index]),
    ),
    nodeById,
    backend,
    contracts: indexById(registry.contracts),
    prompts: indexById(registry.prompts),
    agents: indexById(registry.agents),
    skills: indexById(registry.skills),
    tools: new Map(registry.tools.map((tool) => [tool.id, tool])),
    handlers: indexById(registry.handlers),
    publishers: indexById(registry.publishers),
  };
}

function jsonValueType(value: unknown): WorkflowPathType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "boolean":
      return "boolean";
    case "number":
      return "number";
    case "string":
      return "string";
    case "object":
      return "object";
    default:
      return "unknown";
  }
}

function normalizedPathKey(path: readonly (string | number)[]): string {
  return path
    .map((segment) => (typeof segment === "number" ? "0" : segment))
    .join(".");
}

function contractForOutput(
  state: CompileState,
  node: WorkflowNode,
  outputName: string,
  path: readonly (string | number)[],
): WorkflowContractRegistration {
  if (!Object.hasOwn(node.meta.outputs, outputName)) {
    fail(
      "WF_UNKNOWN_OUTPUT",
      ["nodes", node.meta.id, "outputs", outputName],
      `Node ${node.meta.id} does not declare output ${outputName}`,
    );
  }
  const output = node.meta.outputs[outputName]!;
  const contract = state.contracts.get(output.contract);
  if (contract === undefined) {
    fail(
      "WF_CONTRACT_NOT_REGISTERED",
      ["nodes", node.meta.id, "outputs", outputName, "contract"],
      `Contract ${output.contract} is not registered`,
    );
  }
  if (path.length > 0) {
    const key = normalizedPathKey(path);
    if (!Object.hasOwn(contract.pathTypes, key)) {
      fail(
        "WF_OUTPUT_PATH_INVALID",
        ["nodes", node.meta.id, "outputs", outputName, "path"],
        `Output ${node.meta.id}.${outputName} does not allow path ${path.join(".")}`,
      );
    }
  }
  return contract;
}

function pathTypeFor(
  contract: WorkflowContractRegistration,
  path: readonly (string | number)[],
): WorkflowPathType {
  if (path.length === 0) return contract.rootType;
  return (
    contract.pathTypes[normalizedPathKey(path)] ??
    fail(
      "WF_OUTPUT_PATH_INVALID",
      ["condition", "path"],
      `Contract ${contract.id} does not allow path ${path.join(".")}`,
    )
  );
}

function parseResultReference(
  state: CompileState,
  raw: string,
  ownerNodeId: string,
): CompiledResultReference {
  if (!raw.startsWith("results.")) {
    fail(
      "WF_UNKNOWN_RESULT_REF",
      ["results"],
      `Invalid result reference ${raw}`,
    );
  }
  const parts = raw.split(".");
  if (parts.length < 3) {
    fail(
      "WF_UNKNOWN_RESULT_REF",
      ["results"],
      `Invalid result reference ${raw}`,
    );
  }
  const nodeId = parts[1]!;
  const outputName = parts[2]!;
  if (nodeId === ownerNodeId) {
    fail(
      "WF_SELF_DEPENDENCY",
      ["nodes", ownerNodeId],
      `Node ${ownerNodeId} cannot reference its own result`,
    );
  }
  const node = state.nodeById.get(nodeId);
  if (node === undefined) {
    fail(
      "WF_UNKNOWN_RESULT_REF",
      ["nodes", ownerNodeId, "references"],
      `Result reference ${raw} targets unknown node ${nodeId}`,
    );
  }
  const path: (string | number)[] = [];
  for (const segment of parts.slice(3)) {
    if (/^[0-9]+$/.test(segment)) {
      const index = Number(segment);
      if (!Number.isSafeInteger(index)) {
        fail(
          "WF_OUTPUT_PATH_INVALID",
          ["nodes", ownerNodeId, "references"],
          `Result reference ${raw} has an invalid array index`,
        );
      }
      path.push(index);
    } else {
      path.push(segment);
    }
  }
  const contract = contractForOutput(state, node, outputName, path);
  return Object.freeze({
    raw,
    nodeId,
    outputName,
    path: Object.freeze(path),
    contractId: contract.id,
    valueType: pathTypeFor(contract, path),
  });
}

function addDependency(
  dependencies: Map<string, null>,
  ref: CompiledResultReference,
): void {
  dependencies.set(ref.nodeId, null);
}

function compileCondition(
  state: CompileState,
  condition: WorkflowCondition,
  ownerNodeId: string,
  dependencies: Map<string, null>,
): CompiledCondition {
  const compiled = conditionFromDsl(condition, (raw) => {
    const ref = parseResultReference(state, raw, ownerNodeId);
    addDependency(dependencies, ref);
    return ref;
  });
  validateConditionTypes(compiled);
  for (const nodeId of conditionNodeStatuses(compiled)) {
    if (nodeId === ownerNodeId) {
      fail(
        "WF_SELF_DEPENDENCY",
        ["nodes", ownerNodeId, "meta", "when"],
        `Node ${ownerNodeId} cannot use nodeStatus for itself`,
      );
    }
    dependencies.set(nodeId, null);
  }
  return compiled;
}

function validateConditionTypes(condition: CompiledCondition): void {
  switch (condition.operator) {
    case "all":
    case "any":
      for (const child of condition.conditions) validateConditionTypes(child);
      return;
    case "not":
      validateConditionTypes(condition.condition);
      return;
    case "nodeStatus":
      return;
    case "exists":
      if (typeof condition.value !== "boolean") {
        fail(
          "WF_CONDITION_TYPE_MISMATCH",
          ["condition", "exists"],
          "exists requires a boolean comparison value",
        );
      }
      return;
    case "contains":
      if (condition.ref.valueType !== "array") {
        fail(
          "WF_CONDITION_TYPE_MISMATCH",
          ["condition", "contains", condition.ref.raw],
          `contains requires an array result, received ${condition.ref.valueType}`,
        );
      }
      return;
    case "equals":
    case "notEquals": {
      const literalType = jsonValueType(condition.value);
      if (
        condition.ref.valueType !== "unknown" &&
        literalType !== condition.ref.valueType
      ) {
        fail(
          "WF_CONDITION_TYPE_MISMATCH",
          ["condition", condition.operator, condition.ref.raw],
          `${condition.operator} value type ${literalType} does not match ${condition.ref.valueType}`,
        );
      }
      return;
    }
  }
}

function compileOutputs(
  state: CompileState,
  node: WorkflowNode,
): WorkflowNodePlan["outputs"] {
  if (
    Object.keys(node.meta.outputs).length >
    state.registry.limits.maxOutputsPerNode
  ) {
    fail(
      "WF_LIMIT_EXCEEDED",
      ["nodes", node.meta.id, "meta", "outputs"],
      `Node ${node.meta.id} exceeds the ${state.registry.limits.maxOutputsPerNode}-output limit`,
    );
  }
  const outputs: Record<string, WorkflowPlanOutput> = {};
  for (const [name, output] of Object.entries(node.meta.outputs)) {
    const contract = state.contracts.get(output.contract);
    if (contract === undefined) {
      fail(
        "WF_CONTRACT_NOT_REGISTERED",
        ["nodes", node.meta.id, "meta", "outputs", name, "contract"],
        `Contract ${output.contract} is not registered`,
      );
    }
    outputs[name] = Object.freeze({
      name,
      contractId: contract.id,
      canonical: output.canonical,
      ...(output.derivedFrom === undefined
        ? {}
        : { derivedFrom: output.derivedFrom }),
      rootType: contract.rootType,
      pathTypes: freezeWorkflowPathTypes(contract.pathTypes),
    });
  }
  return Object.freeze(outputs);
}

type WorkflowPlanOutput = WorkflowNodePlan["outputs"][string];

function canonicalOutput(
  node: WorkflowNode,
): readonly [string, WorkflowNode["meta"]["outputs"][string]] {
  const entries = Object.entries(node.meta.outputs).filter(
    ([, output]) => output.canonical,
  );
  if (entries.length !== 1) {
    fail(
      "WF_CANONICAL_OUTPUT_INVALID",
      ["nodes", node.meta.id, "meta", "outputs"],
      `Node ${node.meta.id} must declare exactly one canonical output`,
    );
  }
  return entries[0]!;
}

function dependenciesInDeclarationOrder(
  state: CompileState,
  dependencies: ReadonlyMap<string, null>,
): readonly string[] {
  return Object.freeze(
    [...dependencies.keys()].sort(
      (left, right) =>
        (state.nodeIndex.get(left) ?? Number.MAX_SAFE_INTEGER) -
        (state.nodeIndex.get(right) ?? Number.MAX_SAFE_INTEGER),
    ),
  );
}

function compileAgentNode(
  state: CompileState,
  node: Extract<WorkflowNode, { agent: WorkflowAgentPayload }>,
  index: number,
): WorkflowAgentNodePlan {
  const dependencies = new Map<string, null>();
  if (node.meta.when !== undefined) {
    compileCondition(state, node.meta.when, node.meta.id, dependencies);
  }
  const agentRegistration = state.agents.get(node.agent.agentName);
  if (agentRegistration === undefined) {
    fail(
      "WF_UNKNOWN_AGENT",
      ["nodes", index, "agent", "agentName"],
      `Agent ${node.agent.agentName} is not registered`,
    );
  }
  const prompt = state.prompts.get(node.agent.prompt);
  if (prompt === undefined) {
    fail(
      "WF_UNKNOWN_PROMPT",
      ["nodes", index, "agent", "prompt"],
      `Prompt ${node.agent.prompt} is not registered`,
    );
  }
  if (!state.backend.modelRoles.includes(node.agent.modelRole)) {
    fail(
      "WF_UNSUPPORTED_MODEL_ROLE",
      ["nodes", index, "agent", "modelRole"],
      `Backend ${state.context.backend} does not support model role ${node.agent.modelRole}`,
    );
  }
  const skills = (node.agent.skills ?? []).map((skillId) => {
    const skill = state.skills.get(skillId);
    if (skill === undefined) {
      fail(
        "WF_UNKNOWN_SKILL",
        ["nodes", index, "agent", "skills"],
        `Skill ${skillId} is not registered`,
      );
    }
    return Object.freeze({ id: skill.id, path: skill.path });
  });
  const context = node.agent.context ?? { scopes: [...state.workflow.scope] };
  const sandbox = context.scopes.includes("worktree")
    ? "workspace-write"
    : "read-only";
  const tools = [...(node.agent.tools ?? ["read", "glob", "grep"])];
  for (const tool of tools) {
    const registration = state.tools.get(tool);
    if (registration === undefined || !state.backend.tools.includes(tool)) {
      fail(
        "WF_UNKNOWN_TOOL",
        ["nodes", index, "agent", "tools"],
        `Tool ${tool} is not registered for backend ${state.context.backend}`,
      );
    }
    if (registration.worktreeOnly && sandbox !== "workspace-write") {
      fail(
        "WF_ENVIRONMENT_INVALID",
        ["nodes", index, "agent", "tools"],
        `Tool ${tool} requires the worktree sandbox`,
      );
    }
  }
  const resume = node.agent.resume;
  const resumePrompts: Partial<
    Record<AgentResumeErrorCode, { readonly id: string; readonly path: string }>
  > = {};
  if (resume !== undefined) {
    for (const code of AGENT_RESUME_ERROR_CODES) {
      const id = resume.prompts[code];
      if (id === undefined) continue;
      const location = ["nodes", index, "agent", "resume", "prompts", code];
      if (
        code === "UNCOMMITTED_CHANGES" &&
        (sandbox !== "workspace-write" || !tools.includes("shell"))
      ) {
        fail(
          "WF_ENVIRONMENT_INVALID",
          location,
          "UNCOMMITTED_CHANGES requires a worktree with shell",
        );
      }
      const resource = state.prompts.get(id);
      if (
        resource === undefined ||
        !/^config\/prompts\/resume\/[\w-]+\.md$/u.test(resource.path)
      ) {
        fail(
          "WF_UNKNOWN_PROMPT",
          location,
          "Resume prompt " +
            id +
            " is not registered under config/prompts/resume/",
        );
      }
      resumePrompts[code] = Object.freeze({
        id: resource.id,
        path: resource.path,
      });
    }
  }
  const contextResults = (context.results ?? []).map((raw) => {
    const ref = parseResultReference(state, raw, node.meta.id);
    if (ref.path.length > 0) {
      fail(
        "WF_OUTPUT_PATH_INVALID",
        ["nodes", index, "agent", "context", "results"],
        `Agent context result ${raw} must reference a whole output`,
      );
    }
    addDependency(dependencies, ref);
    return ref;
  });
  if (contextResults.some(({ outputName }) => outputName === "meta")) {
    fail(
      "WF_OUTPUT_PATH_INVALID",
      ["nodes", index, "agent", "context", "results"],
      "meta cannot be exposed to an agent context",
    );
  }
  for (const [outputName, output] of Object.entries(node.meta.outputs)) {
    if (!state.contracts.has(output.contract)) {
      fail(
        "WF_CONTRACT_NOT_REGISTERED",
        ["nodes", index, "meta", "outputs", outputName, "contract"],
        `Contract ${output.contract} is not registered`,
      );
    }
  }
  return Object.freeze({
    id: node.meta.id,
    type: "agent" as const,
    outputs: compileOutputs(state, node),
    dependencies: dependenciesInDeclarationOrder(state, dependencies),
    ...(node.meta.when === undefined
      ? {}
      : {
          when: compileCondition(
            state,
            node.meta.when,
            node.meta.id,
            new Map(),
          ),
        }),
    agent: Object.freeze({
      agentName: agentRegistration.id,
      prompt: Object.freeze({ id: prompt.id, path: prompt.path }),
      ...(resume === undefined
        ? {}
        : {
            resume: Object.freeze({
              maxResumes: resume.maxResumes,
              prompts: Object.freeze(resumePrompts),
            }),
          }),
      modelRole: node.agent.modelRole,
      skills: Object.freeze(skills),
      context: Object.freeze({
        scopes: Object.freeze([...context.scopes]),
        results: Object.freeze(contextResults),
      }),
      tools: Object.freeze(tools),
      sandbox: sandbox as "read-only" | "workspace-write",
    }),
  });
}

function compileInputBinding(
  state: CompileState,
  node: Extract<WorkflowNode, { reduce: unknown }>,
  inputName: string,
  value: string | readonly string[],
  handler: WorkflowHandlerRegistration,
  dependencies: Map<string, null>,
): CompiledInputBinding {
  const expected = handler.inputContracts[inputName];
  if (expected === undefined) {
    fail(
      "WF_HANDLER_INVALID",
      ["nodes", node.meta.id, "reduce", "inputs", inputName],
      `Handler ${handler.id} does not declare input ${inputName}`,
    );
  }
  if (typeof value === "string") {
    if (Array.isArray(expected)) {
      fail(
        "WF_HANDLER_INVALID",
        ["nodes", node.meta.id, "reduce", "inputs", inputName],
        `Handler ${handler.id} requires a result-ref list for ${inputName}`,
      );
    }
    const ref = parseResultReference(state, value, node.meta.id);
    if (ref.path.length > 0) {
      fail(
        "WF_OUTPUT_PATH_INVALID",
        ["nodes", node.meta.id, "reduce", "inputs", inputName],
        `Reduce input ${value} must reference a whole named output`,
      );
    }
    if (ref.contractId !== expected) {
      fail(
        "WF_HANDLER_INVALID",
        ["nodes", node.meta.id, "reduce", "inputs", inputName],
        `Handler ${handler.id} expects ${expected}, received ${ref.contractId}`,
      );
    }
    addDependency(dependencies, ref);
    return Object.freeze({ kind: "ref" as const, ...ref });
  }

  if (!Array.isArray(expected)) {
    fail(
      "WF_HANDLER_INVALID",
      ["nodes", node.meta.id, "reduce", "inputs", inputName],
      `Handler ${handler.id} requires one result reference for ${inputName}`,
    );
  }
  const refs = value.map((raw) => {
    const ref = parseResultReference(state, raw, node.meta.id);
    if (ref.path.length > 0) {
      fail(
        "WF_OUTPUT_PATH_INVALID",
        ["nodes", node.meta.id, "reduce", "inputs", inputName],
        `Reduce input ${raw} must reference a whole named output`,
      );
    }
    if (!expected.includes(ref.contractId)) {
      fail(
        "WF_HANDLER_INVALID",
        ["nodes", node.meta.id, "reduce", "inputs", inputName],
        `Handler ${handler.id} does not accept ${ref.contractId} for ${inputName}`,
      );
    }
    addDependency(dependencies, ref);
    return ref;
  });
  return Object.freeze({
    kind: "list" as const,
    items: Object.freeze(refs),
  });
}

function compileReduceNode(
  state: CompileState,
  node: Extract<WorkflowNode, { reduce: unknown }>,
  index: number,
): WorkflowReduceNodePlan {
  const handler = state.handlers.get(node.reduce.handler);
  if (handler === undefined) {
    fail(
      "WF_UNKNOWN_HANDLER",
      ["nodes", index, "reduce", "handler"],
      `Handler ${node.reduce.handler} is not registered`,
    );
  }
  for (const requiredInput of Object.keys(handler.inputContracts)) {
    if (!Object.hasOwn(node.reduce.inputs, requiredInput)) {
      fail(
        "WF_HANDLER_INVALID",
        ["nodes", index, "reduce", "inputs"],
        `Handler ${handler.id} requires input ${requiredInput}`,
      );
    }
  }
  const [canonicalName, canonical] = canonicalOutput(node);
  if (canonical.contract !== handler.outputContract) {
    fail(
      "WF_HANDLER_INVALID",
      ["nodes", index, "meta", "outputs", canonicalName, "contract"],
      `Handler ${handler.id} outputs ${handler.outputContract}, not ${canonical.contract}`,
    );
  }
  const dependencies = new Map<string, null>();
  if (node.meta.when !== undefined) {
    compileCondition(state, node.meta.when, node.meta.id, dependencies);
  }
  const inputs: Record<string, CompiledInputBinding> = {};
  for (const [name, binding] of Object.entries(node.reduce.inputs)) {
    inputs[name] = compileInputBinding(
      state,
      node,
      name,
      binding,
      handler,
      dependencies,
    );
  }
  return Object.freeze({
    id: node.meta.id,
    type: "reduce" as const,
    outputs: compileOutputs(state, node),
    dependencies: dependenciesInDeclarationOrder(state, dependencies),
    ...(node.meta.when === undefined
      ? {}
      : {
          when: compileCondition(
            state,
            node.meta.when,
            node.meta.id,
            new Map(),
          ),
        }),
    reduce: Object.freeze({
      handler: handler.id,
      inputs: Object.freeze(inputs),
    }),
  });
}

function compilePublishNode(
  state: CompileState,
  node: Extract<WorkflowNode, { publish: unknown }>,
  index: number,
): WorkflowPublishNodePlan {
  const branchBeforeDraft =
    state.workflow.workflow === "implement-pr" &&
    node.meta.id === "publish-branch" &&
    node.publish.handler === "publish-branch" &&
    index === state.workflow.nodes.length - 2;
  if (!branchBeforeDraft && index !== state.workflow.nodes.length - 1) {
    fail(
      "WF_PUBLISHER_INVALID",
      ["nodes", index],
      "The publish node must be the final workflow node",
    );
  }
  const publisher = state.publishers.get(node.publish.handler);
  if (publisher === undefined) {
    fail(
      "WF_PUBLISHER_INVALID",
      ["nodes", index, "publish", "handler"],
      `Publisher ${node.publish.handler} is not registered`,
    );
  }
  const dependencies = new Map<string, null>();
  if (node.meta.when !== undefined) {
    compileCondition(state, node.meta.when, node.meta.id, dependencies);
  }
  const input = parseResultReference(state, node.publish.input, node.meta.id);
  if (input.path.length > 0) {
    fail(
      "WF_OUTPUT_PATH_INVALID",
      ["nodes", index, "publish", "input"],
      `Publish input ${node.publish.input} must reference a whole named output`,
    );
  }
  if (input.contractId !== publisher.acceptedContract) {
    fail(
      "WF_PUBLISHER_INVALID",
      ["nodes", index, "publish", "input"],
      `Publisher ${publisher.id} accepts ${publisher.acceptedContract}, received ${input.contractId}`,
    );
  }
  addDependency(dependencies, input);
  for (const scope of publisher.requiredScopes) {
    if (!state.workflow.scope.includes(scope)) {
      fail(
        "WF_PUBLISHER_INVALID",
        ["nodes", index, "publish", "handler"],
        `Publisher ${publisher.id} requires scope ${scope}`,
      );
    }
  }
  const [canonicalName, canonical] = canonicalOutput(node);
  if (canonical.contract !== publisher.outputContract) {
    fail(
      "WF_PUBLISHER_INVALID",
      ["nodes", index, "meta", "outputs", canonicalName, "contract"],
      `Publisher ${publisher.id} produces ${publisher.outputContract}, not ${canonical.contract}`,
    );
  }
  return Object.freeze({
    id: node.meta.id,
    type: "publish" as const,
    outputs: compileOutputs(state, node),
    dependencies: dependenciesInDeclarationOrder(state, dependencies),
    ...(node.meta.when === undefined
      ? {}
      : {
          when: compileCondition(
            state,
            node.meta.when,
            node.meta.id,
            new Map(),
          ),
        }),
    publish: Object.freeze({
      handler: publisher.id,
      input,
    }),
  });
}

function topologicalOrder(
  nodes: readonly WorkflowNodePlan[],
  nodeIndex: ReadonlyMap<string, number>,
): readonly string[] {
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node.id, node.dependencies.length);
    for (const dependency of node.dependencies) {
      const list = dependents.get(dependency) ?? [];
      list.push(node.id);
      dependents.set(dependency, list);
    }
  }
  const ready = nodes
    .filter((node) => indegree.get(node.id) === 0)
    .map((node) => node.id);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort((left, right) => nodeIndex.get(left)! - nodeIndex.get(right)!);
    const id = ready.shift()!;
    order.push(id);
    for (const dependent of dependents.get(id) ?? []) {
      const remaining = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, remaining);
      if (remaining === 0) ready.push(dependent);
    }
  }
  if (order.length !== nodes.length) {
    fail(
      "WF_DEPENDENCY_CYCLE",
      ["nodes"],
      "Workflow dependencies contain a cycle",
    );
  }
  return Object.freeze(order);
}

function publicationPlan(
  state: CompileState,
  node: WorkflowPublishNodePlan,
): WorkflowPublicationPlan {
  const publisher = state.publishers.get(node.publish.handler);
  if (publisher === undefined) {
    fail(
      "WF_PUBLISHER_INVALID",
      ["nodes", node.id, "publish", "handler"],
      `Publisher ${node.publish.handler} is not registered`,
    );
  }
  const outputName = Object.entries(node.outputs).find(
    ([, output]) => output.canonical,
  )?.[0];
  if (outputName === undefined) {
    fail(
      "WF_CANONICAL_OUTPUT_INVALID",
      ["nodes", node.id, "meta", "outputs"],
      `Node ${node.id} must declare one canonical output`,
    );
  }
  return Object.freeze({
    nodeId: node.id,
    handler: publisher.id,
    acceptedContract: publisher.acceptedContract,
    outputContract: publisher.outputContract,
    outputName,
    requiredScopes: Object.freeze([...publisher.requiredScopes]),
    freshness: publisher.freshness,
  });
}

function compileNodes(state: CompileState): readonly WorkflowNodePlan[] {
  return Object.freeze(
    state.workflow.nodes.map((node, index) => {
      if ("agent" in node) return compileAgentNode(state, node, index);
      if ("reduce" in node) return compileReduceNode(state, node, index);
      return compilePublishNode(state, node, index);
    }),
  );
}

function edgeCount(nodes: readonly WorkflowNodePlan[]): number {
  return nodes.reduce((total, node) => total + node.dependencies.length, 0);
}

export function compileWorkflow(
  document: unknown,
  options: WorkflowCompileOptions,
): WorkflowPlan {
  let workflow: WorkflowDsl;
  try {
    workflow = parseWorkflowDsl(document);
  } catch (error) {
    if (error instanceof WorkflowSchemaError) throw error;
    throw error;
  }
  const compileRegistry = options.registry ?? WORKFLOW_REGISTRY;
  if (
    workflow.settings.totalTimeoutSeconds >
    compileRegistry.timeouts.workflowSeconds
  ) {
    fail(
      "WF_LIMIT_EXCEEDED",
      ["settings", "totalTimeoutSeconds"],
      `Workflow timeout ${workflow.settings.totalTimeoutSeconds} exceeds the approved ${compileRegistry.timeouts.workflowSeconds}-second limit`,
    );
  }
  if (workflow.nodes.length > compileRegistry.limits.maxNodes) {
    fail(
      "WF_LIMIT_EXCEEDED",
      ["nodes"],
      `Workflow may contain at most ${compileRegistry.limits.maxNodes} nodes`,
    );
  }
  const state = compileState(workflow, options);
  const nodes = compileNodes(state);
  const edges = edgeCount(nodes);
  if (edges > state.registry.limits.maxEdges) {
    fail(
      "WF_LIMIT_EXCEEDED",
      ["nodes"],
      `Workflow may contain at most ${state.registry.limits.maxEdges} dependency edges`,
    );
  }
  const publications = Object.freeze(
    nodes
      .filter(
        (node): node is WorkflowPublishNodePlan => node.type === "publish",
      )
      .map((node) => publicationPlan(state, node)),
  );
  const evaluationOrder = topologicalOrder(nodes, state.nodeIndex);
  const implementation =
    workflow.workflow === "implement" || workflow.workflow === "implement-pr";
  if (!implementation && workflow.scope.includes("worktree")) {
    fail(
      "WF_UNSUPPORTED_SCOPE",
      ["scope"],
      "Only registered Issue implementation flows may use a writable worktree.",
    );
  }
  if (implementation) {
    const expected =
      workflow.workflow === "implement"
        ? ["implement", "publish-branch"]
        : ["implement", "publish-branch", "publish-draft-pr"];
    const writer = nodes.find((node) => node.type === "agent");
    if (
      evaluationOrder.length !== expected.length ||
      evaluationOrder.some((id, index) => id !== expected[index]) ||
      publications.length !== expected.length - 1 ||
      publications.some(
        (publication, index) =>
          publication.handler !== expected[index + 1] ||
          publication.nodeId !== expected[index + 1],
      ) ||
      writer?.agent.sandbox !== "workspace-write"
    ) {
      fail(
        "WF_PUBLISHER_INVALID",
        ["nodes"],
        "An implementation requires one writer followed by its Host publishers.",
      );
    }
  } else
    for (const publication of publications) {
      if (
        evaluationOrder.at(-1) !== publication.nodeId ||
        publication.freshness === "issue-implementation"
      ) {
        fail(
          "WF_PUBLISHER_INVALID",
          ["nodes", publication.nodeId],
          "The publish node must be the final executed node",
        );
      }
    }
  return finalizeWorkflowPlan({
    format: "workflow-plan@1",
    schemaVersion: 2,
    workflowId: workflow.workflow,
    workflowVersion: workflow.version,
    runtime: workflow.runtime,
    scope: Object.freeze([...workflow.scope]),
    snapshotPolicy: "once",
    execution: Object.freeze({
      mode: workflow.settings.execution.mode,
      order: workflow.settings.execution.order,
      failFast: workflow.settings.failFast,
    }),
    nodes,
    evaluationOrder,
    publications,
    limits: Object.freeze({
      maxNodes: state.registry.limits.maxNodes,
      maxEdges: state.registry.limits.maxEdges,
      maxOutputsPerNode: state.registry.limits.maxOutputsPerNode,
      maxContextBytes: state.registry.limits.maxContextBytes,
      workflowTimeoutSeconds: workflow.settings.totalTimeoutSeconds,
    }),
  });
}

export function compileWorkflowYaml(
  source: string,
  options: WorkflowCompileOptions,
): WorkflowPlan {
  let parsed: unknown;
  try {
    parsed = parseYaml(source, { uniqueKeys: true });
  } catch (error) {
    fail(
      "WF_SCHEMA_INVALID",
      [],
      `Workflow YAML could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return compileWorkflow(parsed, options);
}

export function compileWorkflowFromSettings(
  document: unknown,
  settings: RepositorySettings,
): WorkflowPlan {
  return compileWorkflow(document, {
    context: {
      backend: settings.backend,
      mainModel: settings.mainModel,
      subagentModel: settings.subagentModel,
    },
  });
}
