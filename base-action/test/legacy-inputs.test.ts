#!/usr/bin/env bun

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import {
  normalizeAgentInputs,
  type NormalizedAgentInputs,
  type NormalizedLegacyInputs,
  type NormalizedNewInputs,
} from "../src/compat/legacy-inputs";
import { ContractValidationError } from "../src/contracts";

/* --------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------ */

let tempRoots: string[] = [];
let configCounter = 0;

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "legacy-inputs-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function writeConfig(
  root: string,
  overrides: Record<string, unknown> = {},
): string {
  configCounter++;
  const path = join(root, `agent-config-${configCounter}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      policy: { profile: "workspace-write" },
      ...overrides,
    }),
  );
  return path;
}

function writeFile(root: string, name: string, content = "x"): string {
  const path = join(root, name);
  writeFileSync(path, content);
  return path;
}

function runOptions(root: string) {
  return { cwd: root, generatedPromptPath: join(root, "run-prompt.txt") };
}

async function expectContractError(
  run: () => Promise<unknown>,
  code: ContractValidationError["code"] = "INVALID_INPUT",
): Promise<ContractValidationError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(ContractValidationError);
    const contractError = error as ContractValidationError;
    expect(contractError.code).toBe(code);
    return contractError;
  }
  throw new Error("expected a ContractValidationError, but none was thrown");
}

function asLegacy(result: NormalizedAgentInputs): NormalizedLegacyInputs {
  expect(result.mode).toBe("legacy-claude");
  return result as NormalizedLegacyInputs;
}

function asAgent(result: NormalizedAgentInputs): NormalizedNewInputs {
  expect(result.mode).toBe("agent");
  return result as NormalizedNewInputs;
}

/* --------------------------------------------------------------------------
 * Legacy selection
 * ------------------------------------------------------------------------ */

describe("legacy Claude selection", () => {
  test("empty inputs keep the legacy contract without a request", async () => {
    const root = makeRoot();
    const result = asLegacy(await normalizeAgentInputs({}, { cwd: root }));

    expect(result.backend).toBe("claude");
    expect(result.legacyOptions).toEqual({});
    expect(result.promptIntent).toBeUndefined();
    expect(result.sources.backend).toBe("default");
    expect("request" in result).toBe(false);
  });

  test("agent_backend claude and cc stay on the legacy path", async () => {
    const root = makeRoot();
    for (const backend of ["claude", "cc", "CLAUDE"]) {
      const result = asLegacy(
        await normalizeAgentInputs({ agent_backend: backend }, { cwd: root }),
      );
      expect(result.backend).toBe("claude");
      expect(result.sources.backend).toBe("explicit");
    }
  });

  test("default-valued generic inputs do not select the new contract", async () => {
    const root = makeRoot();
    const result = asLegacy(
      await normalizeAgentInputs(
        {
          agent_args: "[]",
          install_policy: "auto",
          capture_native_output: "false",
          execution_format: "auto",
        },
        { cwd: root },
      ),
    );

    expect(result.mode).toBe("legacy-claude");
    expect(result.legacyOptions.claudeArgs).toBeUndefined();
  });

  test("legacy claude_args is carried verbatim and legacy inputs still work", async () => {
    const root = makeRoot();
    const claudeArgs =
      '--model sonnet --allowedTools "Bash(git:*)" --max-turns 3';
    const result = asLegacy(
      await normalizeAgentInputs(
        {
          prompt: "do it",
          claude_args: claudeArgs,
          ANTHROPIC_MODEL: "claude-sonnet",
          settings: "{}",
          plugins: "a@market",
          plugin_marketplaces: "https://example.com/m.git",
        },
        { cwd: root },
      ),
    );

    expect(result.legacyOptions.claudeArgs).toBe(claudeArgs);
    expect(result.legacyOptions.model).toBe("claude-sonnet");
    expect(result.legacyOptions.settings).toBe("{}");
    expect(result.legacyOptions.plugins).toBe("a@market");
  });

  test("legacy inline prompt uses the runner temp or falls back to the OS temp", async () => {
    const root = makeRoot();
    const runnerTemp = join(root, "runner temp with spaces");
    for (const temp of [undefined, runnerTemp]) {
      const result = asLegacy(
        await normalizeAgentInputs(
          { prompt: "do it", RUNNER_TEMP: temp },
          { cwd: root },
        ),
      );
      expect(result.promptIntent).toEqual({
        kind: "inline",
        text: "do it",
        requestFile: join(temp ?? tmpdir(), "claude-action", "prompt.txt"),
      });
    }
  });

  test("legacy prompt and prompt_file remain mutually exclusive", async () => {
    const root = makeRoot();
    for (const raw of [
      { prompt: "inline-secret-marker", prompt_file: "file-secret-marker" },
      {
        INPUT_PROMPT: "inline-secret-marker",
        INPUT_PROMPT_FILE: "file-secret-marker",
      },
    ]) {
      const error = await expectContractError(() =>
        normalizeAgentInputs(raw, { cwd: root }),
      );
      expect(error.message).toContain("prompt");
      expect(error.message).not.toContain("secret-marker");
    }
  });

  test("opaque legacy claude_args preserves unknown options and whitespace", async () => {
    const root = makeRoot();
    const claudeArgs = '  --future-option="x y"  --model sonnet\n';
    const result = asLegacy(
      await normalizeAgentInputs({ claude_args: claudeArgs }, { cwd: root }),
    );
    expect(result.legacyOptions.claudeArgs).toBe(claudeArgs);
  });

  test("an explicit timeout is available on the legacy path", async () => {
    const root = makeRoot();
    const result = asLegacy(
      await normalizeAgentInputs({ timeout_seconds: "60" }, { cwd: root }),
    );

    expect(result.timeoutSeconds).toBe(60);
    expect(result.sources.timeoutSeconds).toBe("explicit");
  });

  test("invalid timeouts are rejected", async () => {
    const root = makeRoot();
    for (const value of ["0", "-1", "1.5", "abc"]) {
      await expectContractError(() =>
        normalizeAgentInputs({ timeout_seconds: value }, { cwd: root }),
      );
    }
  });

  test("INPUT_* values report an env source; public names report explicit", async () => {
    const root = makeRoot();
    const viaEnv = asLegacy(
      await normalizeAgentInputs({ INPUT_AGENT_ARGS: "[]" }, { cwd: root }),
    );
    expect(viaEnv.sources.agentArgs).toBe("env");

    const viaExplicit = asLegacy(
      await normalizeAgentInputs({ agent_args: "[]" }, { cwd: root }),
    );
    expect(viaExplicit.sources.agentArgs).toBe("explicit");
  });
});

/* --------------------------------------------------------------------------
 * New-contract selection and request shape
 * ------------------------------------------------------------------------ */

describe("agent contract selection", () => {
  test("codex and codebuddy always select the new contract and need a profile", async () => {
    const root = makeRoot();
    for (const backend of ["codex", "codebuddy"] as const) {
      await expectContractError(() =>
        normalizeAgentInputs(
          { agent_backend: backend, prompt: "do it" },
          runOptions(root),
        ),
      );
    }
  });

  test("a codex request defaults timeout to 1800 and normalizes the format", async () => {
    const root = makeRoot();
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          prompt: "do it",
        },
        runOptions(root),
      ),
    );

    expect(result.backend).toBe("codex");
    expect(result.request.timeoutSeconds).toBe(1800);
    expect(result.sources.timeoutSeconds).toBe("default");
    expect(result.request.executionFormat).toBe("normalized-v1");
    expect(result.request.captureNativeOutput).toBe(false);
    expect(result.request.argv).toEqual([]);
    expect(result.request.policy).toEqual({
      profile: "workspace-write",
      requiredControls: [],
    });
    expect(result.sources.policy).toBe("config");
  });

  test("effective generic inputs select the new contract for Claude", async () => {
    const root = makeRoot();
    const cases: Record<string, string>[] = [
      { model: "claude-sonnet" },
      { agent_version: "2.1.0" },
      { install_policy: "managed" },
      { capture_native_output: "true" },
      { working_directory: "sub" },
      {
        resume_session: JSON.stringify({ backend: "claude", id: "s-1" }),
      },
      { execution_format: "normalized-v1" },
    ];
    for (const extra of cases) {
      const result = asAgent(
        await normalizeAgentInputs(
          {
            agent_backend: "claude",
            agent_config: writeConfig(root),
            prompt: "x",
            ...extra,
          },
          runOptions(root),
        ),
      );
      expect(result.backend).toBe("claude");
    }
  });

  test("auto execution format keeps Claude on the legacy array shape", async () => {
    const root = makeRoot();
    const result = asAgent(
      await normalizeAgentInputs(
        { agent_config: writeConfig(root), prompt: "x" },
        runOptions(root),
      ),
    );
    expect(result.request.executionFormat).toBe("legacy-claude");
  });

  test("codex rejects legacy-claude output", async () => {
    const root = makeRoot();
    await expectContractError(
      () =>
        normalizeAgentInputs(
          {
            agent_backend: "codex",
            execution_format: "legacy-claude",
            agent_config: writeConfig(root),
            prompt: "x",
          },
          runOptions(root),
        ),
      "UNSUPPORTED_CAPABILITY",
    );
  });

  test("the produced request passes the contract parser", async () => {
    const root = makeRoot();
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root, {
            backendOptions: {
              codex: { sandbox: "workspace-write", approval: "never" },
            },
          }),
          prompt: "do it",
        },
        runOptions(root),
      ),
    );

    expect(result.request.backendOptions).toEqual({
      sandbox: "workspace-write",
      approval: "never",
    });
    expect(result.request.prompt.requestFile).toBe(
      join(root, "run-prompt.txt"),
    );
  });

  test("an inline agent prompt needs the generated unique path", async () => {
    const root = makeRoot();
    const generated = join(root, "run-prompt.txt");
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          prompt: "do it",
        },
        { cwd: root, generatedPromptPath: generated },
      ),
    );

    expect(result.promptIntent).toEqual({
      kind: "inline",
      text: "do it",
      requestFile: generated,
    });
    expect(result.request.prompt.requestFile).toBe(generated);
    expect(existsSync(generated)).toBe(false);
  });

  test("an inline agent prompt without the generated path is rejected", async () => {
    const root = makeRoot();
    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          prompt: "do it",
        },
        { cwd: root },
      ),
    );
  });

  test("prompt_file wins and needs no generated path", async () => {
    const root = makeRoot();
    const promptFile = writeFile(root, "prompt.txt", "from file");
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          prompt: "inline",
          prompt_file: "prompt.txt",
        },
        { cwd: root },
      ),
    );

    expect(result.promptIntent).toEqual({ kind: "file", path: promptFile });
    expect(result.request.prompt.requestFile).toBe(promptFile);
    expect(result.sources.prompt).toBe("explicit");
  });

  test("new Claude prompt_file wins over inline prompt", async () => {
    const root = makeRoot();
    const promptFile = writeFile(root, "prompt.txt", "from file");
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_config: writeConfig(root),
          prompt: "inline",
          prompt_file: "prompt.txt",
        },
        { cwd: root },
      ),
    );
    expect(result.backend).toBe("claude");
    expect(result.promptIntent).toEqual({ kind: "file", path: promptFile });
    expect(result.request.prompt.requestFile).toBe(promptFile);
  });

  test("the agent contract requires a prompt", async () => {
    const root = makeRoot();
    await expectContractError(() =>
      normalizeAgentInputs(
        { agent_backend: "codex", agent_config: writeConfig(root) },
        runOptions(root),
      ),
    );
  });
});

/* --------------------------------------------------------------------------
 * agent_config validation
 * ------------------------------------------------------------------------ */

describe("agent_config validation", () => {
  test("relative agent_config resolves from the selected working directory", async () => {
    const root = makeRoot();
    const selected = join(root, "selected");
    mkdirSync(selected);
    writeFile(
      selected,
      "agent.json",
      JSON.stringify({
        schemaVersion: 1,
        policy: { profile: "read-only" },
      }),
    );
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          working_directory: "selected",
          agent_config: "agent.json",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(result.request.cwd).toBe(selected);
    expect(result.request.policy.profile).toBe("read-only");
  });

  test("same-named configs use the selected directory policy, not the launch directory policy", async () => {
    const root = makeRoot();
    const selected = join(root, "selected");
    mkdirSync(selected);
    writeFile(
      root,
      "agent.json",
      JSON.stringify({
        schemaVersion: 1,
        policy: { profile: "workspace-write" },
      }),
    );
    const selectedConfig = writeFile(
      selected,
      "agent.json",
      JSON.stringify({
        schemaVersion: 1,
        policy: { profile: "read-only" },
      }),
    );
    for (const agent_config of ["agent.json", selectedConfig]) {
      const result = asAgent(
        await normalizeAgentInputs(
          {
            agent_backend: "codex",
            working_directory: "selected",
            agent_config,
            prompt: "x",
          },
          runOptions(root),
        ),
      );
      expect(result.request.cwd).toBe(selected);
      expect(result.request.policy.profile).toBe("read-only");
    }
    const launch = asAgent(
      await normalizeAgentInputs(
        { agent_backend: "codex", agent_config: "agent.json", prompt: "x" },
        runOptions(root),
      ),
    );
    expect(launch.request.policy.profile).toBe("workspace-write");
  });

  test("accepts only a file path, not inline JSON", async () => {
    const root = makeRoot();
    const fromFile = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(fromFile.request.policy.profile).toBe("workspace-write");

    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: JSON.stringify({
            schemaVersion: 1,
            policy: { profile: "workspace-write" },
          }),
          prompt: "x",
        },
        runOptions(root),
      ),
    );
  });

  test("requires schemaVersion 1 and an explicit profile", async () => {
    const root = makeRoot();
    for (const body of [
      { policy: { profile: "workspace-write" } },
      { schemaVersion: 2, policy: { profile: "workspace-write" } },
      { schemaVersion: 1 },
      { schemaVersion: 1, policy: { profile: "root-write" } },
    ]) {
      const path = writeFile(
        root,
        `config-${configCounter++}.json`,
        JSON.stringify(body),
      );
      await expectContractError(() =>
        normalizeAgentInputs(
          { agent_backend: "codex", agent_config: path, prompt: "x" },
          runOptions(root),
        ),
      );
    }
  });

  test("rejects a trusted host context", async () => {
    const root = makeRoot();
    const path = writeFile(
      root,
      "host.json",
      JSON.stringify({
        schemaVersion: 1,
        policy: { profile: "workspace-write" },
        host: {},
      }),
    );
    await expectContractError(
      () =>
        normalizeAgentInputs(
          { agent_backend: "codex", agent_config: path, prompt: "x" },
          runOptions(root),
        ),
      "UNSUPPORTED_POLICY",
    );
  });

  test("rejects oversized files before parsing", async () => {
    const root = makeRoot();
    const path = writeFile(root, "big.json", "x".repeat(1024 * 1024 + 1));
    await expectContractError(() =>
      normalizeAgentInputs(
        { agent_backend: "codex", agent_config: path, prompt: "x" },
        runOptions(root),
      ),
    );
  });

  test("secret literals are rejected without echoing the value", async () => {
    const root = makeRoot();
    const path = writeConfig(root, {
      backendOptions: { codex: { sandbox: "sk-supersecretvalue" } },
    });
    const error = await expectContractError(() =>
      normalizeAgentInputs(
        { agent_backend: "codex", agent_config: path, prompt: "x" },
        runOptions(root),
      ),
    );
    expect(error.message).not.toContain("supersecretvalue");
  });

  test("unknown keys fail with shape-only issues, not the input value", async () => {
    const root = makeRoot();
    const path = writeConfig(root, { unexpected: "secret-looking-value" });
    const error = await expectContractError(() =>
      normalizeAgentInputs(
        { agent_backend: "codex", agent_config: path, prompt: "x" },
        runOptions(root),
      ),
    );

    expect(error.message).not.toContain("secret-looking-value");
    expect(error.issues.length).toBeGreaterThan(0);
    expect(error.cause).toBeUndefined();
  });

  test("rejects non-empty options for a different backend", async () => {
    const root = makeRoot();
    const path = writeConfig(root, {
      backendOptions: { claude: { unsupported: true } },
    });
    await expectContractError(
      () =>
        normalizeAgentInputs(
          { agent_backend: "codex", agent_config: path, prompt: "x" },
          runOptions(root),
        ),
      "UNSUPPORTED_CAPABILITY",
    );

    const empty = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root, { backendOptions: { claude: {} } }),
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(empty.request.backendOptions).toEqual({});
  });
});

/* --------------------------------------------------------------------------
 * Conflicts and Claude-only inputs
 * ------------------------------------------------------------------------ */

describe("conflicts", () => {
  test("agent_args and claude_args cannot both be non-empty", async () => {
    const root = makeRoot();
    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          agent_args: '["--sandbox","workspace-write"]',
          claude_args: "--model x",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
  });

  test("new and legacy executable paths cannot both be set", async () => {
    const root = makeRoot();
    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "claude",
          model: "claude-sonnet",
          agent_config: writeConfig(root),
          path_to_agent_executable: "new-cli.js",
          path_to_claude_code_executable: "old-cli.js",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
  });

  test("another backend rejects Claude-only inputs and cloud routing", async () => {
    const root = makeRoot();
    for (const extra of [
      { settings: "{}" },
      { plugins: "a@b" },
      { plugin_marketplaces: "https://example.com/m.git" },
      { anthropic_api_key: "sk-abcdef" },
      { claude_code_oauth_token: "token" },
      { anthropic_federation_rule_id: "fdrl_1" },
      { use_bedrock: "true" },
      { use_vertex: "true" },
      { use_foundry: "true" },
    ]) {
      await expectContractError(
        () =>
          normalizeAgentInputs(
            {
              agent_backend: "codex",
              agent_config: writeConfig(root),
              prompt: "x",
              ...extra,
            },
            runOptions(root),
          ),
        "UNSUPPORTED_CAPABILITY",
      );
    }
  });

  test("false and empty Claude inputs do not conflict", async () => {
    const root = makeRoot();
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          prompt: "x",
          settings: "",
          use_bedrock: "false",
          use_vertex: "false",
          use_foundry: "",
        },
        runOptions(root),
      ),
    );
    expect(result.backend).toBe("codex");
  });

  test("the agent contract rejects legacy options instead of ignoring them", async () => {
    const root = makeRoot();
    await expectContractError(
      () =>
        normalizeAgentInputs(
          {
            agent_backend: "claude",
            model: "claude-sonnet",
            agent_config: writeConfig(root),
            settings: "{}",
            prompt: "x",
          },
          runOptions(root),
        ),
      "UNSUPPORTED_CAPABILITY",
    );
  });
});

/* --------------------------------------------------------------------------
 * agent_args allowlist and rejection
 * ------------------------------------------------------------------------ */

describe("agent_args", () => {
  async function codexWithArgs(
    root: string,
    args: string,
  ): Promise<NormalizedNewInputs> {
    return asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          agent_args: args,
          prompt: "x",
        },
        runOptions(root),
      ),
    );
  }

  test("codex allowlist is exactly sandbox and approval", async () => {
    const root = makeRoot();
    const spaceForm = await codexWithArgs(
      root,
      '["--sandbox","read-only","--approval","never"]',
    );
    expect(spaceForm.request.argv).toEqual([
      "--sandbox",
      "read-only",
      "--approval",
      "never",
    ]);

    const equalForm = await codexWithArgs(
      root,
      '["--sandbox=workspace-write","--approval=on-request"]',
    );
    expect(equalForm.request.argv).toEqual([
      "--sandbox=workspace-write",
      "--approval=on-request",
    ]);
  });

  test("claude and codebuddy expose no agent_args allowlist", async () => {
    const root = makeRoot();
    for (const backend of ["claude", "codebuddy"] as const) {
      await expectContractError(
        () =>
          normalizeAgentInputs(
            {
              agent_backend: backend,
              agent_config: writeConfig(root),
              agent_args: '["--sandbox","read-only"]',
              prompt: "x",
            },
            runOptions(root),
          ),
        "UNSUPPORTED_CAPABILITY",
      );
    }
  });

  test("rejects runner flags, policies, aliases and equal forms", async () => {
    const root = makeRoot();
    for (const args of [
      '["--model","x"]',
      '["--model=x"]',
      '["-m","x"]',
      '["--resume","s"]',
      '["--output-schema","s.json"]',
      '["--permission-mode","auto"]',
      '["--timeout","10"]',
      '["--cd","."]',
      '["--config","x"]',
      '["--dangerously-bypass-approvals-and-sandbox"]',
      '["--full-auto"]',
    ]) {
      await expectContractError(() => codexWithArgs(root, args));
    }
  });

  test("rejects positional prompts, subcommands and unknown options", async () => {
    const root = makeRoot();
    await expectContractError(() => codexWithArgs(root, '["prompt"]'));
    for (const args of ['["--foo","bar"]', '["-z"]']) {
      await expectContractError(
        () => codexWithArgs(root, args),
        "UNSUPPORTED_CAPABILITY",
      );
    }
  });

  test("rejects malformed JSON, non-arrays and invalid tokens", async () => {
    const root = makeRoot();
    for (const args of [
      "not json",
      '{"a":1}',
      "[1]",
      '["a\\u0000b"]',
      '[""]',
    ]) {
      await expectContractError(() => codexWithArgs(root, args));
    }
  });

  test("rejects missing/invalid values, duplicates and config duplicates", async () => {
    const root = makeRoot();
    await expectContractError(() => codexWithArgs(root, '["--sandbox"]'));
    const error = await expectContractError(
      () => codexWithArgs(root, '["--sandbox=everything"]'),
      "UNSUPPORTED_CAPABILITY",
    );
    expect(error.message).not.toContain("everything");

    await expectContractError(() =>
      codexWithArgs(
        root,
        '["--sandbox","read-only","--sandbox","workspace-write"]',
      ),
    );

    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root, {
            backendOptions: { codex: { sandbox: "workspace-write" } },
          }),
          agent_args: '["--sandbox","workspace-write"]',
          prompt: "x",
        },
        runOptions(root),
      ),
    );
  });
});

/* --------------------------------------------------------------------------
 * Working directory, prompt, schema and resume
 * ------------------------------------------------------------------------ */

describe("working directory and paths", () => {
  test("explicit working_directory wins and is resolved against cwd", async () => {
    const root = makeRoot();
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "claude",
          model: "claude-sonnet",
          agent_config: writeConfig(root),
          working_directory: "sub",
          CLAUDE_WORKING_DIR: "legacy",
          GITHUB_WORKSPACE: "workspace",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(result.request.cwd).toBe(resolve(root, "sub"));
  });

  test("Claude keeps the legacy directory priority", async () => {
    const root = makeRoot();
    const legacyDir = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "claude",
          model: "claude-sonnet",
          agent_config: writeConfig(root),
          CLAUDE_WORKING_DIR: "legacy",
          GITHUB_WORKSPACE: "workspace",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(legacyDir.request.cwd).toBe(resolve(root, "legacy"));

    const workspace = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "claude",
          model: "claude-sonnet",
          agent_config: writeConfig(root),
          GITHUB_WORKSPACE: "workspace",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(workspace.request.cwd).toBe(resolve(root, "workspace"));
  });

  test("another backend rejects the legacy Claude directory", async () => {
    const root = makeRoot();
    await expectContractError(
      () =>
        normalizeAgentInputs(
          {
            agent_backend: "codex",
            agent_config: writeConfig(root),
            CLAUDE_WORKING_DIR: "legacy",
            prompt: "x",
          },
          runOptions(root),
        ),
      "UNSUPPORTED_CAPABILITY",
    );
  });

  test("output_schema_file must resolve to an existing file", async () => {
    const root = makeRoot();
    writeFile(root, "schema.json", "{}");

    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          output_schema_file: "schema.json",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(result.request.outputSchemaFile).toBe(join(root, "schema.json"));

    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          output_schema_file: "missing.json",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
  });

  test("resume_session must match the selected backend", async () => {
    const root = makeRoot();
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          resume_session: JSON.stringify({ backend: "codex", id: "s-1" }),
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(result.request.resume).toEqual({ backend: "codex", id: "s-1" });

    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          resume_session: JSON.stringify({ backend: "claude", id: "s-1" }),
          prompt: "x",
        },
        runOptions(root),
      ),
    );

    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          resume_session: "not json",
          prompt: "x",
        },
        runOptions(root),
      ),
    );
  });
});

/* --------------------------------------------------------------------------
 * MCP user definitions
 * ------------------------------------------------------------------------ */

describe("MCP user definitions", () => {
  function mcp(id: string): Record<string, unknown> {
    return {
      id,
      required: false,
      transport: { type: "stdio", command: "node", argv: ["server.js"] },
      envRefs: {},
      toolGrants: [],
    };
  }

  test("user MCP definitions are carried in the request", async () => {
    const root = makeRoot();
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root, { mcpServers: [mcp("local")] }),
          prompt: "x",
        },
        runOptions(root),
      ),
    );

    expect(result.request.mcpServers?.map((server) => server.id)).toEqual([
      "local",
    ]);
    expect(result.sources.mcpServers).toBe("config");
  });

  test("duplicate and credential-bearing definitions are rejected", async () => {
    const root = makeRoot();
    await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root, {
            mcpServers: [mcp("local"), mcp("local")],
          }),
          prompt: "x",
        },
        runOptions(root),
      ),
    );

    const error = await expectContractError(() =>
      normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root, {
            mcpServers: [{ ...mcp("local"), envRefs: { TOKEN: "sk-secret" } }],
          }),
          prompt: "x",
        },
        runOptions(root),
      ),
    );
    expect(error.message).not.toContain("sk-secret");
  });
});

/* --------------------------------------------------------------------------
 * Safe validation diagnostics
 * ------------------------------------------------------------------------ */

describe("safe validation diagnostics", () => {
  test("dynamic option names, config keys and issue paths never echo secrets", async () => {
    const root = makeRoot();
    const marker = "sk-diagnostic-secret-marker";
    const privateId = "diagnostic-private-server-id";
    const server = {
      id: privateId,
      required: false,
      transport: { type: "stdio", command: "node", argv: [] },
      envRefs: {},
      toolGrants: [],
    };
    const configCases = [
      { mcpServers: [server, server] },
      { backendOptions: { [marker]: { sandbox: "read-only" } } },
      { [marker]: "sk-another-secret" },
      { backendOptions: { [marker]: "invalid-record" } },
    ];
    const runs: Array<() => Promise<unknown>> = [
      () =>
        normalizeAgentInputs(
          {
            agent_backend: "codex",
            agent_args: JSON.stringify([`--${marker}`]),
          },
          runOptions(root),
        ),
      () =>
        normalizeAgentInputs(
          {},
          {
            cwd: root,
            defaults: { [marker]: "x" } as never,
          },
        ),
      ...configCases.map((overrides) => {
        const path = writeConfig(root, overrides);
        return () =>
          normalizeAgentInputs(
            { agent_backend: "codex", agent_config: path, prompt: "x" },
            runOptions(root),
          );
      }),
    ];
    for (const run of runs) {
      let caught: unknown;
      try {
        await run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ContractValidationError);
      const error = caught as ContractValidationError;
      expect(error.message).not.toContain(marker);
      expect(JSON.stringify(error)).not.toContain(marker);
      expect(error.stack).not.toContain(marker);
      expect(error.message).not.toContain(privateId);
      expect(JSON.stringify(error)).not.toContain(privateId);
      expect(error.cause).toBeUndefined();
    }
  });
});

/* --------------------------------------------------------------------------
 * Options and sources
 * ------------------------------------------------------------------------ */

describe("options and sources", () => {
  test("cwd must be absolute", async () => {
    await expectContractError(() =>
      normalizeAgentInputs({}, { cwd: "relative/path" }),
    );
  });

  test("defaults cannot inject a policy and can provide a backend", async () => {
    const root = makeRoot();
    await expectContractError(() =>
      normalizeAgentInputs(
        { prompt: "x" },
        { cwd: root, defaults: { policy: "workspace-write" } as never },
      ),
    );

    const result = asAgent(
      await normalizeAgentInputs(
        { agent_config: writeConfig(root), prompt: "x" },
        {
          cwd: root,
          generatedPromptPath: join(root, "run-prompt.txt"),
          defaults: { backend: "codex" },
        },
      ),
    );
    expect(result.backend).toBe("codex");
  });

  test("source overrides are reported without changing values", async () => {
    const root = makeRoot();
    const result = asLegacy(
      await normalizeAgentInputs(
        { agent_backend: "claude" },
        { cwd: root, sources: { backend: "config" } },
      ),
    );
    expect(result.sources.backend).toBe("config");
  });

  test("sources never contain the prompt text", async () => {
    const root = makeRoot();
    const marker = "unique-prompt-marker";
    const result = asAgent(
      await normalizeAgentInputs(
        {
          agent_backend: "codex",
          agent_config: writeConfig(root),
          prompt: marker,
        },
        runOptions(root),
      ),
    );

    expect(JSON.stringify(result.sources)).not.toContain(marker);
  });
});
