import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isEnforcePolicy } from "../scripts/check-caller-egress-policy";
import { flows, templatePath } from "../scripts/agent-caller-paths";

type Step = {
  uses?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
  id?: string;
  run?: string;
};

type Job = {
  if?: string;
  uses?: string;
  steps?: Step[];
  needs?: string;
  with?: Record<string, string>;
  secrets?: Record<string, string>;
  permissions?: Record<string, string>;
  "runs-on"?: string;
};

type Workflow = {
  permissions?: Record<string, string>;
  on: {
    issue_comment?: { types: string[] };
    workflow_run?: { types: string[]; workflows: string[] };
    workflow_call?: {
      inputs?: Record<string, { type: string }>;
      secrets?: Record<string, unknown>;
    };
  };
  jobs: Record<string, Job>;
};

async function workflow(path: string): Promise<Workflow> {
  return Bun.YAML.parse(
    await Bun.file(join(import.meta.dir, "..", path)).text(),
  ) as Workflow;
}

const jobsByFlow = {
  comment: ["comment.yml", "issue-comment", "pr-mention"],
  "pr-review": ["pr-review.yml", "review-ci-success", "review-command"],
  implement: ["implement.yml", "implement"],
  "implement-pr": ["implement-pr.yml", "implement"],
} as const;

for (const [flow, [filename, ...jobIds]] of Object.entries(jobsByFlow)) {
  test(`${flow} exposes its direct managed jobs to reusable callers`, async () => {
    const shared = await workflow(`.github/workflows/${filename}`);
    expect(shared.on.issue_comment).toEqual({ types: ["created"] });
    expect(shared.on.workflow_call?.secrets).toBeDefined();
    for (const id of jobIds) {
      const job = shared.jobs[id]!;
      expect(job.if).toContain("github.actor_id == '147187107'");
      expect(job.if).toContain("github.triggering_actor == github.actor");
      expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
      const agents = job.steps?.filter((step) => step.uses === "$/") ?? [];
      expect(agents.map((step) => step.with?.agent_backend)).toEqual([
        "codex",
        "codebuddy",
      ]);
      for (const agent of agents) {
        expect(agent.with?.flow_id).toBe(flow);
        expect(agent.with?.require_egress_policy).toBe("true");
        const other =
          agent.with?.agent_backend === "codex" ? "codebuddy" : "codex";
        const supplied = { ...agent.with, ...agent.env };
        for (const field of Object.keys(supplied))
          expect(field.toLowerCase()).not.toStartWith(`${other}_`);
      }
    }
  });
}

test("the copyable CI marker is the direct CI marker with the same opened-only guard", async () => {
  const shared = await workflow(".github/workflows/ci-all.yml");
  const example = await workflow("examples/ci-opening-marker.yml");
  const marker = example.jobs["mark-pr-opened"]!;
  expect(shared.jobs["mark-pr-opened"]).toEqual(marker);
  expect(marker.permissions).toEqual({});
  expect(marker.if?.trim().split(/\s+&&\s+/)).toEqual([
    "github.event_name == 'pull_request'",
    "github.event.action == 'opened'",
    "github.actor_id == '147187107'",
    "github.triggering_actor == github.actor",
    "github.event.pull_request.head.repo.id == github.event.repository.id",
  ]);
});

test.each([
  undefined,
  {},
  { mode: "log", allow: ["api.github.com"] },
  { mode: "enforce", allow: [] },
  { mode: "enforce", allow: ["*.github.com"] },
  { mode: "enforce", allow: ["https://github.com"] },
])("rejects missing or invalid caller egress policy %j", (policy) => {
  expect(isEnforcePolicy(policy)).toBe(false);
});

test("accepts a caller enforce policy with exact hostnames", () => {
  expect(isEnforcePolicy({ mode: "enforce", allow: ["api.github.com"] })).toBe(
    true,
  );
});

const commonInputs = {
  agent_backend: "AGENT_BACKEND",
  diagnostic_mode: "AGENT_DIAGNOSTIC_MODE",
  timeout_seconds: "AGENT_TIMEOUT_SECONDS",
  max_parallel_nodes: "AGENT_MAX_PARALLEL_NODES",
  codex_main_model: "CODEX_MAIN_MODEL",
  codex_subagent_model: "CODEX_SUBAGENT_MODEL",
  codebuddy_model: "CODEBUDDY_MODEL",
  codebuddy_internet_environment: "CODEBUDDY_INTERNET_ENVIRONMENT",
};
const ciInputs = {
  ci_workflow_name: "AGENT_PR_CI_WORKFLOW_NAME",
  ci_workflow_path: "AGENT_PR_CI_WORKFLOW_PATH",
};

