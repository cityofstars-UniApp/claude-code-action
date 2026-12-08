import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { compileFlow, type ExecutionPlan } from "../src/flows/compiler";
import {
  prepareResources,
  ResourcePreparationError,
  type ResourceFilePlan,
} from "../src/flows/resources";
import { parseRepositorySettings } from "../src/flows/settings";
import {
  RESULT_MCP_SERVER_ID,
  qualifiedResultToolNames,
} from "../src/mcp/result-broker";

const repositoryRoot = resolve(import.meta.dir, "..");
const suffix = "a1b2c3d4";
const installedAgent = `test-coverage-reviewer-${suffix}`;
const installedSkill = `pr-review-checklist-${suffix}`;
const resultToolExclusions =
  qualifiedResultToolNames(RESULT_MCP_SERVER_ID).join(", ");

async function reviewPlan(
  backend: "codex" | "claude" | "codebuddy",
): Promise<ExecutionPlan> {
  const settings =
    backend === "codex"
      ? parseRepositorySettings({
          INPUT_AGENT_BACKEND: backend,
          INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
          INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
        })
      : backend === "claude"
        ? parseRepositorySettings({
            INPUT_AGENT_BACKEND: backend,
            INPUT_CLAUDE_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
            INPUT_CLAUDE_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
          })
        : parseRepositorySettings({
            INPUT_AGENT_BACKEND: backend,
            INPUT_MODEL: "codebuddy-native",
          });
  return compileFlow({ root: repositoryRoot, flowId: "pr-review", settings });
}

function fileAt(
  files: readonly ResourceFilePlan[],
  path: string,
): ResourceFilePlan {
  const found = files.find((file) => file.path === path);
  expect(found).toBeDefined();
  return found!;
}

