import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  renderFlowConfigFields,
  renderFlowCliCommands,
  renderFlowExamples,
  renderFlowIndex,
  renderFlowToolMappings,
  renderOutputAndPublishMappings,
  renderRegisteredResources,
  renderRepositorySettings,
} from "../scripts/flow-docs";
import { repositoryRoot, syncGeneratedDocs } from "../scripts/generate-docs";

test("flow documentation is generated from runtime declarations", async () => {
  expect(renderFlowIndex()).toContain("`comment`");
  expect(renderFlowIndex()).toContain("`pr-review`");
  expect(renderFlowConfigFields()).toContain("`agents.main.tools`");
  expect(renderRepositorySettings()).toContain(
    "`codex_subagent_model`, `claude_subagent_model`, `model (codebuddy, inherited)`",
  );
  expect(await renderFlowExamples(repositoryRoot)).toContain(
    "output: pr-review-report@1",
  );
  expect(await renderRegisteredResources(resolve(repositoryRoot))).toContain(
    "`flows/skills/pr-review-checklist/SKILL.md`",
  );
  expect(renderFlowToolMappings()).toContain("`mcp__workspace__Read`");
  expect(renderFlowToolMappings()).toContain("`mcp__workspace__Glob`");
  expect(renderFlowToolMappings()).toContain("`mcp__workspace__Grep`");
  expect(renderFlowToolMappings()).toContain("`Glob`");
  expect(renderOutputAndPublishMappings()).toContain("`github-pr-review`");
});

test("flow CLI examples include every backend-specific server and session mode", () => {
  const examples = renderFlowCliCommands();
  const row = (backend: string, mode: string) =>
    examples
      .split("\n")
      .find((line) => line.startsWith(`| \`${backend}\` | \`${mode}\` |`)) ??
    "";

  const codex = row("codex", "start");
  expect(codex).toContain("mcp_servers.workspace.required=true");
  expect(codex).toContain("mcp_servers.result.required=true");
  expect(codex).toContain(
    'mcp_servers.workspace.enabled_tools=["Glob","Read","Grep"]',
  );
  expect(codex).toContain(
    'mcp_servers.result.enabled_tools=["submit_result","update_result"]',
  );
  expect(codex).not.toContain("--ephemeral");

  for (const backend of ["claude", "codebuddy"] as const) {
    const start = row(backend, "start");
    expect(start).toContain("Glob,Read,Grep");
    expect(start).toContain("mcp__result__submit_result");
    expect(start).toContain("mcp__result__update_result");
    expect(start).not.toContain("mcp__workspace__");
    expect(start).not.toContain("--no-session-persistence");
    expect(row(backend, "resume")).toContain("--resume session-id");
  }
});

test("flows documentation page is current", async () => {
  const stale = await syncGeneratedDocs(repositoryRoot, "check");
  expect(stale, `Run bun run docs:generate:\n${stale.join("\n")}`).toEqual([]);
});
