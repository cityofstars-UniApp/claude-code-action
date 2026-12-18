import { expect, test } from "bun:test";
import { join } from "node:path";

const outputNames = [
  "backend",
  "conclusion",
  "run_status",
  "session_id",
  "branch_name",
] as const;

const flows = {
  comment: ["claude.yml", "issue-comment", "pr-mention"],
  "pr-review": ["pr-review-multi.yml", "review-ci-success", "review-command"],
  implement: ["issue-implement.yml", "implement"],
  "implement-pr": ["issue-implement-pr.yml", "implement"],
} as const;

type ExpressionOutputs = Record<string, string>;
type ReportedOutputs = Partial<ExpressionOutputs>;
type Workflow = {
  on: {
    workflow_call: {
      outputs: Record<string, { value: string; description: string }>;
    };
  };
  jobs: Record<
    string,
    {
      outputs?: ExpressionOutputs;
      steps: {
        id?: string;
        if?: string;
        uses?: string;
        with?: { agent_backend?: string };
      }[];
    }
  >;
};

async function readYaml<T>(file: string): Promise<T> {
  return Bun.YAML.parse(
    await Bun.file(join(import.meta.dir, "..", file)).text(),
  ) as T;
}

function forwardedOutputs(
  mapping: ExpressionOutputs,
  values: Record<string, ReportedOutputs>,
): ExpressionOutputs {
  return Object.fromEntries(
    Object.entries(mapping).map(([name, expression]) => {
      const references = expression.slice(4, -3).split(" || ");
      const value = references
        .map((reference) => {
          const [, source, , output] = reference.split(".");
          return values[source!]?.[output!] ?? "";
        })
        .find(Boolean);
      return [name, value ?? ""];
    }),
  );
}

const emptyOutputs = Object.fromEntries(outputNames.map((name) => [name, ""]));

for (const [flow, [filename, ...jobIds]] of Object.entries(flows)) {
  test(`${flow} forwards Action outputs from the selected job and backend`, async () => {
    const shared = await readYaml<Workflow>(`.github/workflows/${filename}`);
    const action = await readYaml<{ outputs: Record<string, unknown> }>(
      "action.yml",
    );
    const outputs = shared.on.workflow_call.outputs;
    const writable = flow === "implement" || flow === "implement-pr";
    expect(Object.keys(outputs).sort()).toEqual([...outputNames].sort());
    expect(outputs.branch_name?.description).toBe(
      writable
        ? "Published implementation branch, or empty when the Host reports no branch."
        : "Empty for this read-only flow.",
    );

    const workflowMapping = Object.fromEntries(
      outputNames.map((name) => {
        expect(action.outputs[name], name).toBeDefined();
        const value = outputs[name]!.value;
        expect(value).toBe(
          `${"${{"} ${jobIds.map((job) => `jobs.${job}.outputs.${name}`).join(" || ")} }}`,
        );
        return [name, value];
      }),
    );
    expect(forwardedOutputs(workflowMapping, {})).toEqual(emptyOutputs);

    for (const jobId of jobIds) {
      const job = shared.jobs[jobId]!;
      const jobMapping = job.outputs!;
      expect(Object.keys(jobMapping).sort()).toEqual([...outputNames].sort());
      for (const name of outputNames) {
        expect(jobMapping[name]).toBe(
          `${"${{"} steps.codex.outputs.${name} || steps.codebuddy.outputs.${name} }}`,
        );
      }

      for (const backend of ["codex", "codebuddy"]) {
        const step = job.steps.find(({ id }) => id === backend);
        expect(step?.uses).toBe("$/");
        expect(step?.with?.agent_backend).toBe(backend);
        expect(step?.if).toContain(
          `steps.select.outputs.backend == '${backend}'`,
        );
        const actionOutputs = {
          backend,
          conclusion: "success",
          run_status: "success",
          session_id: "fixture-session",
          ...(writable ? { branch_name: "fixture-implementation" } : {}),
        };
        const result = forwardedOutputs(workflowMapping, {
          [jobId]: forwardedOutputs(jobMapping, { [backend]: actionOutputs }),
        });
        expect(result).toEqual({ ...emptyOutputs, ...actionOutputs });

        const withoutSessionOrBranch = {
          backend,
          conclusion: "neutral",
          run_status: "skipped",
        };
        expect(
          forwardedOutputs(workflowMapping, {
            [jobId]: forwardedOutputs(jobMapping, {
              [backend]: withoutSessionOrBranch,
            }),
          }),
        ).toEqual({ ...emptyOutputs, ...withoutSessionOrBranch });
      }
    }
  });
}

test("the shared caller guide documents the workflow job and output names", async () => {
  const guide = await Bun.file(
    join(import.meta.dir, "../docs/workflows/shared-agent-flows.md"),
  ).text();
  const rows = new Map(
    guide
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .map((line) => {
        const [, first, second] = line.split("|");
        return [first?.trim(), second?.trim()] as const;
      }),
  );
  for (const flow of Object.keys(flows))
    expect(rows.get(`\`${flow}\``)).toBe(`\`needs.${flow}.outputs\``);
  for (const output of outputNames)
    expect(rows.has(`\`${output}\``)).toBe(true);
});
