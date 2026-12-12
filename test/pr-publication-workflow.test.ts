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
  readonly concurrency?: {
    readonly group?: string;
    readonly "cancel-in-progress"?: boolean;
  };
  readonly jobs?: Record<
    string,
    { readonly if?: unknown; readonly steps?: Step[] }
  >;
};

const root = join(import.meta.dir, "..");
const read = (name: string) =>
  Bun.YAML.parse(
    readFileSync(join(root, ".github/workflows", name), "utf8"),
  ) as Workflow;
const readExample = (name: string) =>
  Bun.YAML.parse(
    readFileSync(join(root, "examples", name), "utf8"),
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

test("active multi-review workflow handles opened reviews and review commands", () => {
  const workflow = read("pr-review-multi.yml");
  const concurrencyKey =
    "${{ format('github-pr-review:{0}#{1}:{2}:{3}:{4}', github.repository, github.event.pull_request.number || github.event.issue.number, github.event_name, github.event.pull_request.id || github.event.comment.id, github.event.pull_request.head.sha || github.event.comment.id) }}";
  expect(workflow.on).toMatchObject({
    pull_request: { types: ["opened"] },
    issue_comment: { types: ["created"] },
  });
  expect(workflow.concurrency).toEqual({
    group: concurrencyKey,
    "cancel-in-progress": false,
  });
  expectUpload(uploadStep(workflow, "review-opened"));
  expectUpload(uploadStep(workflow, "review-command"));
  for (const job of ["review-opened", "review-command"]) {
    for (const backend of ["claude", "codex", "codebuddy"]) {
      const action = workflow.jobs?.[job]?.steps?.find(
        (step) => step.id === backend,
      );
      expect(action?.uses).toBe(
        "cityofstars-UniApp/claude-code-action@2446890604425b151fe1c112f77602dd54af2735",
      );
      expect(action?.with?.flow_id).toBe("pr-review");
      expect(action?.with?.publication_concurrency_key).toBe(concurrencyKey);
      expect(action?.with?.diagnostic_mode).toBe(
        "${{ vars.AGENT_DIAGNOSTIC_MODE || 'summary' }}",
      );
      expect(action?.with?.timeout_seconds).toBe(
        "${{ vars.AGENT_TIMEOUT_SECONDS }}",
      );
    }
  }
});

test("legacy single-stage review is disabled and ordinary PR comments skip review-pr", () => {
  const legacy = read("claude-review.yml");
  expect(legacy.on).toEqual({ workflow_dispatch: null });
  expect(legacy.jobs?.review?.if).toBe(false);

  const workflow = read("claude.yml");
  const select = workflow.jobs?.["pr-mention"]?.steps?.find(
    (step) => step.id === "select",
  );
  expect(select?.env?.COMMENT_BODY).toBe(
    "${{ github.event.comment.body || '' }}",
  );
  expect(select?.run).toContain("is_review_command=true");
  for (const backend of ["claude", "codex", "codebuddy"]) {
    const action = workflow.jobs?.["pr-mention"]?.steps?.find(
      (step) => step.id === backend,
    );
    expect(action?.if).toContain("is_review_command != 'true'");
    expect(action?.with?.flow_id).toBe("comment");
    expect(action?.with?.trigger_phrase).toBe("@agent");
  }
});

test("direct comment example has publish permissions, routing, and pinned setup", () => {
  const example = readExample("claude.yml");
  expect(example.on).toMatchObject({ issue_comment: { types: ["created"] } });
  expect(example.permissions).toMatchObject({
    contents: "read",
    issues: "write",
    "pull-requests": "write",
  });
  const steps = example.jobs?.agent?.steps ?? [];
  const checkout = steps.find((step) => step.name === undefined && step.uses);
  expect(checkout?.uses).toBe(
    "actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd",
  );
  const action = steps.find((step) => step.with?.flow_id === "comment");
  expect(action?.uses).toMatch(
    /^cityofstars-UniApp\/claude-code-action@[0-9a-f]{40}$/,
  );
  expect(action?.with?.prompt).toBeUndefined();
  expect(action?.with?.publication_concurrency_key).toBeUndefined();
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
