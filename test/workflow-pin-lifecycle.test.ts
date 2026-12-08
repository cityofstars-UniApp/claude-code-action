import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { YAML } from "bun";

const root = join(import.meta.dir, "..");
const actionWorkflows = [
  ".github/workflows/claude.yml",
  ".github/workflows/claude-review.yml",
  ".github/workflows/agent-run.yml",
] as const;
const callerFiles = ["examples/agent-run.yml"] as const;
const actionPinPattern =
  /cityofstars-UniApp\/claude-code-action@([0-9a-f]{40})/g;
const callerPinPattern =
  /cityofstars-UniApp\/claude-code-action\/\.github\/workflows\/agent-run\.yml@([0-9a-f]{40})/g;

function read(relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function pins(source: string, pattern: RegExp): string[] {
  return Array.from(source.matchAll(pattern), ([, pin]) => pin!);
}

function git(args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function oneActionPin(): string {
  const all = actionWorkflows.flatMap((file) =>
    pins(read(file), actionPinPattern),
  );
  expect(all.length).toBeGreaterThan(0);
  expect(new Set(all).size).toBe(1);
  return all[0]!;
}

test("all published Action entry points use one full runtime commit", () => {
  const runtimePin = oneActionPin();
  expect(runtimePin).toMatch(/^[0-9a-f]{40}$/);
  for (const file of actionWorkflows) {
    expect(pins(read(file), actionPinPattern)).not.toHaveLength(0);
  }
  expect(() => git(["cat-file", "-e", `${runtimePin}^{commit}`])).not.toThrow();
  for (const required of [
    "action.yml",
    "src/entrypoints/run.ts",
    "src/managed-agent.ts",
    "config/flows/comment.yml",
    "config/flows/pr-review.yml",
    "flows/prompts/comment-reply.md",
    "flows/prompts/pr-review.md",
  ]) {
    expect(() =>
      git(["cat-file", "-e", `${runtimePin}:${required}`]),
    ).not.toThrow();
  }
});

test("the reusable workflow revision binds its Action steps to the runtime", () => {
  const runtimePin = oneActionPin();
  const workflowPins = callerFiles.flatMap((file) =>
    pins(read(file), callerPinPattern),
  );
  expect(workflowPins.length).toBeGreaterThan(0);
  expect(new Set(workflowPins).size).toBe(1);
  const workflowPin = workflowPins[0]!;
  expect(workflowPin).toMatch(/^[0-9a-f]{40}$/);
  expect(() =>
    git(["cat-file", "-e", `${workflowPin}^{commit}`]),
  ).not.toThrow();
  expect(() =>
    git(["merge-base", "--is-ancestor", runtimePin, workflowPin]),
  ).not.toThrow();

  const reusable = git([
    "show",
    `${workflowPin}:.github/workflows/agent-run.yml`,
  ]);
  expect(new Set(pins(reusable, actionPinPattern))).toEqual(
    new Set([runtimePin]),
  );

  const changed = git(["diff", "--name-only", `${runtimePin}..${workflowPin}`])
    .split("\n")
    .filter(Boolean);
  expect(changed.length).toBeGreaterThan(0);
  for (const path of changed) {
    expect(
      path.startsWith(".github/workflows/") ||
        path.startsWith("docs/workflows/"),
      `runtime-to-workflow pin commit unexpectedly changes ${path}`,
    ).toBe(true);
  }
});

test("every reusable caller uses the reviewed workflow revision", () => {
  const workflowPins = callerFiles.flatMap((file) =>
    pins(read(file), callerPinPattern),
  );
  expect(new Set(workflowPins).size).toBe(1);
  expect(workflowPins[0]).toMatch(/^[0-9a-f]{40}$/);
});

test("pin-object checks run with full Git history", () => {
  const cases = [
    [".github/workflows/ci.yml", "test"],
    [".github/workflows/managed-agent-tests.yml", "contracts"],
    [".github/workflows/workflow-hardening.yml", "workflow-hardening"],
  ] as const;
  for (const [file, jobId] of cases) {
    const workflow = YAML.parse(read(file)) as {
      jobs?: Record<
        string,
        { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }
      >;
    };
    const checkout = workflow.jobs?.[jobId]?.steps?.find?.((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["fetch-depth"], file).toBe(0);
  }
});
