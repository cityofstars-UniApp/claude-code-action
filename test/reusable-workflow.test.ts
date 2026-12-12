import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { YAML } from "bun";

type Step = {
  id?: string;
  uses?: string;
  with?: Record<string, unknown>;
};
type Workflow = {
  on?: Record<string, any>;
  jobs?: Record<string, any>;
};

const root = join(import.meta.dir, "..");
const parse = (path: string): Workflow =>
  YAML.parse(readFileSync(join(root, path), "utf8")) as Workflow;

const reusable = parse(".github/workflows/agent-run.yml");
const caller = parse("examples/agent-run.yml");
const claude = parse(".github/workflows/claude.yml");
const review = parse(".github/workflows/pr-review-multi.yml");

const reusableInputs = reusable.on?.workflow_call?.inputs ?? {};
const reusableSecrets = reusable.on?.workflow_call?.secrets ?? {};
const reusableSteps = (reusable.jobs?.["agent-run"]?.steps ?? []) as Step[];
const backendSteps = reusableSteps.filter((step) =>
  ["claude", "codex", "codebuddy"].includes(step.id ?? ""),
);

const legacyInputs = [
  "agent_config",
  "install_policy",
  "agent_args",
  "managed_cli",
  "claude_args",
  ["anthropic", "api", "key"].join("_"),
  ["claude", "code", "oauth", "token"].join("_"),
];

describe("reusable managed workflow", () => {
  test("declares only the managed caller contract", () => {
    for (const name of legacyInputs) {
      expect(reusableInputs[name]).toBeUndefined();
    }
    for (const name of [
      "agent_backend",
      "repository_default_backend",
      "timeout_seconds",
      "claude_main_model",
      "claude_subagent_model",
      "codex_main_model",
      "codex_subagent_model",
      "codebuddy_model",
      "codebuddy_internet_environment",
      "diagnostic_mode",
    ]) {
      expect(reusableInputs[name]).toBeDefined();
    }
    expect(reusableInputs.prompt).toBeUndefined();
  });

  test("uses one literal Action step per backend and one reviewed pin", () => {
    expect(backendSteps.map((step) => step.id)).toEqual([
      "claude",
      "codex",
      "codebuddy",
    ]);
    const pins = backendSteps.map((step) => step.uses);
    expect(new Set(pins).size).toBe(1);
    expect(pins[0]).toMatch(
      /^cityofstars-UniApp\/claude-code-action@[0-9a-f]{40}$/,
    );
    for (const step of backendSteps) {
      expect(step.with?.agent_backend).toBe(step.id);
      expect(step.with?.prompt).toBeUndefined();
      for (const name of legacyInputs) {
        expect(step.with?.[name]).toBeUndefined();
      }
    }
  });

  test("maps role secrets explicitly", () => {
    expect(Object.keys(reusableSecrets).sort()).toEqual([
      "claude_main_api_key",
      "claude_subagent_api_key",
      "codebuddy_api_key",
      "codex_main_api_key",
      "codex_subagent_api_key",
    ]);
  });

  test("keeps every backend step on the firewall runner", () => {
    expect(reusable.jobs?.["agent-run"]?.["runs-on"]).toBe(
      "ubuntu-24.04-firewall",
    );
  });
});

describe("repository Agent entry points", () => {
  test("ordinary Issue comments have no legacy direct step", () => {
    expect(claude.on?.issues).toBeUndefined();
    const steps = (claude.jobs?.claude?.steps ?? []) as Step[];
    expect(steps.some((step) => step.id === "claude-legacy")).toBe(false);
    for (const step of steps) {
      for (const name of legacyInputs) {
        expect(step.with?.[name]).toBeUndefined();
      }
    }
  });

  test("PR review uses the read-only managed path", () => {
    const steps = (review.jobs?.["review-opened"]?.steps ?? []) as Step[];
    const agents = steps.filter((step) => step.with?.flow_id === "pr-review");
    expect(agents.map((step) => step.with?.agent_backend)).toEqual([
      "claude",
      "codex",
      "codebuddy",
    ]);
    for (const agent of agents) {
      expect(agent.with?.managed_cli).toBeUndefined();
      expect(agent.with?.claude_args).toBeUndefined();
    }
  });
});

describe("caller example", () => {
  test("passes only managed inputs and secrets", () => {
    const withValues = caller.jobs?.agent?.with ?? {};
    expect(withValues.prompt).toBeUndefined();
    expect(caller.on?.workflow_dispatch).toBeUndefined();
    expect(caller.on?.issue_comment).toBeDefined();
    expect(caller.on?.pull_request).toBeDefined();
    for (const name of legacyInputs) {
      expect(withValues[name]).toBeUndefined();
    }
    const secrets = caller.jobs?.agent?.secrets ?? {};
    expect(Object.keys(secrets).sort()).toEqual([
      "claude_main_api_key",
      "claude_subagent_api_key",
      "codebuddy_api_key",
      "codex_main_api_key",
      "codex_subagent_api_key",
    ]);
  });
});
