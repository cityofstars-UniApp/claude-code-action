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

export interface OutputItemKind {
  readonly kind: string;
  readonly fields: readonly string[];
}

export interface OutputRegistration {
  readonly id: string;
  readonly flowIds: readonly FlowId[];
  readonly publishIds: readonly string[];
  readonly itemKinds: readonly OutputItemKind[];
  readonly wholeRule: string;
  readonly description: string;
}

export interface PublishRegistration {
  readonly id: string;
  readonly flowIds: readonly FlowId[];
  readonly targetKinds: readonly string[];
  readonly description: string;
}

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

export const OUTPUT_REGISTRATIONS: readonly OutputRegistration[] =
  freezeEntries([
    {
      id: "comment-reply@1",
      flowIds: FLOW_IDS.filter((flowId) => flowId === "comment"),
      publishIds: Object.freeze(["github-reply"]),
      itemKinds: Object.freeze([
        Object.freeze({ kind: "reply", fields: Object.freeze(["body"]) }),
      ]),
      wholeRule: "Requires exactly one valid reply item.",
      description:
        "A single reply body for the original Issue, pull request conversation, or review thread.",
    },
    {
      id: "pr-review-report@1",
      flowIds: FLOW_IDS.filter((flowId) => flowId === "pr-review"),
      publishIds: Object.freeze(["github-pr-review"]),
      itemKinds: Object.freeze([
        Object.freeze({ kind: "summary", fields: Object.freeze(["body"]) }),
        Object.freeze({
          kind: "finding",
          fields: Object.freeze(["path", "line", "body"]),
        }),
      ]),
      wholeRule:
        "Requires one summary and zero or more findings with valid right-side diff anchors.",
      description:
        "A review summary and line-anchored findings for a pull request COMMENT review.",
    },
  ]);

export const PUBLISH_REGISTRATIONS: readonly PublishRegistration[] =
  freezeEntries([
    {
      id: "github-reply",
      flowIds: Object.freeze(["comment"]),
      targetKinds: Object.freeze([
        "issue-conversation",
        "pull-request-conversation",
        "review-thread",
      ]),
      description:
        "Publishes a validated reply to the host-bound original GitHub conversation.",
    },
    {
      id: "github-pr-review",
      flowIds: Object.freeze(["pr-review"]),
      targetKinds: Object.freeze(["pull-request-review"]),
      description:
        "Publishes one freshness-checked COMMENT review with inline findings.",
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

export function findOutputRegistration(id: string): OutputRegistration {
  return registrationById(OUTPUT_REGISTRATIONS, id, "output");
}

export function findPublishRegistration(id: string): PublishRegistration {
  return registrationById(PUBLISH_REGISTRATIONS, id, "publish");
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

function assertFlowOwnership(
  flow: FlowRegistration,
  output: OutputRegistration,
  publish: PublishRegistration,
): void {
  if (!output.flowIds.includes(flow.id)) {
    throw new FlowRegistryError(
      `Output ${output.id} is not registered for flow ${flow.id}`,
    );
  }
  if (!publish.flowIds.includes(flow.id)) {
    throw new FlowRegistryError(
      `Publisher ${publish.id} is not registered for flow ${flow.id}`,
    );
  }
  if (!output.publishIds.includes(publish.id)) {
    throw new FlowRegistryError(
      `Output ${output.id} is not compatible with publisher ${publish.id}`,
    );
  }
}

export async function loadFlowDefinition(
  root: string,
  flowId: FlowId,
): Promise<ResolvedFlowDefinition> {
  const flow = flowById(flowId);
  const config = await loadFlowConfig(root, flow.id);
  const prompt = findPromptRegistration(config.prompt);
  const output = findOutputRegistration(config.output);
  const publish = findPublishRegistration(config.publish);
  assertFlowOwnership(flow, output, publish);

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
