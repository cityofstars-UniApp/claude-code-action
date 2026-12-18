import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { YAML } from "bun";
import { flows, templatePath } from "../scripts/agent-caller-paths";

type Job = {
  readonly if?: unknown;
  readonly steps?: readonly unknown[];
};

type Workflow = {
  readonly jobs?: Record<string, Job>;
};

const root = join(import.meta.dir, "..");
const actorGate = "github.actor_id == '147187107'";
const rerunGate = "github.triggering_actor == github.actor";

function readWorkflow(path: string): Workflow {
  return YAML.parse(readFileSync(join(root, path), "utf8")) as Workflow;
}

const agentWorkflows = [
  {
    path: ".github/workflows/comment.yml",
    jobs: ["fork-check", "issue-comment", "pr-mention"],
  },
  {
    path: ".github/workflows/pr-review.yml",
    jobs: ["fork-check", "resolve-ci", "review-ci-success", "review-command"],
  },
  {
    path: ".github/workflows/implement.yml",
    jobs: ["authorize", "implement"],
  },
  {
    path: ".github/workflows/implement-pr.yml",
    jobs: ["authorize", "implement"],
  },
  {
    path: ".github/workflows/agent-smoke-test.yml",
    jobs: ["smoke"],
  },
  ...flows.map((flow) => ({ path: templatePath(flow), jobs: [flow] })),
] as const;

for (const entry of agentWorkflows) {
  test(`${entry.path} gates every Agent job to the repository owner`, () => {
    const workflow = readWorkflow(entry.path);
    for (const jobName of entry.jobs) {
      const job = workflow.jobs?.[jobName];
      expect(job, `${entry.path}:${jobName}`).toBeDefined();
      expect(String(job?.if), `${entry.path}:${jobName}`).toContain(actorGate);
      expect(String(job?.if), `${entry.path}:${jobName}`).toContain(rerunGate);
    }
  });
}

test("no workflow or example exposes an ungated Agent job", () => {
  const paths = [".github/workflows", "examples", "examples/flows"].flatMap(
    (directory) =>
      readdirSync(join(root, directory))
        .filter((file) => /\.ya?ml$/i.test(file))
        .map((file) => join(directory, file)),
  );
  for (const path of paths) {
    const workflow = readWorkflow(path);
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      if (job.if === false) continue;
      const serialized = JSON.stringify(job);
      const mayRunAgent =
        serialized.includes("agent_backend") ||
        serialized.includes("managed_pr") ||
        serialized.includes("claude-code-action@") ||
        serialized.includes("claude-code-action/.github/workflows/") ||
        serialized.includes("_api_key");
      if (mayRunAgent) {
        expect(String(job.if), `${path}:${jobName}`).toContain(actorGate);
        expect(String(job.if), `${path}:${jobName}`).toContain(rerunGate);
      }
    }
  }
});
