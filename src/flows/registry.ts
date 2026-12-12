import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  FLOW_IDS,
  TOOL_CAPABILITIES,
  agentIdSchema,
  flowConfigSchema,
  flowIdSchema,
  outputIdSchema,
  promptIdSchema,
  publishIdSchema,
  skillIdSchema,
  type FlowConfig,
  type FlowId,
  type AgentBackend,
  type ToolCapability,
} from "./schema";
import {
  COMMENT_REPLY_CONTRACT_ID,
  PR_REVIEW_REPORT_CONTRACT_ID,
} from "../mcp/result-contracts";
import {
  REVIEW_CANDIDATES_CONTRACT_ID,
  REVIEW_JUDGE_REPORT_CONTRACT_ID,
} from "./review-stage-contracts";
import type { WorkflowScope, WorkflowTool } from "./workflow-schema";
import {
  OUTPUT_REGISTRATIONS,
  PUBLISH_REGISTRATIONS,
  findResultPublicationRegistration,
  validateResultPublicationCatalog,
  type OutputContractDescriptor,
  type PublisherPlan,
} from "./result-publication";

export interface ResourceRegistration {
  readonly id: string;
  readonly path: string;
  readonly description: string;
}

export interface FlowRegistration {
  readonly id: FlowId;
  readonly configPath: string;
  readonly readOnly: boolean;
  readonly description: string;
}

export type OutputRegistration = OutputContractDescriptor;
export type PublishRegistration = PublisherPlan;

export interface ToolMapping {
  readonly capability: ToolCapability;
  readonly tools: readonly string[];
  readonly constraint: string;
}

export interface BackendRegistration {
  readonly id: AgentBackend;
  readonly modelRoles: "main-and-subagent" | "single";
  readonly nativeSubagents: boolean;
  readonly sessionResume: boolean;
  readonly tools: readonly ToolMapping[];
}

export interface ResolvedFlowDefinition {
  readonly flow: FlowRegistration;
  readonly config: FlowConfig;
  readonly prompt: ResourceRegistration;
  readonly agents: {
    readonly main: {
      readonly name: "main";
      readonly tools: readonly ToolCapability[];
    };
    readonly subagents: readonly {
      readonly name: string;
      readonly tools: readonly ToolCapability[];
      readonly resource: ResourceRegistration;
    }[];
  };
  readonly skills: readonly ResourceRegistration[];
  readonly output: OutputRegistration;
  readonly publish: PublishRegistration;
}

export class FlowRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowRegistryError";
  }
}

function freezeEntries<T extends object>(entries: readonly T[]): readonly T[] {
  return Object.freeze(entries.map((entry) => Object.freeze(entry)));
}

export const FLOW_REGISTRATIONS: readonly FlowRegistration[] = freezeEntries([
  {
    id: "comment",
    configPath: "config/flows/comment.yml",
    readOnly: true,
    description:
      "Answers one Issue, pull request, or review-thread comment from a read-only repository snapshot.",
  },
  {
    id: "pr-review",
    configPath: "config/flows/pr-review.yml",
    readOnly: true,
    description:
      "Reviews a pull request head and its diff, with optional native subagent delegation.",
  },
  {
    id: "pr-review-multi",
    configPath: "config/flows/pr-review-multi.yml",
    readOnly: true,
    description:
      "Runs the host-owned Router, specialist, Normalizer, and Judge review pipeline.",
  },
]);

export const PROMPT_REGISTRATIONS: readonly ResourceRegistration[] =
  freezeEntries([
    {
      id: "comment-reply",
      path: "flows/prompts/comment-reply.md",
      description: "Main prompt for the comment flow.",
    },
    {
      id: "pr-review",
      path: "flows/prompts/pr-review.md",
      description: "Main prompt for the pull request review flow.",
    },
  ]);

export const AGENT_REGISTRATIONS: readonly ResourceRegistration[] =
  freezeEntries([
    {
      id: "test-coverage-reviewer",
      path: "flows/agents/test-coverage-reviewer.md",
      description:
        "Native subagent instructions for checking regression and test coverage.",
    },
  ]);

