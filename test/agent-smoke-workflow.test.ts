import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Step = {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly env?: Record<string, unknown>;
  readonly run?: string;
};
type Workflow = {
  readonly on?: Record<string, unknown>;
  readonly permissions?: Record<string, unknown>;
  readonly jobs?: Record<
    string,
    { readonly "runs-on"?: string; readonly steps?: Step[] }
  >;
};

const root = join(import.meta.dir, "..");
const path = join(root, ".github/workflows/agent-smoke-test.yml");
const source = readFileSync(path, "utf8");
const workflow = Bun.YAML.parse(source) as Workflow;
const steps = workflow.jobs?.smoke?.steps ?? [];

function step(name: string): Step {
  const value = steps.find((candidate) => candidate.name === name);
  if (value === undefined) throw new Error("missing step: " + name);
  return value;
}

test("is a manual firewall smoke test with read-only permissions", () => {
  expect(Object.keys(workflow.on ?? {})).toEqual(["workflow_dispatch"]);
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs?.smoke?.["runs-on"]).toBe("ubuntu-24.04-firewall");
});

test("offers connectivity and Codex-only subagent scenarios", () => {
  const dispatch = workflow.on?.workflow_dispatch as {
    inputs?: Record<string, { options?: string[]; default?: string }>;
  };
  expect(dispatch.inputs?.scenario?.options).toEqual([
    "connectivity",
    "subagent",
  ]);
  expect(dispatch.inputs?.scenario?.default).toBe("connectivity");
  expect(dispatch.inputs?.diagnostic_mode?.default).toBe("full");
  expect(step("Validate scenario").if).toContain(
    "inputs.scenario == 'subagent' && inputs.backend != 'codex'",
  );
});

test("uses fixed prompts and a six-hundred-second timeout", () => {
  const connectivity = step("Run Codex connectivity smoke");
  const delegation = step("Run Codex native-subagent smoke");
  const claude = step("Run Claude smoke");

  expect(connectivity.with?.prompt).toContain("SMOKE_OK");
  expect(claude.with?.prompt).toContain("SMOKE_OK");
  const prompt = String(delegation.with?.prompt);
  expect(prompt).toContain("spawn_agent");
  expect(prompt).toContain("wait_agent");
  expect(prompt).toContain("CODEX_MAIN_PROBE_A");
  expect(prompt).toContain("CODEX_SUBAGENT_PROBE_B");
  for (const value of [connectivity, delegation, claude]) {
    expect(value.with?.timeout_seconds).toBe("600");
    expect(value.with?.diagnostic_mode).toBe("${{ inputs.diagnostic_mode }}");
  }
  expect(source).not.toContain("${{ inputs.prompt }}");
});

test("checks delegation evidence through environment values, not shell interpolation", () => {
  const check = step("Check Codex delegation evidence");
  expect(check.if).toContain("inputs.backend == 'codex'");
  expect(check.if).toContain("inputs.scenario == 'subagent'");
  expect(check.env?.DIAGNOSTIC_DIR).toBe(
    "${{ steps.codex-subagent.outputs.diagnostic_dir }}",
  );
  expect(check.env?.CODEX_MAIN_MODEL).toBe("${{ vars.CODEX_MAIN_MODEL }}");
  expect(check.env?.CODEX_SUBAGENT_MODEL).toBe(
    "${{ vars.CODEX_SUBAGENT_MODEL }}",
  );
  expect(check.run).toContain("bun scripts/check-codex-delegation.ts");
  expect(check.run).not.toContain("${{");
});

test("uploads diagnostics with the pinned Action and seven-day retention", () => {
  const upload = step("Upload smoke diagnostics");
  expect(upload.if).toBe("always()");
  expect(upload.uses).toBe(
    "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
  );
  expect(upload.with).toEqual({
    name: "agent-diagnostics-${{ inputs.backend }}-${{ github.run_id }}-${{ github.run_attempt }}",
    path: "${{ runner.temp }}/agent-diagnostics",
    "if-no-files-found": "warn",
    "retention-days": 7,
  });
});
