import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  BACKEND_CANDIDATES,
  resolveSdkModule,
} from "../base-action/src/backends/registry";
import { AGENT_BACKENDS } from "../src/flows/schema";
import { parseRepositorySettings } from "../src/flows/settings";
import {
  MANAGED_AGENT_PINS,
  requiredManagedHostRuntimes,
} from "../src/managed-agent";

const root = join(import.meta.dir, "..");

describe("fake backend identity", () => {
  test("registers fake as a builtin managed backend", () => {
    expect(AGENT_BACKENDS).toContain("fake");
    expect(BACKEND_CANDIDATES.fake).toMatchObject({
      backend: "fake",
      sdkLocation: "builtin",
      cliVersion: "local-fake@1",
    });
    expect(MANAGED_AGENT_PINS.fake).toMatchObject({
      backend: "fake",
      runtime: "builtin",
      cliVersion: "local-fake@1",
      credentialNames: [],
    });
    expect(() => resolveSdkModule("fake")).toThrow(
      "fake uses a builtin runtime and has no SDK module",
    );
  });

  test("requires only Bun for the fake backend host runtime", () => {
    expect(requiredManagedHostRuntimes("fake")).toEqual(["bun"]);
    expect(requiredManagedHostRuntimes("codex")).toEqual([
      "bun",
      "npm",
      "node",
    ]);
    expect(requiredManagedHostRuntimes("claude")).toEqual([
      "bun",
      "npm",
      "node",
    ]);
    expect(requiredManagedHostRuntimes("codebuddy")).toEqual([
      "bun",
      "npm",
      "node",
    ]);
  });
  test("normalizes fake models to fake/local and rejects provider models", () => {
    expect(
      parseRepositorySettings({ INPUT_AGENT_BACKEND: "fake" }),
    ).toMatchObject({
      backend: "fake",
      mainModel: "fake/local",
      subagentModel: "fake/local",
    });
    expect(
      parseRepositorySettings({
        INPUT_AGENT_BACKEND: "fake",
        INPUT_MODEL: "fake/local",
      }),
    ).toMatchObject({
      mainModel: "fake/local",
      subagentModel: "fake/local",
    });
    expect(() =>
      parseRepositorySettings({
        INPUT_AGENT_BACKEND: "fake",
        INPUT_MODEL: "codex/not-fake",
      }),
    ).toThrow("Fake backend model must be fake/local");
    expect(() =>
      parseRepositorySettings({
        INPUT_AGENT_BACKEND: "fake",
        INPUT_CODEX_MAIN_MODEL: "openai/gpt-test",
      }),
    ).toThrow("Fake backend does not accept provider model inputs");
  });

  test("does not expose fake in hosted workflow selectors", () => {
    const workflowRoot = join(root, ".github/workflows");
    for (const name of readdirSync(workflowRoot).filter((file) =>
      file.endsWith(".yml"),
    )) {
      const source = readFileSync(join(workflowRoot, name), "utf8");
      expect(source, name).not.toMatch(/agent_backend:\s*fake\b/);
      expect(source, name).not.toMatch(/\|\s*fake\b|\bfake\s*\|/);
    }
  });
});