export const SKILL_REGISTRATIONS: readonly ResourceRegistration[] =
  freezeEntries([
    {
      id: "pr-review-checklist",
      path: "flows/skills/pr-review-checklist/SKILL.md",
      description:
        "Checklist for verifying findings, line anchors, and duplicate findings.",
    },
  ]);

function mapping(
  capability: ToolCapability,
  tools: readonly string[],
  constraint: string,
): ToolMapping {
  return Object.freeze({
    capability,
    tools: Object.freeze([...tools]),
    constraint,
  });
}

export const BACKEND_REGISTRATIONS: readonly BackendRegistration[] =
  freezeEntries([
    {
      id: "codex",
      modelRoles: "main-and-subagent",
      nativeSubagents: true,
      sessionResume: true,
      tools: Object.freeze([
        mapping(
          "list",
          ["mcp__workspace__Glob"],
          "Uses the host-owned workspace Glob tool.",
        ),
        mapping(
          "read",
          ["mcp__workspace__Read"],
          "Uses the host-owned workspace Read tool.",
        ),
        mapping(
          "search",
          ["mcp__workspace__Grep"],
          "Uses the host-owned workspace Grep tool with structured arguments.",
        ),
        mapping(
          "write",
          ["apply_patch"],
          "Uses the native apply_patch tool without requiring shell access.",
        ),
        mapping(
          "shell.exec",
          ["exec_command"],
          "Requires sandboxed command execution.",
        ),
      ]),
    },
    {
      id: "claude",
      modelRoles: "main-and-subagent",
      nativeSubagents: true,
      sessionResume: true,
      tools: Object.freeze([
        mapping("list", ["Glob"], "Native file-pattern tool."),
        mapping("read", ["Read"], "Native file-read tool."),
        mapping("search", ["Grep"], "Native content-search tool."),
        mapping(
          "write",
          ["Write", "Edit"],
          "Available only in worktree scope.",
        ),
        mapping(
          "shell.exec",
          ["Bash"],
          "Requires sandboxed command execution.",
        ),
      ]),
    },
    {
      id: "codebuddy",
      modelRoles: "single",
      nativeSubagents: true,
      sessionResume: true,
      tools: Object.freeze([
        mapping("list", ["Glob"], "Native file-pattern tool."),
        mapping("read", ["Read"], "Native file-read tool."),
        mapping("search", ["Grep"], "Native content-search tool."),
        mapping(
          "write",
          ["Write", "Edit"],
          "Available only in worktree scope.",
        ),
        mapping(
          "shell.exec",
          ["Bash"],
          "Requires sandboxed command execution.",
        ),
      ]),
    },
  ]);

function registrationById<T extends { readonly id: string }>(
  values: readonly T[],
  id: string,
  label: string,
): T {
  const registration = values.find((value) => value.id === id);
  if (!registration) {
    throw new FlowRegistryError(`Unknown ${label} registration: ${id}`);
  }
  return registration;
}

function flowById(id: FlowId): FlowRegistration {
  return registrationById(FLOW_REGISTRATIONS, id, "flow");
}

export function findPromptRegistration(id: string): ResourceRegistration {
  return registrationById(PROMPT_REGISTRATIONS, id, "prompt");
}

export function findAgentRegistration(id: string): ResourceRegistration {
  return registrationById(AGENT_REGISTRATIONS, id, "agent");
}

export function findSkillRegistration(id: string): ResourceRegistration {
  return registrationById(SKILL_REGISTRATIONS, id, "skill");
}

export function findBackendRegistration(
  backend: AgentBackend,
): BackendRegistration {
  return registrationById(BACKEND_REGISTRATIONS, backend, "backend");
}

function formatValidationError(label: string, error: z.ZodError): string {
  const details = error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
  return `${label}: ${details}`;
}

export function parseFlowConfig(
  value: unknown,
  label = "flow config",
): FlowConfig {
  const parsed = flowConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new FlowRegistryError(formatValidationError(label, parsed.error));
  }
  return parsed.data;
}

