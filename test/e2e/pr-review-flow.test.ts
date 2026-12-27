import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { loadTriggeredWorkflow } from "../../src/flows/trigger-router";
import { parseRepositorySettings } from "../../src/flows/settings";
import { validateFakePromptDirectory } from "./fake-prompt";
import { loadLocalScenario } from "./scenario";

const root = resolve(import.meta.dir, "../..");

describe("PR review local scenarios", () => {
  for (const caseName of [
    "missing-result-recovered",
    "finding-only-recovered",
    "issue-181",
    "duplicate-summary-recovered",
    "invalid-item-corrected",
    "multiple-findings",
    "one-finding",
    "no-findings",
    "invalid-result",
    "resume",
    "stale-head",
  ] as const) {
    test(`${caseName} uses the real PR review plan and complete prompt set`, async () => {
      const scenario = await loadLocalScenario({
        root,
        flow: "pr-review",
        case: caseName,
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
      expect(routed?.flowId).toBe("pr-review");
      const prompts = await validateFakePromptDirectory({
        root,
        scenario,
        plan: routed!.plan,
      });
      expect(
        [...prompts.keys()].filter((key) => !key.endsWith(".resume")).sort(),
      ).toEqual(
        routed!.plan.nodes
          .filter((node) => node.type === "agent")
          .map((node) => node.id)
          .sort(),
      );
    });
  }
});
