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
const repositoryReference = "cityofstars-UniApp/claude-code-action";
const actionRefPattern =
  /^cityofstars-UniApp\/claude-code-action@([0-9a-f]{40})$/;
const callerRefPattern =
  /^cityofstars-UniApp\/claude-code-action\/\.github\/workflows\/agent-run\.yml@([0-9a-f]{40})$/;
const pinOnlyFiles = new Set([
  ".github/workflows/agent-run.yml",
  ".github/workflows/claude-review.yml",
  ".github/workflows/claude.yml",
  "docs/workflows/agent-run.md",
  "docs/workflows/claude-review.md",
  "docs/workflows/claude.md",
]);

function read(relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function usesValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(usesValues);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  return [
    ...(typeof record.uses === "string" ? [record.uses] : []),
    ...Object.values(record).flatMap(usesValues),
  ];
}

function repositoryRefs(source: string): string[] {
  return usesValues(YAML.parse(source)).filter((value) =>
    value.startsWith(repositoryReference),
  );
}

function actionPins(source: string): string[] {
  const refs = repositoryRefs(source);
  expect(refs.length).toBeGreaterThan(0);
  return refs.map((value) => {
    const match = actionRefPattern.exec(value);
    if (match === null) {
      throw new Error(`mutable or invalid Action reference: ${value}`);
    }
    return match[1]!;
  });
}

function callerPins(source: string): string[] {
  const refs = repositoryRefs(source);
  expect(refs.length).toBeGreaterThan(0);
  return refs.map((value) => {
    const match = callerRefPattern.exec(value);
    if (match === null) {
      throw new Error(
        `mutable or invalid reusable workflow reference: ${value}`,
      );
    }
    return match[1]!;
  });
}

function git(args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function oneActionPin(): string {
  const all = actionWorkflows.flatMap((file) => actionPins(read(file)));
  expect(new Set(all).size).toBe(1);
  return all[0]!;
}

test("rejects mutable Action and reusable workflow references", () => {
  expect(() =>
    actionPins(
      "steps:\n  - uses: cityofstars-UniApp/claude-code-action@codex\n",
    ),
  ).toThrow("mutable or invalid Action reference");
  expect(() =>
    callerPins(
      "jobs:\n  agent:\n    uses: cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@codex\n",
    ),
  ).toThrow("mutable or invalid reusable workflow reference");
});

test("all published Action entry points use one full runtime commit", () => {
  const runtimePin = oneActionPin();
  expect(runtimePin).toMatch(/^[0-9a-f]{40}$/);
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
  const workflowPins = callerFiles.flatMap((file) => callerPins(read(file)));
  expect(new Set(workflowPins).size).toBe(1);
  const workflowPin = workflowPins[0]!;
  expect(workflowPin).toMatch(/^[0-9a-f]{40}$/);
  expect(() =>
    git(["cat-file", "-e", `${workflowPin}^{commit}`]),
  ).not.toThrow();
  expect(git(["rev-list", "--parents", "-n", "1", workflowPin])).toBe(
    `${workflowPin} ${runtimePin}`,
  );

  const reusable = git([
    "show",
    `${workflowPin}:.github/workflows/agent-run.yml`,
  ]);
  expect(new Set(actionPins(reusable))).toEqual(new Set([runtimePin]));

  const changed = git(["diff", "--name-only", `${runtimePin}..${workflowPin}`])
    .split("\n")
    .filter(Boolean)
    .sort();
  expect(changed).toEqual([...pinOnlyFiles].sort());
});

test("every reusable caller uses the reviewed workflow revision", () => {
  const workflowPins = callerFiles.flatMap((file) => callerPins(read(file)));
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
    const checkout = workflow.jobs?.[jobId]?.steps?.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["fetch-depth"], file).toBe(0);
  }
});
