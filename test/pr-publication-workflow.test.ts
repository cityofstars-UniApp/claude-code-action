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
  readonly jobs?: Record<string, { readonly steps?: Step[] }>;
};

const root = join(import.meta.dir, "..");
const read = (name: string) =>
  Bun.YAML.parse(
    readFileSync(join(root, ".github/workflows", name), "utf8"),
  ) as Workflow;

function uploadStep(workflow: Workflow, job: string): Step {
  const value = workflow.jobs?.[job]?.steps?.find(
    (step) => step.name === "Upload agent diagnostics",
  );
  if (value === undefined) throw new Error("missing upload step in " + job);
  return value;
}

function expectUpload(step: Step): void {
  expect(step.if).toBe("${{ always() && steps.select.outcome == 'success' }}");
  expect(step.uses).toBe(
    "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
  );
  expect(step.with).toEqual({
    name: "agent-diagnostics-${{ steps.select.outputs.backend }}-${{ github.run_id }}-${{ github.run_attempt }}",
    path: "${{ runner.temp }}/agent-diagnostics",
    "if-no-files-found": "warn",
    "retention-days": 7,
  });
}

test("PR automatic review is opened-only and publishes diagnostics on failure", () => {
  const workflow = read("claude-review.yml");
  expect(workflow.on).toEqual({
    pull_request: { types: ["opened"] },
  });
  expectUpload(uploadStep(workflow, "review"));
  for (const backend of ["claude", "codex", "codebuddy"]) {
    const action = workflow.jobs?.review?.steps?.find(
      (step) => step.id === backend,
    );
    expect(action?.with?.flow_id).toBe("pr-review-multi");
    expect(action?.with?.diagnostic_mode).toBe(
      "${{ vars.AGENT_DIAGNOSTIC_MODE || 'summary' }}",
    );
    expect(action?.with?.timeout_seconds).toBe(
      "${{ vars.AGENT_TIMEOUT_SECONDS }}",
    );
  }
});

test("PR mention publishes diagnostics on failure", () => {
  const workflow = read("claude.yml");
  expectUpload(uploadStep(workflow, "pr-mention"));
  for (const backend of ["claude", "codex", "codebuddy"]) {
    const action = workflow.jobs?.["pr-mention"]?.steps?.find(
      (step) => step.id === backend,
    );
    expect(action?.with?.flow_id).toBe(
      "${{ steps.select.outputs.flow_id }}",
    );
    expect(action?.with?.trigger_phrase).toBe("@agent");
    expect(action?.with?.diagnostic_mode).toBe(
      "${{ vars.AGENT_DIAGNOSTIC_MODE || 'summary' }}",
    );
    expect(action?.with?.timeout_seconds).toBe(
      "${{ vars.AGENT_TIMEOUT_SECONDS }}",
    );
  }
});

test("PR mention routes explicit review-pr requests to the multi-review flow", () => {
  const workflow = read("claude.yml");
  const select = workflow.jobs?.["pr-mention"]?.steps?.find(
    (step) => step.id === "select",
  );
  expect(select?.env).toMatchObject({
    COMMENT_BODY:
      "${{ github.event.comment.body || github.event.review.body || '' }}",
  });
  expect(select?.run).toContain("pr-review-multi");
  expect(select?.run).toContain("flow_id=comment");
  expect(select?.run).toContain("review-pr");
});

test("pins every repository Action call to one full commit", () => {
  for (const filename of ["claude.yml", "claude-review.yml"]) {
    const workflow = read(filename);
    const refs = Object.values(workflow.jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .map((step) => step.uses ?? "")
      .filter((value) =>
        value.startsWith("cityofstars-UniApp/claude-code-action@"),
      );
    expect(refs.length).toBeGreaterThan(0);
    const revisions = refs.map((value) => value.split("@").at(-1));
    expect(new Set(revisions).size).toBe(1);
    expect(revisions[0]).toMatch(/^[0-9a-f]{40}$/);
  }
});
