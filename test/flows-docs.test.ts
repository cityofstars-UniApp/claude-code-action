import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  renderFlowConfigFields,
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

test("flows documentation page is current", async () => {
  const stale = await syncGeneratedDocs(repositoryRoot, "check");
  expect(stale, `Run bun run docs:generate:\n${stale.join("\n")}`).toEqual([]);
});
