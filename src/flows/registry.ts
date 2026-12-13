import { isAbsolute, relative, resolve, sep } from "node:path";

import type { AgentBackend } from "./schema";
import {
  COMMENT_REPLY_CONTRACT_ID,
  PR_REVIEW_REPORT_CONTRACT_ID,
} from "../mcp/result-contracts";
import {
  REVIEW_CANDIDATES_CONTRACT_ID,
  REVIEW_JUDGE_REPORT_CONTRACT_ID,
} from "./review-stage-contracts";
import type { WorkflowScope, WorkflowTool } from "./workflow-schema";

export interface ResourceRegistration {
  readonly id: string;
  readonly path: string;
  readonly description: string;
}

export class FlowRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowRegistryError";
  }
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
    workflowSeconds: 7_200,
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
      configPath: "config/flows/comment.yml",
    },
    {
      id: "pr-review",
      description:
        "Runs the declarative Router, specialists, Judge and publication graph.",
      configPath: "config/flows/pr-review.yml",
    },
  ]),
  prompts: workflowEntries<WorkflowPromptRegistration>([
    {
      id: "comment-agent",
      path: "config/prompts/comment/comment-agent.md",
      description: "Declarative comment reply prompt.",
    },
    {
      id: "router",
      path: "config/prompts/pr-review/router.md",
      description: "Review Router prompt.",
    },
    {
      id: "review-correctness",
      path: "config/prompts/pr-review/review-correctness.md",
      description: "Correctness specialist prompt.",
    },
    {
      id: "review-compatibility",
      path: "config/prompts/pr-review/review-compatibility.md",
      description: "Compatibility specialist prompt.",
    },
    {
      id: "review-tests",
      path: "config/prompts/pr-review/review-tests.md",
      description: "Tests specialist prompt.",
    },
    {
      id: "review-security",
      path: "config/prompts/pr-review/review-security.md",
      description: "Security specialist prompt.",
    },
    {
      id: "review-performance",
      path: "config/prompts/pr-review/review-performance.md",
      description: "Performance specialist prompt.",
    },
    {
      id: "review-documentation",
      path: "config/prompts/pr-review/review-documentation.md",
      description: "Documentation specialist prompt.",
    },
    {
      id: "review-duplication",
      path: "config/prompts/pr-review/review-duplication.md",
      description: "Duplication specialist prompt.",
    },
    {
      id: "judge",
      path: "config/prompts/pr-review/judge.md",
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
      path: "config/skills/pr-review-checklist/SKILL.md",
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
    {
      id: "fake",
      modelRoles: ["main", "subagent"],
      tools: ["read", "glob", "grep"],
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
