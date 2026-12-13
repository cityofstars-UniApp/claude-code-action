import { expect, test } from "bun:test";
import { resolve } from "node:path";

import { loadTriggeredWorkflow } from "../../src/flows/trigger-router";
import { parseRepositorySettings } from "../../src/flows/settings";
import { validateFakePromptDirectory } from "./fake-prompt";
import { loadLocalScenario } from "./scenario";

const root = resolve(import.meta.dir, "../..");

test("comment success scenario uses the real FlowPlan and complete prompt set", async () => {
  const scenario = await loadLocalScenario({
    root,
    flow: "comment",
    case: "success",
  });
  const settings = parseRepositorySettings({
    INPUT_AGENT_BACKEND: "fake",
    INPUT_MODEL: "fake/local",
  });
  const routed = await loadTriggeredWorkflow({
    root,
    context: scenario.context,
    settings,
  });
  expect(routed?.flowId).toBe("comment");
  const prompts = await validateFakePromptDirectory({
    root,
    scenario,
    plan: routed!.plan,
  });
  expect([...prompts.keys()]).toEqual(["comment-agent"]);
});