test("only the review caller routes designated CI completions", async () => {
  for (const flow of flows) {
    const caller = await workflow(templatePath(flow));
    expect(caller.on).toEqual({
      issue_comment: { types: ["created"] },
      ...(flow === "pr-review"
        ? { workflow_run: { workflows: ["CI All"], types: ["completed"] } }
        : {}),
    });
    expect(caller.permissions).toEqual({});
    expect(Object.keys(caller.jobs)).toEqual([flow]);
  }
  const caller = await workflow(templatePath("pr-review"));
  expect(caller.jobs["pr-review"]?.if?.replace(/\s+/g, " ").trim()).toBe(
    "github.actor_id == '147187107' && github.triggering_actor == github.actor && " +
      "(github.event_name == 'workflow_run' || " +
      "(github.event_name == 'issue_comment' && github.event.issue.pull_request != null))",
  );
  for (const flow of ["comment", "implement", "implement-pr"] as const) {
    const caller = await workflow(templatePath(flow));
    const gate = caller.jobs[flow]?.if?.replace(/\s+/g, " ").trim();
    const eventGate =
      flow === "comment" ? "" : " && github.event.issue.pull_request == null";
    expect(gate, flow).toBe(
      "github.actor_id == '147187107' && github.triggering_actor == github.actor && " +
        "github.event_name == 'issue_comment'" +
        eventGate,
    );
  }
});

test("each thin caller job forwards the settings and model secrets by name", async () => {
  const permissions = {
    comment: { contents: "read", issues: "write", "pull-requests": "write" },
    "pr-review": {
      actions: "read",
      contents: "read",
      "pull-requests": "write",
    },
    implement: { contents: "write", issues: "write" },
    "implement-pr": {
      actions: "read",
      contents: "write",
      issues: "write",
      "pull-requests": "write",
    },
  };
  for (const flow of flows) {
    const caller = await workflow(templatePath(flow));
    const job = caller.jobs[flow]!;
    expect(job.permissions, flow).toEqual(permissions[flow]);
    const expectedInputs = {
      ...commonInputs,

      ...(flow.startsWith("implement")
        ? { write_policy: "AGENT_ISSUE_IMPLEMENTATION_POLICY" }
        : {}),
    };
    expect(Object.keys(job).sort(), flow).toEqual([
      "if",
      "permissions",
      "secrets",
      "uses",
      "with",
    ]);
    expect(job.with, flow).toEqual({
      ...Object.fromEntries(
        Object.entries(expectedInputs).map(([input, variable]) => [
          input,
          `${"${{"} vars.${variable} }}`,
        ]),
      ),
      ...(flow === "pr-review"
        ? {
            ci_workflow_name: "CI All",
            ci_workflow_path: ".github/workflows/ci-all.yml",
          }
        : {}),
    });
    expect(job.secrets, flow).toEqual({
      CODEX_MAIN_API_KEY: "${{ secrets.CODEX_MAIN_API_KEY }}",
      CODEX_SUBAGENT_API_KEY: "${{ secrets.CODEX_SUBAGENT_API_KEY }}",
      CODEBUDDY_API_KEY: "${{ secrets.CODEBUDDY_API_KEY }}",
    });
  }
});