function ensureRelativePath(path: string, label: string): void {
  if (!path || isAbsolute(path) || path.includes("\0")) {
    throw new FlowRegistryError(`${label} must be a non-empty relative path`);
  }
  const normalized = path.replaceAll("\\", "/");
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new FlowRegistryError(`${label} must stay within the action root`);
  }
}

export function actionPath(root: string, relativePath: string): string {
  ensureRelativePath(relativePath, "registered resource path");
  const actionRoot = resolve(root);
  const target = resolve(actionRoot, relativePath);
  const fromRoot = relative(actionRoot, target);
  if (
    fromRoot === ".." ||
    fromRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromRoot)
  ) {
    throw new FlowRegistryError(
      `registered resource path escapes the action root: ${relativePath}`,
    );
  }
  return target;
}

async function assertResourceExists(
  root: string,
  registration: ResourceRegistration,
  label: string,
): Promise<void> {
  const path = actionPath(root, registration.path);
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      throw new Error("not a regular file");
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new FlowRegistryError(
      `${label} ${registration.id} is missing at ${registration.path}: ${reason}`,
    );
  }
}

export async function assertRegisteredResources(root: string): Promise<void> {
  await Promise.all([
    ...PROMPT_REGISTRATIONS.map((entry) =>
      assertResourceExists(root, entry, "prompt"),
    ),
    ...AGENT_REGISTRATIONS.map((entry) =>
      assertResourceExists(root, entry, "agent"),
    ),
    ...SKILL_REGISTRATIONS.map((entry) =>
      assertResourceExists(root, entry, "skill"),
    ),
  ]);
}

