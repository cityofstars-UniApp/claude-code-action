import { randomBytes } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { deepFreeze, type ExecutionPlan } from "./compiler";
import {
  RESULT_MCP_SERVER_ID,
  qualifiedResultToolNames,
} from "../mcp/result-broker";

const RESOURCE_FILE_MODE = 0o644;
const SAFE_SUFFIX = /^[a-z0-9]{4,16}$/;

export function resultMcpSubagentExclusions(
  serverId: string = RESULT_MCP_SERVER_ID,
): readonly string[] {
  return qualifiedResultToolNames(serverId);
}

export function resultMcpDisabledSection(
  serverId: string = RESULT_MCP_SERVER_ID,
): string {
  return `[mcp_servers.${serverId}]\nenabled = false`;
}

const RESULT_TOOL_EXCLUSIONS = resultMcpSubagentExclusions();

export interface ResourceFilePlan {
  readonly path: string;
  readonly content: string;
  readonly mode: number;
}

export interface ResourceInstallPlan {
  readonly promptText: string;
  readonly projectFiles: readonly ResourceFilePlan[];
  readonly homeFiles: readonly ResourceFilePlan[];
  readonly logicalToInstalledAgentName: Readonly<Record<string, string>>;
  readonly logicalToInstalledSkillName: Readonly<Record<string, string>>;
}

export interface PrepareResourcesOptions {
  readonly actionRoot: string;
  readonly plan: ExecutionPlan;
  readonly suffix?: string;
}

export class ResourcePreparationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourcePreparationError";
  }
}

interface LoadedAgent {
  readonly logicalName: string;
  readonly installedName: string;
  readonly tools: readonly string[];
  readonly instructions: string;
}

interface LoadedSkill {
  readonly logicalName: string;
  readonly installedName: string;
  readonly content: string;
}

function randomSuffix(): string {
  return randomBytes(4).toString("hex");
}

function validateSuffix(suffix: string): string {
  if (!SAFE_SUFFIX.test(suffix)) {
    throw new ResourcePreparationError(
      "Resource suffix must be 4-16 lower-case ASCII letters or digits",
    );
  }
  return suffix;
}

function installedName(logicalName: string, suffix: string): string {
  return `${logicalName}-${suffix}`;
}

function assertInsideRoot(
  root: string,
  candidate: string,
  sourcePath: string,
): void {
  const pathFromRoot = relative(root, candidate);
  if (
    pathFromRoot === ".." ||
    pathFromRoot.startsWith(`..${sep}`) ||
    isAbsolute(pathFromRoot)
  ) {
    throw new ResourcePreparationError(
      `Resource path escapes the action root: ${sourcePath}`,
    );
  }
}