describe("flow resource preparation", () => {
  test("renders Codex resources and maps logical names to a safe task suffix", async () => {
    const plan = await reviewPlan("codex");
    const resources = await prepareResources({
      actionRoot: repositoryRoot,
      plan,
      suffix,
    });

    const agentPath = `.codex/agents/${installedAgent}.toml`;
    const skillPath = `.agents/skills/${installedSkill}/SKILL.md`;
    expect(resources.logicalToInstalledAgentName).toEqual({
      "test-coverage-reviewer": installedAgent,
    });
    expect(resources.logicalToInstalledSkillName).toEqual({
      "pr-review-checklist": installedSkill,
    });
    expect(resources.projectFiles.map((file) => file.path)).toEqual([
      skillPath,
    ]);
    expect(resources.homeFiles.map((file) => file.path)).toEqual([agentPath]);
    expect(resources.promptText).toContain(installedAgent);

    expect(resources.promptText).not.toMatch(
      /test-coverage-reviewer(?!-a1b2c3d4)/,
    );

    const agent = fileAt(resources.homeFiles, agentPath);
    expect(agent.mode).toBe(0o644);
    expect(agent.content).toContain(`name = "${installedAgent}"`);
    expect(agent.content).toContain("developer_instructions =");
    expect(agent.content).toContain("shell_tool = false");
    expect(agent.content).toContain(
      `[mcp_servers.${RESULT_MCP_SERVER_ID}]\nenabled = false`,
    );
    expect(agent.content).not.toContain("model =");

    const skill = fileAt(resources.projectFiles, skillPath);
    expect(skill.content).toContain(`name: ${installedSkill}`);
    expect(Object.isFrozen(resources)).toBe(true);
    expect(Object.isFrozen(resources.projectFiles)).toBe(true);
    expect(Object.isFrozen(resources.projectFiles[0])).toBe(true);
    expect(Object.isFrozen(resources.logicalToInstalledAgentName)).toBe(true);
  });

  test("installs Claude skills only in the isolated home config", async () => {
    const plan = await reviewPlan("claude");
    const resources = await prepareResources({
      actionRoot: repositoryRoot,
      plan,
      suffix,
    });

    const agentPath = `.claude/agents/${installedAgent}.md`;
    const skillPath = `.claude/skills/${installedSkill}/SKILL.md`;
    expect(resources.projectFiles).toEqual([]);
    expect(resources.homeFiles.map((file) => file.path)).toEqual([
      agentPath,
      skillPath,
    ]);

    const agent = fileAt(resources.homeFiles, agentPath);
    expect(agent.content).toStartWith("---\n");
    expect(agent.content).toContain(`name: ${installedAgent}`);
    expect(agent.content).toContain('description: "Test coverage reviewer."');
    expect(agent.content).toContain("tools: Glob, Read, Grep");
    expect(agent.content).toContain(`disallowedTools: ${resultToolExclusions}`);
    expect(agent.content).not.toContain("\nmodel:");
  });

  test("installs CodeBuddy project resources and filters result tools from the subagent", async () => {
    const plan = await reviewPlan("codebuddy");
    const resources = await prepareResources({
      actionRoot: repositoryRoot,
      plan,
      suffix,
    });

    const agentPath = `.codebuddy/agents/${installedAgent}.md`;
    const skillPath = `.agents/skills/${installedSkill}/SKILL.md`;
    expect(resources.projectFiles.map((file) => file.path)).toEqual([
      agentPath,
      skillPath,
    ]);
    expect(resources.homeFiles).toEqual([]);

    const agent = fileAt(resources.projectFiles, agentPath);
    expect(agent.content).toContain("tools: Glob, Read, Grep");
    expect(agent.content).toContain(`disallowedTools: ${resultToolExclusions}`);
    expect(fileAt(resources.projectFiles, skillPath).content).toContain(
      `name: ${installedSkill}`,
    );
  });

  test("returns only the rendered prompt for a flow without native resources", async () => {
    const plan = await compileFlow({
      root: repositoryRoot,
      flowId: "comment",
      settings: parseRepositorySettings({
        INPUT_AGENT_BACKEND: "codex",
        INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
        INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      }),
    });
    const resources = await prepareResources({
      actionRoot: repositoryRoot,
      plan,
      suffix,
    });

    expect(resources.promptText).toContain("# Reply to the triggering comment");
    expect(resources.projectFiles).toEqual([]);
    expect(resources.homeFiles).toEqual([]);
    expect(resources.logicalToInstalledAgentName).toEqual({});
    expect(resources.logicalToInstalledSkillName).toEqual({});
  });

  test("does not discover target repository config files", async () => {
    const resources = await prepareResources({
      actionRoot: repositoryRoot,
      plan: await reviewPlan("codex"),
      suffix,
    });
    const paths = resources.projectFiles.map((file) => file.path);

    expect(paths).not.toContain(".codex/config.toml");
    expect(paths).not.toContain(".claude/settings.json");
    expect(paths).not.toContain(".codebuddy/settings.json");
    expect(paths).not.toContain(".mcp.json");
    expect(
      paths.every(
        (path) =>
          path.startsWith(".codex/agents/") ||
          path.startsWith(".agents/skills/"),
      ),
    ).toBe(true);
  });

  test("rejects unsafe suffixes and source paths outside the action root", async () => {
    const plan = await reviewPlan("codex");
    await expect(
      prepareResources({
        actionRoot: repositoryRoot,
        plan,
        suffix: "../escape",
      }),
    ).rejects.toBeInstanceOf(ResourcePreparationError);
    await expect(
      prepareResources({
        actionRoot: repositoryRoot,
        plan,
        suffix: "UPPERCASE",
      }),
    ).rejects.toThrow("lower-case ASCII");

    const escapedPlan = {
      ...plan,
      prompt: { ...plan.prompt, path: "../outside.md" },
    } as ExecutionPlan;
    await expect(
      prepareResources({
        actionRoot: repositoryRoot,
        plan: escapedPlan,
        suffix,
      }),
    ).rejects.toThrow("escapes the action root");
  });

  test("fails closed when a subagent requests an unmapped capability", async () => {
    const plan = await reviewPlan("codex");
    const incompletePlan = {
      ...plan,
      tools: plan.tools.filter(({ capability }) => capability !== "read"),
    } as ExecutionPlan;

    await expect(
      prepareResources({
        actionRoot: repositoryRoot,
        plan: incompletePlan,
        suffix,
      }),
    ).rejects.toThrow("no codex mapping for capability read");
  });
});
