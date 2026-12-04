import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  codebuddyDocsBlocks,
  codebuddyRuntimeEnvironment,
  renderCodebuddyRuntimeEnvironment,
} from "../scripts/codebuddy-docs";
import { repositoryRoot } from "../scripts/generate-docs";

type ActionMetadata = {
  inputs?: Record<string, { default?: string | number | boolean }>;
};

test("the CodeBuddy runtime contract matches the root Action inputs", async () => {
  const action = Bun.YAML.parse(
    await readFile(join(repositoryRoot, "action.yml"), "utf8"),
  ) as ActionMetadata;
  const { apiKey, internetEnvironment, model } = codebuddyRuntimeEnvironment;

  expect(action.inputs?.[apiKey.actionInput]).toBeDefined();
  expect(action.inputs?.[internetEnvironment.actionInput]?.default).toBe(
    internetEnvironment.defaultValue,
  );
  expect(action.inputs?.[model.actionInput]).toBeDefined();
});

test("the generated CodeBuddy block documents credentials, environment, and model routing", () => {
  const block = renderCodebuddyRuntimeEnvironment();

  expect(codebuddyDocsBlocks["codebuddy-runtime-environment"]()).toBe(block);
  expect(block).toContain(
    "Secret `CODEBUDDY_API_KEY` mapped to Action input `codebuddy_api_key`",
  );
  expect(block).toContain(
    "Repository variable `CODEBUDDY_INTERNET_ENVIRONMENT` mapped to Action input `codebuddy_internet_environment`; default `internal`",
  );
  expect(block).toContain("Action input `model`");
  expect(block).toContain("reusable workflow exposes `codebuddy_model`");
  expect(block).toContain("`--model <value>`");
  expect(block).not.toContain("ck_");
});
