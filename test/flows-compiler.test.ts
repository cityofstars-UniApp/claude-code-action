import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { compileFlow } from "../src/flows/compiler";
import { executionPlanSchema } from "../src/flows/plan-schema";
import { parseRepositorySettings } from "../src/flows/settings";

const repositoryRoot = resolve(import.meta.dir, "..");
const allin = "allin-ai/gpt-6.2-sol";
const deepseek = "opencode/deepseek-v4.1-flash";

describe("flow compiler", () => {
  test("compiles comment into a frozen Codex read-only plan", async () => {
    const settings = parseRepositorySettings({
      INPUT_AGENT_BACKEND: "codex",
      INPUT_CODEX_MAIN_MODEL: allin,
      INPUT_CODEX_SUBAGENT_MODEL: deepseek,
      INPUT_TIMEOUT_SECONDS: "300",
    });
    const plan = await compileFlow({
      root: repositoryRoot,
      flowId: "comment",
      settings,
    });

    expect(plan).toMatchObject({
      planVersion: 2,
      flowId: "comment",
      flowVersion: 1,
      backend: "codex",
      workingDirectory: "/agent/workspace",
      readOnly: true,
      timeoutSeconds: 300,
      models: {
        mode: "dual",
        main: { reference: allin, protocol: "responses" },
        subagent: { reference: deepseek, protocol: "responses" },
      },
    });
    expect(plan.scope).toEqual([
      {
        scope: "head",
        sourcePath: "scopes/head",
        mountPath: "/agent/workspace",
        writable: false,
      },
    ]);
    expect(plan.agents.subagents).toEqual([]);
    expect(plan.skills).toEqual([]);
    expect(
      plan.tools.map(({ capability, backendTools }) => [
        capability,
        backendTools,
      ]),
    ).toEqual([
      ["list", ["mcp__workspace__Glob"]],
      ["read", ["mcp__workspace__Read"]],
      ["search", ["mcp__workspace__Grep"]],
    ]);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.scope)).toBe(true);
    expect(Object.isFrozen(plan.scope[0])).toBe(true);
    expect(Object.isFrozen(plan.models)).toBe(true);
    expect(Object.isFrozen(plan.output.itemKinds[0])).toBe(true);
  });

  test("compiles pr-review with Claude native tools and a subagent", async () => {
    const plan = await compileFlow({
      root: repositoryRoot,
      flowId: "pr-review",
      settings: parseRepositorySettings({
        INPUT_AGENT_BACKEND: "claude",
        INPUT_CLAUDE_MAIN_MODEL: deepseek,
        INPUT_CLAUDE_SUBAGENT_MODEL: deepseek,
      }),
    });

    expect(plan.scope.map(({ scope }) => scope)).toEqual(["head", "diff"]);
    expect(plan.agents.main.tools).toEqual(["list", "read", "search"]);
    expect(
      plan.tools.map(({ capability, backendTools }) => [
        capability,
        backendTools,
      ]),
    ).toEqual([
      ["list", ["Glob"]],
      ["read", ["Read"]],
      ["search", ["Grep"]],
    ]);
    expect(plan.agents.subagents).toEqual([
      expect.objectContaining({
        name: "test-coverage-reviewer",
        modelRole: "subagent",
        tools: ["list", "read", "search"],
        instructions: expect.objectContaining({
          path: "flows/agents/test-coverage-reviewer.md",
        }),
      }),
    ]);
    expect(plan.skills).toEqual([
      expect.objectContaining({
        id: "pr-review-checklist",
        path: "flows/skills/pr-review-checklist/SKILL.md",
      }),
    ]);
    expect(plan.output).toMatchObject({
      id: "pr-review-report@1",
      itemKinds: [
        { kind: "summary", fields: ["body"] },
        { kind: "finding", fields: ["path", "line", "body"] },
      ],
    });
    expect(plan.publish).toMatchObject({
      id: "github-pr-review",
      capabilities: {
        resultMcp: "required",
        sourceKind: "review",
        requiredScopes: ["head", "diff"],
        snapshot: "required",
        freshness: "pull-request-required",
        publicationKind: "pr-review-report",
      },
    });
  });

  test("uses one inherited model role for CodeBuddy subagents", async () => {
    const plan = await compileFlow({
      root: repositoryRoot,
      flowId: "pr-review",
      settings: parseRepositorySettings({
        INPUT_AGENT_BACKEND: "codebuddy",
        INPUT_MODEL: "codebuddy-native",
      }),
    });
    expect(plan.models).toEqual({
      mode: "single",
      backend: "codebuddy",
      main: { role: "main", nativeModel: "codebuddy-native" },
      subagent: { role: "subagent", inherits: "main" },
    });
    expect(plan.agents.subagents[0]?.modelRole).toBe("main");
  });

  test("fails model capability validation before producing a plan", async () => {
    await expect(
      compileFlow({
        root: repositoryRoot,
        flowId: "comment",
        settings: parseRepositorySettings({ INPUT_AGENT_BACKEND: "codex" }),
      }),
    ).rejects.toThrow("A main model selection is required");

    await expect(
      compileFlow({
        root: repositoryRoot,
        flowId: "comment",
        settings: parseRepositorySettings({
          INPUT_AGENT_BACKEND: "codex",
          INPUT_CODEX_MAIN_MODEL: "unknown/provider",
          INPUT_CODEX_SUBAGENT_MODEL: allin,
        }),
      }),
    ).rejects.toThrow("Unknown model provider: unknown");

    await expect(
      compileFlow({
        root: repositoryRoot,
        flowId: "comment",
        settings: parseRepositorySettings({
          INPUT_AGENT_BACKEND: "claude",
          INPUT_CLAUDE_MAIN_MODEL: allin,
          INPUT_CLAUDE_SUBAGENT_MODEL: allin,
        }),
      }),
    ).rejects.toThrow("does not support the messages protocol");
  });

  test("serializes as a strict function-free JSON plan", async () => {
    const plan = await compileFlow({
      root: repositoryRoot,
      flowId: "comment",
      settings: parseRepositorySettings({
        INPUT_AGENT_BACKEND: "codex",
        INPUT_CODEX_MAIN_MODEL: allin,
        INPUT_CODEX_SUBAGENT_MODEL: deepseek,
      }),
    });
    const serialized = JSON.parse(JSON.stringify(plan)) as typeof plan;

    expect(executionPlanSchema.safeParse(serialized).success).toBe(true);
    expect(JSON.stringify(serialized)).toBe(JSON.stringify(plan));
    expect(
      executionPlanSchema.safeParse({
        ...serialized,
        dynamicImport: () => import("../src/flows/run-flow"),
      }).success,
    ).toBe(false);
    const hiddenSymbol = Symbol("hidden");
    expect(
      executionPlanSchema.safeParse({
        ...plan,
        [hiddenSymbol]: () => import("../src/flows/run-flow"),
      }).success,
    ).toBe(false);
    expect(
      executionPlanSchema.safeParse({
        ...plan,
        output: { ...plan.output, [hiddenSymbol]: "hidden" },
      }).success,
    ).toBe(false);
  });
});
