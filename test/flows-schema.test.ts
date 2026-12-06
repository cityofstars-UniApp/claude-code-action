import { describe, expect, test } from "bun:test";
import {
  FLOW_CONFIG_FIELD_METADATA,
  REPOSITORY_SETTINGS_FIELD_METADATA,
  flowConfigSchema,
  repositorySettingsSchema,
  type FlowConfig,
  type RepositorySettings,
} from "../src/flows/schema";
import { parseRepositorySettings } from "../src/flows/settings";

function config(overrides: Partial<FlowConfig> = {}): unknown {
  return {
    schemaVersion: 1,
    version: 1,
    scope: ["head"],
    prompt: "comment-reply",
    agents: {
      main: { tools: ["list", "read", "search"] },
      subagents: {},
    },
    skills: [],
    output: "comment-reply@1",
    publish: "github-reply",
    ...overrides,
  };
}

describe("flow configuration schema", () => {
  test("accepts the checked-in read-only shape", () => {
    expect(flowConfigSchema.parse(config())).toMatchObject({
      schemaVersion: 1,
      scope: ["head"],
      output: "comment-reply@1",
      publish: "github-reply",
    });
  });

  test("rejects unknown fields instead of passing them to a driver", () => {
    expect(
      flowConfigSchema.safeParse({ ...(config() as object), model: "extra" })
        .success,
    ).toBe(false);
    expect(
      flowConfigSchema.safeParse({
        ...(config() as object),
        agents: {
          main: { tools: ["read"], mcp: ["unsafe"] },
          subagents: {},
        },
      }).success,
    ).toBe(false);
  });

  test.each([
    [[], "at least one scope"],
    [["base"], "must include head"],
    [["diff"], "must include head"],
    [["head", "head"], "entries must be unique"],
    [["worktree", "head"], "worktree must be the only selected scope"],
  ])("rejects invalid scope combinations %#", (scope, message) => {
    const parsed = flowConfigSchema.safeParse(
      config({ scope: scope as never }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(
        parsed.error.issues.some((issue) => issue.message.includes(message)),
      ).toBe(true);
    }
  });

  test("derives write permission from worktree scope", () => {
    const readOnly = flowConfigSchema.safeParse(
      config({
        agents: {
          main: { tools: ["read", "write"] },
          subagents: {},
        },
      }),
    );
    expect(readOnly.success).toBe(false);

    const writable = flowConfigSchema.safeParse({
      ...(config() as object),
      scope: ["worktree"],
      agents: {
        main: { tools: ["read", "write"] },
        subagents: {},
      },
    });
    expect(writable.success).toBe(true);
  });

  test("rejects duplicate logical resources", () => {
    const parsed = flowConfigSchema.safeParse(
      config({
        skills: ["pr-review-checklist", "pr-review-checklist"],
        agents: {
          main: { tools: ["read", "read"] },
          subagents: {},
        },
      }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map(({ message }) => message)).toEqual(
        expect.arrayContaining([
          "tools must be unique",
          "skills must be unique",
        ]),
      );
    }
  });
});

describe("repository settings schema", () => {
  const settings: RepositorySettings = {
    backend: "codebuddy",
    mainModel: "hunyuan-main",
    subagentModel: "hunyuan-main",
    timeoutSeconds: 60,
    diagnosticMode: "summary",
  };

  test("requires CodeBuddy subagents to inherit the main model", () => {
    expect(repositorySettingsSchema.safeParse(settings).success).toBe(true);
    expect(
      repositorySettingsSchema.safeParse({
        ...settings,
        subagentModel: "different-model",
      }).success,
    ).toBe(false);
  });

  test("parses backend-specific action inputs and freezes the result", () => {
    const parsed = parseRepositorySettings({
      INPUT_AGENT_BACKEND: "codex",
      INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
      INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      INPUT_TIMEOUT_SECONDS: "120",
      INPUT_DIAGNOSTIC_MODE: "full",
    });
    expect(parsed).toEqual({
      backend: "codex",
      mainModel: "allin-ai/gpt-6.2-sol",
      subagentModel: "opencode/deepseek-v4.1-flash",
      timeoutSeconds: 120,
      diagnosticMode: "full",
    });
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  test("uses defaults and one CodeBuddy model input", () => {
    expect(parseRepositorySettings({})).toMatchObject({
      backend: "codex",
      mainModel: null,
      subagentModel: null,
      timeoutSeconds: 1_800,
      diagnosticMode: "summary",
    });
    expect(
      parseRepositorySettings({
        INPUT_AGENT_BACKEND: "codebuddy",
        INPUT_MODEL: "codebuddy-native",
      }),
    ).toMatchObject({
      backend: "codebuddy",
      mainModel: "codebuddy-native",
      subagentModel: "codebuddy-native",
    });
  });

  test.each([
    [{ INPUT_AGENT_BACKEND: "other" }, "agent_backend"],
    [{ INPUT_TIMEOUT_SECONDS: "0" }, "timeout_seconds"],
    [{ INPUT_TIMEOUT_SECONDS: "1.5" }, "timeout_seconds"],
    [{ INPUT_DIAGNOSTIC_MODE: "verbose" }, "diagnostic_mode"],
  ])("rejects invalid repository input %#", (inputs, message) => {
    expect(() => parseRepositorySettings(inputs)).toThrow(message);
  });
});

test("documentation metadata names every public schema field", () => {
  expect(
    FLOW_CONFIG_FIELD_METADATA.filter(({ name }) => !name.includes(".")).map(
      ({ name }) => name,
    ),
  ).toEqual([
    "schemaVersion",
    "version",
    "scope",
    "prompt",
    "agents",
    "skills",
    "output",
    "publish",
  ]);
  expect(REPOSITORY_SETTINGS_FIELD_METADATA.map(({ name }) => name)).toEqual([
    "backend",
    "mainModel",
    "subagentModel",
    "timeoutSeconds",
    "diagnosticMode",
  ]);
});