test("each shared job consumes the declared caller settings with a direct-event fallback", async () => {
  const expression =
    /inputs\.(\w+) \|\| \(job\.workflow_ref == github\.workflow_ref && vars\.(\w+)\)/g;
  for (const [flow, [filename]] of Object.entries(jobsByFlow)) {
    const shared = await workflow(`.github/workflows/${filename}`);
    const expected = {
      ...commonInputs,
      ...(flow === "pr-review" ? ciInputs : {}),
      ...(flow.startsWith("implement")
        ? { write_policy: "AGENT_ISSUE_IMPLEMENTATION_POLICY" }
        : {}),
    };
    expect(Object.keys(shared.on.workflow_call?.inputs ?? {}).sort()).toEqual(
      Object.keys(expected).sort(),
    );
    for (const [name, declared] of Object.entries(
      shared.on.workflow_call?.inputs ?? {},
    ))
      expect(declared.type, name).toBe("string");
    for (const job of Object.values(shared.jobs)) {
      const jobSource = JSON.stringify(job);
      const verified = [...jobSource.matchAll(expression)];
      expect(jobSource.match(/vars\./g)?.length ?? 0).toBe(verified.length);
      for (const [, input, variable] of verified)
        expect(expected[input as keyof typeof expected], filename).toBe(
          variable,
        );
    }
    const selectors = Object.values(shared.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.id === "select");
    for (const select of selectors)
      expect(select.env?.AGENT_BACKEND).toContain("inputs.agent_backend");
    if (!flow.startsWith("implement")) continue;
    const authorize = shared.jobs.authorize!.steps!.find(
      (step) => step.id === "authorize",
    )!;
    expect(authorize.uses).toBe("$/.github/actions/flow-preflight");
    expect(authorize.with).toMatchObject({
      operation: flow,
      write_policy:
        "${{ inputs.write_policy || (job.workflow_ref == github.workflow_ref && vars.AGENT_ISSUE_IMPLEMENTATION_POLICY) || '' }}",
    });
    expect(shared.jobs.implement!.needs).toBe("authorize");
    for (const agent of shared.jobs.implement!.steps!.filter(
      (step) => step.uses === "$/",
    )) {
      expect(agent.with?.write_policy).toBe(authorize.with?.write_policy);
      expect(agent.env?.AGENT_IMPLEMENTATION_AUTHORIZATION).toBe(
        "${{ needs.authorize.outputs.grant }}",
      );
    }
  }
});

test("the same-repository acceptance caller explicitly maps every review input and secret", async () => {
  const caller = await workflow(
    ".github/workflows/agent-reusable-acceptance.yml",
  );
  const review = await workflow(".github/workflows/pr-review.yml");
  const job = caller.jobs["reusable-task"]!;
  expect(job.uses).toBe("$/.github/workflows/pr-review.yml");
  expect(job.with).toEqual(
    Object.fromEntries(
      Object.entries({ ...commonInputs, ...ciInputs }).map(
        ([input, variable]) => [input, `${"${{"} vars.${variable} }}`],
      ),
    ),
  );
  expect(job.secrets).toEqual(
    Object.fromEntries(
      Object.keys(review.on.workflow_call!.secrets!).map((key) => [
        key,
        `${"${{"} secrets.${key} }}`,
      ]),
    ),
  );
});