async function readResource(
  actionRoot: string,
  sourcePath: string,
): Promise<string> {
  if (sourcePath.length === 0 || isAbsolute(sourcePath)) {
    throw new ResourcePreparationError(
      `Resource path must be relative: ${sourcePath}`,
    );
  }

  try {
    const realRoot = await realpath(actionRoot);
    const candidate = resolve(realRoot, sourcePath);
    assertInsideRoot(realRoot, candidate, sourcePath);
    const realResource = await realpath(candidate);
    assertInsideRoot(realRoot, realResource, sourcePath);
    return await readFile(realResource, "utf8");
  } catch (error) {
    if (error instanceof ResourcePreparationError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new ResourcePreparationError(
      `Unable to read resource ${sourcePath}: ${reason}`,
    );
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderLogicalNames(
  content: string,
  agentNames: Readonly<Record<string, string>>,
  skillNames: Readonly<Record<string, string>>,
): string {
  const replacements = [
    ...Object.entries(agentNames),
    ...Object.entries(skillNames),
  ].sort(([left], [right]) => right.length - left.length);
  let rendered = content;
  for (const [logicalName, installed] of replacements) {
    const matcher = new RegExp(
      `(^|[^a-z0-9-])${escapeRegExp(logicalName)}(?=$|[^a-z0-9-])`,
      "g",
    );
    rendered = rendered.replace(
      matcher,
      (_match, prefix: string) => `${prefix}${installed}`,
    );
  }
  return rendered;
}

function mappingFor(
  logicalNames: readonly string[],
  suffix: string,
  kind: "agent" | "skill",
): Readonly<Record<string, string>> {
  const mapping: Record<string, string> = {};
  const installedNames = new Set<string>();
  for (const logicalName of logicalNames) {
    const installed = installedName(logicalName, suffix);
    if (installedNames.has(installed)) {
      throw new ResourcePreparationError(
        `Duplicate installed ${kind} name: ${installed}`,
      );
    }
    installedNames.add(installed);
    mapping[logicalName] = installed;
  }
  return deepFreeze(mapping);
}

function backendToolsForAgent(
  plan: ExecutionPlan,
  logicalTools: readonly string[],
): readonly string[] {
  const mapped = new Set<string>();
  for (const capability of logicalTools) {
    const tool = plan.tools.find((entry) => entry.capability === capability);
    if (!tool) {
      throw new ResourcePreparationError(
        `Execution plan has no ${plan.backend} mapping for capability ${capability}`,
      );
    }
    for (const backendTool of tool.backendTools) mapped.add(backendTool);
  }
  return Object.freeze([...mapped]);
}

function descriptionFor(content: string, fallback: string): string {
  const heading = /^#\s+(.+?)\s*$/m.exec(content)?.[1]?.trim();
  if (!heading) return fallback;
  return /[.!?]$/.test(heading) ? heading : `${heading}.`;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function markdownAgent(content: {
  readonly installedName: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly instructions: string;
}): string {
  const lines = [
    "---",
    `name: ${content.installedName}`,
    `description: ${yamlString(content.description)}`,
    `tools: ${content.tools.join(", ")}`,
    `disallowedTools: ${RESULT_TOOL_EXCLUSIONS.join(", ")}`,
    "---",
    "",
    content.instructions.trimEnd(),
    "",
  ];
  return lines.join("\n");
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function codexAgent(content: {
  readonly installedName: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly instructions: string;
}): string {
  const shellTool = content.tools.includes("exec_command");
  return [
    `name = ${tomlString(content.installedName)}`,
    `description = ${tomlString(content.description)}`,
    `developer_instructions = ${tomlString(content.instructions.trim())}`,
    "",
    "[features]",
    `shell_tool = ${shellTool ? "true" : "false"}`,
    "apps = false",
    "plugins = false",
    "",
    "# The stdout bridge rejects result-MCP calls from subagent threads even when",
    "# the CLI still advertises this inherited server.",
    resultMcpDisabledSection(),
    "",
  ].join("\n");
}

function file(path: string, content: string): ResourceFilePlan {
  return Object.freeze({ path, content, mode: RESOURCE_FILE_MODE });
}

function freezeResourcePlan(plan: ResourceInstallPlan): ResourceInstallPlan {
  return deepFreeze(plan);
}

export async function prepareResources(
  options: PrepareResourcesOptions,
): Promise<ResourceInstallPlan> {
  const generatedSuffix = validateSuffix(options.suffix ?? randomSuffix());
  const agentNameMap = mappingFor(
    options.plan.agents.subagents.map(({ name }) => name),
    generatedSuffix,
    "agent",
  );
  const skillNameMap = mappingFor(
    options.plan.skills.map(({ id }) => id),
    generatedSuffix,
    "skill",
  );

  const promptSource = await readResource(
    options.actionRoot,
    options.plan.prompt.path,
  );
  const agents = await Promise.all(
    options.plan.agents.subagents.map(
      async (agent): Promise<LoadedAgent> => ({
        logicalName: agent.name,
        installedName: agentNameMap[agent.name]!,
        tools: backendToolsForAgent(options.plan, agent.tools),
        instructions: await readResource(
          options.actionRoot,
          agent.instructions.path,
        ),
      }),
    ),
  );
  const skills = await Promise.all(
    options.plan.skills.map(
      async (skill): Promise<LoadedSkill> => ({
        logicalName: skill.id,
        installedName: skillNameMap[skill.id]!,
        content: await readResource(options.actionRoot, skill.path),
      }),
    ),
  );

  const renderedAgents = agents.map((agent) => ({
    ...agent,
    instructions: renderLogicalNames(
      agent.instructions,
      agentNameMap,
      skillNameMap,
    ),
  }));
  const renderedSkills = skills.map((skill) => ({
    ...skill,
    content: renderLogicalNames(skill.content, agentNameMap, skillNameMap),
  }));

  const projectFiles: ResourceFilePlan[] = [];
  const homeFiles: ResourceFilePlan[] = [];

  for (const agent of renderedAgents) {
    const content = {
      installedName: agent.installedName,
      description: descriptionFor(
        agent.instructions,
        `Installed subagent ${agent.logicalName}`,
      ),
      tools: agent.tools,
      instructions: agent.instructions,
    };
    if (options.plan.backend === "codex") {
      homeFiles.push(
        file(`.codex/agents/${agent.installedName}.toml`, codexAgent(content)),
      );
    } else if (options.plan.backend === "claude") {
      homeFiles.push(
        file(
          `.claude/agents/${agent.installedName}.md`,
          markdownAgent(content),
        ),
      );
    } else {
      projectFiles.push(
        file(
          `.codebuddy/agents/${agent.installedName}.md`,
          markdownAgent(content),
        ),
      );
    }
  }

  for (const skill of renderedSkills) {
    const target =
      options.plan.backend === "claude"
        ? `.claude/skills/${skill.installedName}/SKILL.md`
        : `.agents/skills/${skill.installedName}/SKILL.md`;
    const installed = file(target, skill.content);
    if (options.plan.backend === "claude") {
      homeFiles.push(installed);
    } else {
      projectFiles.push(installed);
    }
  }

  return freezeResourcePlan({
    promptText: renderLogicalNames(promptSource, agentNameMap, skillNameMap),
    projectFiles: Object.freeze(projectFiles),
    homeFiles: Object.freeze(homeFiles),
    logicalToInstalledAgentName: agentNameMap,
    logicalToInstalledSkillName: skillNameMap,
  });
}
