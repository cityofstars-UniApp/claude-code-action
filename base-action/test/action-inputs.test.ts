#!/usr/bin/env bun

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  collectActionInputs,
  readActionInput,
  requiresTrustedHostContext,
} from "../src/action-inputs";
import { normalizeAgentInputs } from "../src/compat/legacy-inputs";

const roots: string[] = [];
let configCounter = 0;

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "action-inputs-"));
  roots.push(root);
  return root;
}

function writeAgentConfig(root: string): string {
  configCounter++;
  const path = join(root, `agent-config-${configCounter}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      policy: { profile: "workspace-write" },
    }),
  );
  return path;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("collectActionInputs", () => {
  test("copies known inputs only and keeps raw values", () => {
    const collected = collectActionInputs({
      INPUT_PROMPT: "hello",
      INPUT_AGENT_BACKEND: "",
      INPUT_CAPTURE_NATIVE_OUTPUT: "false",
      ANTHROPIC_MODEL: "claude-model",
      CLAUDE_WORKING_DIR: "/workspace",
      UNRELATED_SECRET: "ghp_not-an-input",
      CLAUDE_CODE_OAUTH_TOKEN: "not-an-input-name",
    });

    expect(collected).toEqual({
      INPUT_PROMPT: "hello",
      INPUT_AGENT_BACKEND: "",
      INPUT_CAPTURE_NATIVE_OUTPUT: "false",
      ANTHROPIC_MODEL: "claude-model",
      CLAUDE_WORKING_DIR: "/workspace",
    });
    expect(Object.isFrozen(collected)).toBe(true);
    expect("UNRELATED_SECRET" in collected).toBe(false);
    expect("CLAUDE_CODE_OAUTH_TOKEN" in collected).toBe(false);
  });

  test("reading never falls back to process.env", () => {
    const collected = collectActionInputs({ INPUT_PROMPT: "snapshot" });
    expect(collected.INPUT_PROMPT).toBe("snapshot");
    expect(collected.INPUT_PROMPT_FILE).toBeUndefined();
  });
});

describe("readActionInput", () => {
  test("prefers the exact field and reports its source", () => {
    expect(
      readActionInput({ INPUT_PROMPT: "env", prompt: "explicit" }, "prompt"),
    ).toEqual({ value: "explicit", source: "explicit" });
    expect(readActionInput({ INPUT_PROMPT: "env" }, "prompt")).toEqual({
      value: "env",
      source: "env",
    });
    expect(
      readActionInput({ INPUT_PROMPT: "   ", prompt: "" }, "prompt"),
    ).toEqual({ source: "default" });
  });
});

describe("requiresTrustedHostContext", () => {
  const cases: readonly [Readonly<Record<string, string>>, boolean][] = [
    [{}, false],
    [{ INPUT_PROMPT: "hello" }, false],
    [{ INPUT_AGENT_BACKEND: "cc" }, false],
    [{ INPUT_AGENT_BACKEND: "claude" }, false],
    [{ INPUT_AGENT_BACKEND: "codex" }, true],
    [{ INPUT_AGENT_BACKEND: "codebuddy" }, true],
    // An unknown backend is the normalizer's error, not a host requirement.
    [{ INPUT_AGENT_BACKEND: "bogus" }, false],
    [{ INPUT_AGENT_CONFIG: "/tmp/agent.json" }, true],
    [{ INPUT_EXECUTION_FORMAT: "normalized-v1" }, true],
    [{ INPUT_EXECUTION_FORMAT: "legacy-claude" }, false],
    [{ INPUT_INSTALL_POLICY: "managed" }, true],
    [{ INPUT_INSTALL_POLICY: "auto" }, false],
    [{ INPUT_CAPTURE_NATIVE_OUTPUT: "true" }, true],
    [{ INPUT_CAPTURE_NATIVE_OUTPUT: "false" }, false],
    [{ INPUT_AGENT_ARGS: "[]" }, false],
    [{ INPUT_AGENT_ARGS: '["--sandbox","read-only"]' }, true],
    [{ INPUT_WORKING_DIRECTORY: "/tmp/workspace" }, true],
    [{ INPUT_OUTPUT_SCHEMA_FILE: "/tmp/schema.json" }, true],
    [{ INPUT_RESUME_SESSION: '{"backend":"claude","id":"s"}' }, true],
    // Legacy Claude tag mode may use a model override without the new contract.
    [{ INPUT_MODEL: "claude-model" }, false],
    [{ INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol" }, true],
    [{ INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash" }, true],
    [{ INPUT_CLAUDE_MAIN_MODEL: "opencode/deepseek-v4.1-flash" }, true],
    [{ INPUT_CLAUDE_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash" }, true],
    // `timeout_seconds` is not part of the generic contract selection.
    [{ INPUT_TIMEOUT_SECONDS: "60" }, false],
  ];

  for (const [inputs, expected] of cases) {
    test(`${JSON.stringify(inputs)} -> ${expected}`, () => {
      expect(requiresTrustedHostContext(inputs)).toBe(expected);
    });
  }

  test("agrees with normalizeAgentInputs on which contract is selected", async () => {
    const root = makeRoot();
    const config = writeAgentConfig(root);
    const cases: readonly Readonly<Record<string, string>>[] = [
      {},
      { INPUT_PROMPT: "hello" },
      { INPUT_AGENT_BACKEND: "cc", INPUT_PROMPT: "hello" },
      { INPUT_AGENT_BACKEND: "claude", INPUT_PROMPT: "hello" },
      { INPUT_TIMEOUT_SECONDS: "60", INPUT_PROMPT: "hello" },
      {
        INPUT_AGENT_BACKEND: "codex",
        INPUT_PROMPT: "hello",
        INPUT_AGENT_CONFIG: config,
      },
      {
        INPUT_AGENT_BACKEND: "codebuddy",
        INPUT_PROMPT: "hello",
        INPUT_AGENT_CONFIG: config,
      },
      {
        INPUT_AGENT_BACKEND: "claude",
        INPUT_MODEL: "claude-model",
        INPUT_PROMPT: "hello",
        INPUT_AGENT_CONFIG: config,
      },
      // Inline agent prompts need the entry-derived run-owned path.
      {
        INPUT_AGENT_CONFIG: config,
        INPUT_PROMPT: "hello",
        INPUT_PROMPT_FILE: "",
      },
    ];

    for (const inputs of cases) {
      const normalized = await normalizeAgentInputs(inputs, {
        cwd: root,
        generatedPromptPath: join(root, "run-prompt.txt"),
      });
      expect(requiresTrustedHostContext(inputs)).toBe(
        normalized.mode === "agent",
      );
    }
  });
});