test.skipIf(process.platform === "win32")(
  "preflight dispatch uses the expected trusted entrypoints",
  async () => {
    const manifest = Bun.YAML.parse(
      await Bun.file(
        join(import.meta.dir, "../.github/actions/flow-preflight/action.yml"),
      ).text(),
    ) as {
      runs: { steps: Step[] };
    };
    const dispatch = manifest.runs.steps.find(
      (step) => step.id === "check",
    )!.run!;
    const directory = mkdtempSync(join(tmpdir(), "flow-preflight-"));
    try {
      writeFileSync(
        join(directory, "bun"),
        "#!/bin/bash\nprintf '%s\n' \"$@\"\n",
        { mode: 0o755 },
      );
      for (const [operation, path] of [
        ["implement", "src/entrypoints/authorize-issue-implementation.ts"],
        ["implement-pr", "src/entrypoints/authorize-issue-implementation.ts"],
        ["resolve-ci", "scripts/resolve-ci-success-review.ts"],
        ["invalid", null],
      ] as const) {
        const result = Bun.spawnSync([Bun.which("bash")!, "-c", dispatch], {
          env: { IMPLEMENTATION_FLOW: operation, PATH: directory },
        });
        if (path === null) {
          expect(result.exitCode).toBe(1);
          expect(result.stderr.toString()).toContain(
            "Unsupported preflight operation",
          );
        } else {
          expect(result.exitCode).toBe(0);
          expect(result.stdout.toString().trim().split("\n")).toEqual([
            "--no-env-file",
            "run",
            path,
          ]);
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "trusted Action checks the committed caller policy before isolation and ignores caller Bun configuration",
  async () => {
    const root = join(import.meta.dir, "..");
    const manifest = Bun.YAML.parse(
      await Bun.file(join(root, "action.yml")).text(),
    ) as {
      runs: {
        steps: (Step & {
          name: string;
          if?: string;
          "working-directory"?: string;
        })[];
      };
    };
    const steps = manifest.runs.steps;
    const policyAt = steps.findIndex(
      (step) => step.name === "Validate the calling repository's egress policy",
    );
    const policy = steps[policyAt]!;
    expect(policyAt).toBeGreaterThan(
      steps.findIndex((step) => step.name === "Install Dependencies"),
    );
    expect(policyAt).toBeLessThan(
      steps.findIndex((step) => step.name === "Prepare managed CLI isolation"),
    );
    expect(policy.if).toBe("inputs.require_egress_policy == 'true'");
    expect(policy["working-directory"]).toBe("${{ github.action_path }}");
    expect(policy.run).toContain(
      '--config="${GITHUB_ACTION_PATH}/bunfig.toml"',
    );
    expect(policy.run).toContain(
      '--tsconfig-override="${GITHUB_ACTION_PATH}/tsconfig.json"',
    );
    expect(policy.run).toContain("--no-env-file");

    const workspace = mkdtempSync(join(tmpdir(), "caller-egress-"));
    const policyFile = join(workspace, ".github/egress-firewall.yaml");
    function git(...args: string[]): string {
      const result = Bun.spawnSync(["git", "-C", workspace, ...args]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    }
    function commit(): string {
      git("add", ".");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "Fixture policy",
      );
      return git("rev-parse", "HEAD");
    }
    function check(sha: string, expected: number) {
      const result = Bun.spawnSync(["bash", "-c", policy.run!], {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_ACTION_PATH: root,
          GITHUB_WORKSPACE: workspace,
          GITHUB_SHA: sha,
        },
      });
      expect(result.exitCode, result.stderr.toString()).toBe(expected);
      if (expected !== 0)
        expect(result.stderr.toString()).toContain(
          "must include .github/egress-firewall.yaml",
        );
    }

    try {
      git("init", "-q");
      mkdirSync(join(workspace, ".github"));
      writeFileSync(
        join(workspace, "bunfig.toml"),
        'preload = ["./preload.ts"]\n',
      );
      writeFileSync(join(workspace, "preload.ts"), "process.exit(0);\n");
      writeFileSync(
        join(workspace, "tsconfig.json"),
        "{ malformed caller config",
      );
      const missing = commit();
      writeFileSync(policyFile, "mode: enforce\nallow: [");
      const malformed = commit();
      rmSync(policyFile);
      symlinkSync("../preload.ts", policyFile);
      const symlink = commit();
      rmSync(policyFile);
      mkdirSync(policyFile);
      writeFileSync(
        join(policyFile, "nested"),
        "mode: enforce\nallow: [api.github.com]\n",
      );
      const directory = commit();
      rmSync(policyFile, { recursive: true });
      writeFileSync(policyFile, "mode: enforce\nallow: [api.github.com]\n");
      const valid = commit();
      writeFileSync(policyFile, "mode: log\n"); // The checker uses the committed policy.
      check(valid, 0);
      for (const sha of [
        missing,
        malformed,
        symlink,
        directory,
        "invalid",
        "a".repeat(40),
      ])
        check(sha, 1);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "manual review gates the PR target and leading command before lookup",
  async () => {
    const review = await workflow(".github/workflows/pr-review.yml");
    const gate = review.jobs["fork-check"]!;
    expect(gate.if).toContain("github.event.issue.pull_request != null");
    const script = gate.steps!.find((step) => step.id === "check")!.run!;
    const directory = mkdtempSync(join(tmpdir(), "review-command-"));
    const output = join(directory, "output");
    try {
      for (const [pr, body, expected] of [
        ["", "@agent review-pr", false],
        ["42", "@agent please review-pr", false],
        ["42", "please @agent review-pr", false],
        ["42", "@agent review-pr-later", false],
        ["42", "@AGENT review-pr", false],
        ["42", "  @agent review-pr\nPlease focus on correctness", true],
      ] as const) {
        writeFileSync(output, "");
        const result = Bun.spawnSync(
          ["bash", "-c", 'gh() { printf "true\\n"; };\n' + script],
          {
            cwd: directory,
            env: {
              ...process.env,
              PR_NUMBER: pr,
              COMMENT_BODY: body,
              GITHUB_OUTPUT: output,
            },
          },
        );
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(
          (await Bun.file(output).text()).includes("run-multi=true"),
          body,
        ).toBe(expected);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
