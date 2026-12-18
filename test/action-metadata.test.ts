import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { YAML } from "bun";

const root = join(import.meta.dir, "..");
const action = YAML.parse(readFileSync(join(root, "action.yml"), "utf8")) as {
  inputs: Record<string, { description?: string; default?: string }>;
  outputs: Record<string, unknown>;
  runs: {
    steps: Array<{
      id?: string;
      name?: string;
      env?: Record<string, string>;
      run?: string;
    }>;
  };
};

const forbiddenInputs = [
  "use_bedrock",
  "use_vertex",
  "use_foundry",
  "settings",
  "claude_args",
  "plugins",
  "plugin_marketplaces",
  "show_full_output",
  "output_schema_file",
  "agent_config",
  "working_directory",
  "resume_session",
  "execution_format",
  "capture_native_output",
  "managed_cli",
  "managed_pr",
  "managed_pr_context",
  "review_context_budget",
  "review_context_tools",
  "review_context_mount",
];

describe("managed-only root Action metadata", () => {
  test("defaults to the managed Codex backend", () => {
    expect(action.inputs.agent_backend?.default).toBe("codex");
    expect(action.inputs.agent_backend?.description).toContain("fake");
    expect(action.inputs.publication_concurrency_key?.default).toBe("");
    expect(action.inputs.managed_pr).toBeUndefined();
    expect(action.inputs.managed_pr_context).toBeUndefined();
    expect(action.inputs.diagnostic_mode?.default).toBe("summary");
    expect(action.inputs.timeout_seconds).toBeDefined();
    expect(action.inputs.max_parallel_nodes?.default).toBe("1");
  });

  test("exposes only the managed role credentials", () => {
    expect(action.inputs.codex_main_api_key).toBeDefined();
    expect(action.inputs.codex_subagent_api_key).toBeDefined();
    expect(action.inputs.claude_main_model).toBeUndefined();
    expect(action.inputs.claude_subagent_model).toBeUndefined();
    expect(action.inputs.claude_main_api_key).toBeUndefined();
    expect(action.inputs.claude_subagent_api_key).toBeUndefined();
    expect(action.inputs.codebuddy_api_key).toBeDefined();
    for (const name of forbiddenInputs) {
      expect(action.inputs[name]).toBeUndefined();
    }
  });

  test("does not publish legacy structured output", () => {
    expect(action.outputs.structured_output).toBeUndefined();
    expect(action.outputs.backend).toBeDefined();
    expect(action.outputs.result_file).toBeDefined();
    expect(action.outputs.diagnostic_dir).toBeDefined();
  });

  test("requires the trusted repository owner before sensitive setup", () => {
    const firstStep = action.runs.steps[0];
    expect(firstStep?.name).toBe("Require trusted repository owner");
    expect(firstStep?.env?.ACTOR_ID).toBe("${{ github.actor_id }}");
    expect(firstStep?.env?.ACTOR).toBe("${{ github.actor }}");
    expect(firstStep?.env?.TRIGGERING_ACTOR).toBe(
      "${{ github.triggering_actor }}",
    );
    expect(firstStep?.run).toContain("147187107");
    expect(firstStep?.run).toContain("TRIGGERING_ACTOR");

    const setupBunIndex = action.runs.steps.findIndex(
      (step) => step.name === "Install Bun",
    );
    const isolationIndex = action.runs.steps.findIndex(
      (step) => step.name === "Prepare managed CLI isolation",
    );
    expect(setupBunIndex).toBeGreaterThan(0);
    expect(isolationIndex).toBeGreaterThan(setupBunIndex);
  });

  test("has one managed entrypoint and no legacy cleanup step", () => {
    expect(action.runs.steps.filter((step) => step.id === "run")).toHaveLength(
      1,
    );
    expect(
      action.runs.steps.some((step) => step.name === "Cleanup SSH signing key"),
    ).toBe(false);
  });

  test("does not forward a complete input JSON blob", () => {
    const run = action.runs.steps.find((step) => step.id === "run");
    expect(run?.env?.ALL_INPUTS).toBeUndefined();
    expect(run?.env?.INPUT_MANAGED_PR).toBeUndefined();
    expect(run?.env?.INPUT_MANAGED_PR_CONTEXT).toBeUndefined();
    expect(run?.env?.INPUT_PUBLICATION_CONCURRENCY_KEY).toBe(
      "${{ inputs.publication_concurrency_key }}",
    );
    expect(run?.env?.INPUT_MAX_PARALLEL_NODES).toBe(
      "${{ inputs.max_parallel_nodes }}",
    );
    expect(run?.env?.PUBLICATION_CONCURRENCY_MODE).toBe(
      "github-actions-workflow-concurrency",
    );
  });
});