export async function loadFlowConfig(
  root: string,
  flowId: FlowId,
): Promise<FlowConfig> {
  const registration = flowById(flowId);
  const path = actionPath(root, registration.configPath);
  let value: unknown;
  try {
    value = Bun.YAML.parse(await readFile(path, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new FlowRegistryError(
      `Unable to read ${registration.configPath}: ${reason}`,
    );
  }
  return parseFlowConfig(value, registration.configPath);
}

export async function loadFlowDefinition(
  root: string,
  flowId: FlowId,
): Promise<ResolvedFlowDefinition> {
  const flow = flowById(flowId);
  const config = await loadFlowConfig(root, flow.id);
  const prompt = findPromptRegistration(config.prompt);
  let resultPublication;
  try {
    resultPublication = findResultPublicationRegistration(
      flow.id,
      config.output,
      config.publish,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new FlowRegistryError(reason);
  }
  const output = resultPublication.output;
  const publish = resultPublication.publisher;

  if (flow.readOnly && config.scope.includes("worktree")) {
    throw new FlowRegistryError(
      `Flow ${flow.id} is read-only and cannot select worktree scope`,
    );
  }

  const agents = Object.entries(config.agents.subagents).map(
    ([name, definition]) => ({
      name,
      tools: definition.tools,
      resource: findAgentRegistration(name),
    }),
  );
  const skills = config.skills.map(findSkillRegistration);

  await assertResourceExists(root, prompt, "prompt");
  for (const agent of agents) {
    await assertResourceExists(root, agent.resource, "agent");
  }
  for (const skill of skills) {
    await assertResourceExists(root, skill, "skill");
  }

  return Object.freeze({
    flow,
    config,
    prompt,
    agents: Object.freeze({
      main: Object.freeze({
        name: "main" as const,
        tools: Object.freeze([...config.agents.main.tools]),
      }),
      subagents: freezeEntries(agents),
    }),
    skills: freezeEntries(skills),
    output,
    publish,
  });
}

export function validateRegistrationCatalog(): void {
  validateResultPublicationCatalog();
  const grouped = [
    ["flow", FLOW_REGISTRATIONS],
    ["prompt", PROMPT_REGISTRATIONS],
    ["agent", AGENT_REGISTRATIONS],
    ["skill", SKILL_REGISTRATIONS],
    ["output", OUTPUT_REGISTRATIONS],
    ["publish", PUBLISH_REGISTRATIONS],
    ["backend", BACKEND_REGISTRATIONS],
  ] as const;
  for (const [label, entries] of grouped) {
    const ids = entries.map(({ id }) => id);
    if (new Set(ids).size !== ids.length) {
      throw new FlowRegistryError(`Duplicate ${label} registration ID`);
    }
  }

  if (FLOW_REGISTRATIONS.length !== FLOW_IDS.length) {
    throw new FlowRegistryError(
      "Every supported flow must have a registration",
    );
  }
  for (const backend of BACKEND_REGISTRATIONS) {
    const capabilities = backend.tools.map(({ capability }) => capability);
    if (
      capabilities.length !== TOOL_CAPABILITIES.length ||
      TOOL_CAPABILITIES.some((capability) => !capabilities.includes(capability))
    ) {
      throw new FlowRegistryError(
        `Backend ${backend.id} must map every logical capability exactly once`,
      );
    }
  }
  promptIdSchema.parse(PROMPT_REGISTRATIONS[0]?.id);
  agentIdSchema.parse(AGENT_REGISTRATIONS[0]?.id);
  skillIdSchema.parse(SKILL_REGISTRATIONS[0]?.id);
  outputIdSchema.parse(OUTPUT_REGISTRATIONS[0]?.id);
  publishIdSchema.parse(PUBLISH_REGISTRATIONS[0]?.id);
  flowIdSchema.parse(FLOW_REGISTRATIONS[0]?.id);
}

validateRegistrationCatalog();

export type WorkflowPathType =
  | "null"
  | "boolean"
  | "number"
  | "string"
  | "array"
  | "object"
  | "unknown";

export const WORKFLOW_V2_IDS = ["comment", "pr-review"] as const;
export type WorkflowV2Id = (typeof WORKFLOW_V2_IDS)[number];

export interface WorkflowRegistration {
  readonly id: WorkflowV2Id;
  readonly description: string;
  readonly configPath: string;
}

export interface WorkflowPromptRegistration extends ResourceRegistration {}

export interface WorkflowAgentRegistration {
  readonly id: string;
  readonly description: string;
}

export interface WorkflowContractRegistration {
  readonly id: string;
  readonly rootType: WorkflowPathType;
  readonly pathTypes: Readonly<Record<string, WorkflowPathType>>;
}

export interface WorkflowToolRegistration {
  readonly id: WorkflowTool;
  readonly readOnly: boolean;
  readonly worktreeOnly: boolean;
}

export interface WorkflowBackendRegistration {
  readonly id: AgentBackend;
  readonly modelRoles: readonly ("main" | "subagent")[];
  readonly tools: readonly WorkflowTool[];
}

export interface WorkflowHandlerRegistration {
  readonly id: string;
  readonly inputContracts: Readonly<Record<string, string | readonly string[]>>;
  readonly outputContract: string;
}

export interface WorkflowPublisherRegistration {
  readonly id: string;
  readonly acceptedContract: string;
  readonly outputContract: string;
  readonly requiredScopes: readonly WorkflowScope[];
  readonly freshness: "pull-request-if-present" | "pull-request-required";
}

export interface WorkflowLimitsRegistration {
  readonly maxNodes: number;
  readonly maxEdges: number;
  readonly maxOutputsPerNode: number;
  readonly maxContextBytes: number;
}

export interface WorkflowTimeoutLimitsRegistration {
  readonly workflowSeconds: number;
  readonly agentSeconds: number;
  readonly reduceSeconds: number;
  readonly publishSeconds: number;
}

export interface WorkflowRegistry {
  readonly workflows: readonly WorkflowRegistration[];
  readonly prompts: readonly WorkflowPromptRegistration[];
  readonly agents: readonly WorkflowAgentRegistration[];
  readonly skills: readonly ResourceRegistration[];
  readonly contracts: readonly WorkflowContractRegistration[];
  readonly tools: readonly WorkflowToolRegistration[];
  readonly backends: readonly WorkflowBackendRegistration[];
  readonly handlers: readonly WorkflowHandlerRegistration[];
  readonly publishers: readonly WorkflowPublisherRegistration[];
  readonly limits: WorkflowLimitsRegistration;
  readonly timeouts: WorkflowTimeoutLimitsRegistration;
}

const REVIEW_SELECTION_CONTRACT_ID = "review-selection@1";
const NORMALIZED_CANDIDATES_CONTRACT_ID = "normalized-candidates@1";
const PUBLICATION_RESULT_CONTRACT_ID = "publication-result@1";

function workflowEntry<T extends object>(value: T): T {
  return Object.freeze(value);
}

function workflowEntries<T extends object>(values: readonly T[]): readonly T[] {
  return Object.freeze(values.map(workflowEntry));
}

function pathTypes(
  values: Readonly<Record<string, WorkflowPathType>>,
): Readonly<Record<string, WorkflowPathType>> {
  return Object.freeze({ ...values });
}

const WORKFLOW_LIMITS: WorkflowLimitsRegistration = Object.freeze({
  maxNodes: 32,
  maxEdges: 256,
  maxOutputsPerNode: 16,
  maxContextBytes: 2 * 1024 * 1024,
});

export const WORKFLOW_TIMEOUT_LIMITS: WorkflowTimeoutLimitsRegistration =
  Object.freeze({
    workflowSeconds: 3_600,
    agentSeconds: 1_800,
    reduceSeconds: 120,
    publishSeconds: 120,
  });

export const WORKFLOW_REGISTRY: WorkflowRegistry = Object.freeze({
  workflows: workflowEntries<WorkflowRegistration>([
    {
      id: "comment",
      description:
        "Answers one entity comment with a validated conversation reply.",
      configPath: "config/flows/v2/comment.yml",
    },
    {
      id: "pr-review",
      description:
        "Runs the declarative Router, specialists, Judge and publication graph.",
      configPath: "config/flows/v2/pr-review.yml",
    },
  ]),
  prompts: workflowEntries<WorkflowPromptRegistration>([
    {
      id: "comment-reply",
      path: "flows/prompts/comment-reply.md",
      description: "Declarative comment reply prompt.",
    },
    {
      id: "review-router",
      path: "prompts/review/router.md",
      description: "Review Router prompt.",
    },
    {
      id: "review-correctness",
      path: "prompts/review/correctness.md",
      description: "Correctness specialist prompt.",
    },
    {
      id: "review-compatibility",
      path: "prompts/review/compatibility.md",
      description: "Compatibility specialist prompt.",
    },
    {
      id: "review-tests",
      path: "prompts/review/tests.md",
      description: "Tests specialist prompt.",
    },
    {
      id: "review-security",
      path: "prompts/review/security.md",
      description: "Security specialist prompt.",
    },
    {
      id: "review-performance",
      path: "prompts/review/performance.md",
      description: "Performance specialist prompt.",
    },
    {
      id: "review-documentation",
      path: "prompts/review/documentation.md",
      description: "Documentation specialist prompt.",
    },
    {
      id: "review-duplication",
      path: "prompts/review/duplication.md",
      description: "Duplication specialist prompt.",
    },
    {
      id: "review-judge",
      path: "prompts/review/judge.md",
      description: "Review Judge prompt.",
    },
  ]),
  agents: workflowEntries<WorkflowAgentRegistration>([
    { id: "comment", description: "Comment reply agent identity." },
    { id: "router", description: "Review routing agent identity." },
    { id: "correctness", description: "Correctness specialist identity." },
    { id: "compatibility", description: "Compatibility specialist identity." },
    { id: "tests", description: "Tests specialist identity." },
    { id: "security", description: "Security specialist identity." },
    { id: "performance", description: "Performance specialist identity." },
    { id: "documentation", description: "Documentation specialist identity." },
    { id: "duplication", description: "Duplication specialist identity." },
    { id: "judge", description: "Review Judge identity." },
  ]),
  skills: workflowEntries<ResourceRegistration>([
    {
      id: "pr-review-checklist",
      path: "flows/skills/pr-review-checklist/SKILL.md",
      description: "Repository review checklist.",
    },
  ]),
  contracts: workflowEntries<WorkflowContractRegistration>([
    {
      id: COMMENT_REPLY_CONTRACT_ID,
      rootType: "object",
      pathTypes: pathTypes({
        reply: "object",
        "reply.kind": "string",
        "reply.body": "string",
      }),
    },
    {
      id: REVIEW_SELECTION_CONTRACT_ID,
      rootType: "object",
      pathTypes: pathTypes({
        correctness: "boolean",
        compatibility: "boolean",
        tests: "boolean",
        security: "boolean",
        performance: "boolean",
        documentation: "boolean",
        duplication: "boolean",
      }),
    },
    {
      id: REVIEW_CANDIDATES_CONTRACT_ID,
      rootType: "object",
      pathTypes: pathTypes({
        summary: "string",
        findings: "array",
        "findings.0.path": "string",
        "findings.0.line": "number",
        "findings.0.lineEnd": "number",
        "findings.0.severity": "string",
        "findings.0.category": "string",
        "findings.0.title": "string",
        "findings.0.body": "string",
        "findings.0.evidence": "array",
        "findings.0.confidence": "number",
      }),
    },
    {
      id: NORMALIZED_CANDIDATES_CONTRACT_ID,
      rootType: "object",
      pathTypes: pathTypes({
        version: "number",
        reports: "array",
        candidates: "array",
        stats: "object",
        "stats.inputReports": "number",
        "stats.inputCandidates": "number",
        "stats.outputCandidates": "number",
      }),
    },
    {
      id: REVIEW_JUDGE_REPORT_CONTRACT_ID,
      rootType: "object",
      pathTypes: pathTypes({
        version: "number",
        summary: "string",
        accepted: "array",
        rejected: "array",
        coverage: "object",
        "coverage.degraded": "boolean",
        "coverage.missingRoles": "array",
        "coverage.notes": "string",
      }),
    },
    {
      id: PR_REVIEW_REPORT_CONTRACT_ID,
      rootType: "object",
      pathTypes: pathTypes({
        summary: "object",
        "summary.kind": "string",
        "summary.body": "string",
        findings: "array",
        "findings.0.kind": "string",
        "findings.0.path": "string",
        "findings.0.line": "number",
        "findings.0.body": "string",
      }),
    },
    {
      id: PUBLICATION_RESULT_CONTRACT_ID,
      rootType: "object",
      pathTypes: pathTypes({
        version: "number",
        provider: "string",
        status: "string",
        repositoryId: "number",
        repositoryFullName: "string",
        pullRequestNumber: "number",
        publicationKey: "string",
        marker: "string",
        reportDigest: "string",
        commitId: "string",
        baseSha: "string",
        reviewId: "number",
        reviewUrl: "string",
        reviewCommitId: "string",
        workflowId: "string",
        workflowVersion: "number",
        workflowRunId: "string",
        attemptIndex: "number",
        triggerKind: "string",
        triggerIdentity: "string",
        createAttempts: "number",
        startedAt: "string",
        completedAt: "string",
        errorCode: "string",
        warnings: "array",
        event: "string",
        findingCount: "number",
      }),
    },
  ]),
  tools: workflowEntries<WorkflowToolRegistration>([
    { id: "read", readOnly: true, worktreeOnly: false },
    { id: "glob", readOnly: true, worktreeOnly: false },
    { id: "grep", readOnly: true, worktreeOnly: false },
    { id: "write", readOnly: false, worktreeOnly: true },
  ]),
  backends: workflowEntries<WorkflowBackendRegistration>([
    {
      id: "codex",
      modelRoles: ["main", "subagent"],
      tools: ["read", "glob", "grep", "write"],
    },
    {
      id: "claude",
      modelRoles: ["main", "subagent"],
      tools: ["read", "glob", "grep", "write"],
    },
    {
      id: "codebuddy",
      modelRoles: ["main"],
      tools: ["read", "glob", "grep", "write"],
    },
  ]),
  handlers: workflowEntries<WorkflowHandlerRegistration>([
    {
      id: "review-normalizer@1",
      inputContracts: {
        candidates: [REVIEW_CANDIDATES_CONTRACT_ID],
      },
      outputContract: NORMALIZED_CANDIDATES_CONTRACT_ID,
    },
    {
      id: "review-report-compiler@1",
      inputContracts: {
        report: REVIEW_JUDGE_REPORT_CONTRACT_ID,
        candidates: NORMALIZED_CANDIDATES_CONTRACT_ID,
      },
      outputContract: PR_REVIEW_REPORT_CONTRACT_ID,
    },
  ]),
  publishers: workflowEntries<WorkflowPublisherRegistration>([
    {
      id: "github-reply",
      acceptedContract: COMMENT_REPLY_CONTRACT_ID,
      outputContract: PUBLICATION_RESULT_CONTRACT_ID,
      requiredScopes: ["head"],
      freshness: "pull-request-if-present",
    },
    {
      id: "github-pr-review",
      acceptedContract: PR_REVIEW_REPORT_CONTRACT_ID,
      outputContract: PUBLICATION_RESULT_CONTRACT_ID,
      requiredScopes: ["head", "diff"],
      freshness: "pull-request-required",
    },
  ]),
  timeouts: WORKFLOW_TIMEOUT_LIMITS,
  limits: WORKFLOW_LIMITS,
});

function assertUniqueWorkflowIds(
  label: string,
  values: readonly { readonly id: string }[],
): void {
  const ids = values.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) {
    throw new FlowRegistryError(`Duplicate workflow ${label} registration ID`);
  }
}

export function validateWorkflowRegistry(
  registry: WorkflowRegistry = WORKFLOW_REGISTRY,
): void {
  assertUniqueWorkflowIds("workflow", registry.workflows);
  assertUniqueWorkflowIds("prompt", registry.prompts);
  assertUniqueWorkflowIds("agent", registry.agents);
  assertUniqueWorkflowIds("skill", registry.skills);
  assertUniqueWorkflowIds("contract", registry.contracts);
  assertUniqueWorkflowIds("tool", registry.tools);
  assertUniqueWorkflowIds("backend", registry.backends);
  assertUniqueWorkflowIds("handler", registry.handlers);
  assertUniqueWorkflowIds("publisher", registry.publishers);

  for (const workflow of registry.workflows) {
    if (
      !/^config\/flows\/[^/]+(?:\/[^/]+)*\.ya?ml$/i.test(workflow.configPath)
    ) {
      throw new FlowRegistryError(
        `Workflow ${workflow.id} must use a relative config/flows YAML path`,
      );
    }
    if (
      workflow.configPath.includes("..") ||
      workflow.configPath.includes("\\") ||
      workflow.configPath.startsWith("/")
    ) {
      throw new FlowRegistryError(
        `Workflow ${workflow.id} has an unsafe config path`,
      );
    }
  }

  const contractIds = new Set(registry.contracts.map(({ id }) => id));
  for (const handler of registry.handlers) {
    if (!contractIds.has(handler.outputContract)) {
      throw new FlowRegistryError(
        `Workflow handler ${handler.id} has unknown output contract ${handler.outputContract}`,
      );
    }
    for (const expected of Object.values(handler.inputContracts)) {
      for (const contractId of Array.isArray(expected)
        ? expected
        : [expected]) {
        if (!contractIds.has(contractId)) {
          throw new FlowRegistryError(
            `Workflow handler ${handler.id} has unknown input contract ${contractId}`,
          );
        }
      }
    }
  }
  for (const publisher of registry.publishers) {
    if (!contractIds.has(publisher.acceptedContract)) {
      throw new FlowRegistryError(
        `Workflow publisher ${publisher.id} has unknown accepted contract ${publisher.acceptedContract}`,
      );
    }
    if (!contractIds.has(publisher.outputContract)) {
      throw new FlowRegistryError(
        `Workflow publisher ${publisher.id} has unknown output contract ${publisher.outputContract}`,
      );
    }
  }
  for (const [name, value] of Object.entries(registry.limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new FlowRegistryError(
        `Workflow limit ${name} must be a positive safe integer`,
      );
    }
  }
  for (const [name, value] of Object.entries(registry.timeouts)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new FlowRegistryError(
        `Workflow timeout limit ${name} must be a positive safe integer`,
      );
    }
  }
}

validateWorkflowRegistry();
