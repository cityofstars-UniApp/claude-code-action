import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import {
  callerPath,
  flows,
  sharedPath,
  templatePath,
  type Flow,
} from "../scripts/agent-caller-paths";
import {
  fullSha,
  parseContract,
  planRepository,
  policyPath,
  ciPath,
  selectFlows,
} from "../scripts/agent-rollout-plan";
import { normalizeRepositories } from "../scripts/agent-rollout";
import { validateRepository } from "../scripts/agent-rollout-github";
import {
  renderSelection,
  validateSelection,
} from "../scripts/interactive-agent-rollout";
import {
  buildVariableDefinitions,
  discoverWorkflowVariables,
} from "../scripts/configure-github-variables";

const root = join(import.meta.dir, "..");
const read = (path: string) =>
  readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
const sha = "a".repeat(40);
const marker = read("examples/ci-opening-marker.yml");
const template = (flow: Flow) => read(templatePath(flow));
const policy = read(policyPath);
const oldShared = (_: string, flow: Flow) => read(sharedPath(flow));
const contracts = new Map(
  flows.map((flow) => [flow, parseContract(oldShared("", flow), flow)]),
);
const setup = {
  sha,
  marker,
  policy,
  contracts,
  readTemplate: template,
  readPrevious: oldShared,
};
const ci = read(ciPath);

test.each(["provision", "sync"])(
  "agents:%s help describes the live canonical SHA default",
  (mode) => {
    const result = Bun.spawnSync([
      process.execPath,
      join(root, "scripts/agent-rollout.ts"),
      mode,
      "--help",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(
      "live codex head in cityofstars-UniApp/claude-code-action",
    );
  },
);

test("canonical and target filenames are exact", () => {
  const names = [
    "agent-comment.yml",
    "agent-implement-pr.yml",
    "agent-implement.yml",
    "agent-pr-review.yml",
  ];
  expect(readdirSync(join(root, "examples/flows")).sort()).toEqual(names);
  expect(flows.map(callerPath).sort()).toEqual(
    names.map((name) => ".github/workflows/" + name),
  );
});

test("external variable discovery includes split settings and optional legacy CI identity", async () => {
  const variables = await discoverWorkflowVariables(root, true);
  expect(variables).toContain("AGENT_ISSUE_IMPLEMENTATION_POLICY");
  expect(variables).toContain("AGENT_MAX_PARALLEL_NODES");
  for (const name of [
    "AGENT_PR_CI_WORKFLOW_NAME",
    "AGENT_PR_CI_WORKFLOW_PATH",
  ]) {
    expect(variables).toContain(name);
    const [definition] = buildVariableDefinitions([name]);
    expect(definition?.description).toContain("former combined caller");
    expect(definition?.suggestedValue).toBeUndefined();
  }
});

test("selects personal and organization repositories within the owner boundary", () => {
  expect(normalizeRepositories("me/app,org/demo,ME/APP")).toEqual([
    "ME/APP",
    "org/demo",
  ]);
  expect(normalizeRepositories("app,org/demo", "org")).toEqual([
    "org/app",
    "org/demo",
  ]);
  expect(() => normalizeRepositories("outside/app", "org")).toThrow(
    "Invalid repository selection",
  );
  const repo = {
    full_name: "me/app",
    owner: { login: "me", type: "User" },
    default_branch: "main",
    visibility: "public",
    archived: false,
    disabled: false,
  };
  expect(() => validateRepository(repo, "me", () => false)).not.toThrow();
  expect(() => validateRepository(repo, "other", () => false)).toThrow(
    "you own",
  );
  const org = { ...repo, owner: { login: "org", type: "Organization" } };
  expect(() =>
    validateRepository(org, "me", (name) => name === "org"),
  ).not.toThrow();
  expect(() => validateRepository(org, "me", () => false)).toThrow(
    "organization",
  );
});

test("provision plans only selected callers and the missing policy", () => {
  const files = new Map([
    [ciPath, ci],
    [callerPath("comment"), "name: Previous\n"],
    ["README.md", "unrelated"],
  ]);
  const reads: string[] = [];
  const readFile = (path: string) => {
    reads.push(path);
    return files.get(path);
  };
  const result = planRepository({
    ...setup,
    mode: "provision",
    selected: selectFlows("comment,pr-review"),
    readFile,
  });
  expect(result.changes.map(({ path }) => path)).toEqual([
    policyPath,
    callerPath("comment"),
    callerPath("pr-review"),
  ]);
  expect(result.changes[1]?.before).toBe("name: Previous\n");
  expect(result.changes[1]?.after).toContain("comment.yml@" + sha);
  expect(reads).toEqual([
    ciPath,
    policyPath,
    callerPath("comment"),
    callerPath("pr-review"),
  ]);
  expect(
    planRepository({ ...setup, mode: "provision", selected: flows, readFile })
      .changes,
  ).toHaveLength(5);

  for (const existing of [policy, "mode: audit\n", "invalid: ["]) {
    files.set(policyPath, existing);
    const plan = planRepository({
      ...setup,
      mode: "provision",
      selected: flows,
      readFile,
    });
    expect(plan.changes).toHaveLength(4);
    expect(plan.notices[0]).toContain(
      existing === policy ? "satisfies enforce mode" : "is invalid",
    );
    expect(files.get(policyPath)).toBe(existing);
    expect(files.get("README.md")).toBe("unrelated");
  }
});

test.each([
  undefined,
  ci.replace("CI All", "Other CI"),
  ci.replace("mark-pr-opened:", "marker:"),
  ci.replace("permissions: {}", "permissions: {contents: read}"),
  ci.replace("  pull_request:", "  pull_request: {types: [synchronize]}"),
])("rejects missing or mismatched opening marker prerequisites", (source) => {
  expect(() =>
    planRepository({
      ...setup,
      mode: "provision",
      selected: ["comment"],
      readFile: (path) => {
        expect(path).toBe(ciPath);
        return source;
      },
    }),
  ).toThrow("copy jobs.mark-pr-opened");
});

test("sync changes only source pin bytes across repositories and skips current or missing files", () => {
  for (const flow of ["comment", "pr-review"] as const) {
    const original = template(flow)
      .replace(/^(\s+uses: )(.*)$/m, "$1'$2' # keep")
      .replaceAll("\n", "\r\n");
    const expected = original.replace(/(@)[a-f0-9]{40}/, "$1" + sha);
    for (const source of [original, expected]) {
      const plan = planRepository({
        ...setup,
        mode: "sync",
        selected: flows,
        readFile: (path) => (path === callerPath(flow) ? source : undefined),
      });
      expect(plan.changes).toEqual(
        source === expected
          ? []
          : [{ path: callerPath(flow), before: original, after: expected }],
      );
    }
  }
});

test.each(["codex", "v1", "latest", "123abc", "tag@" + sha])(
  "rejects unsupported pins %s",
  (pin) => {
    expect(() => fullSha(pin)).toThrow("40-character");
    expect(() =>
      planRepository({
        ...setup,
        mode: "sync",
        selected: ["comment"],
        readFile: () => template("comment").replace(/@[a-f0-9]{40}/, "@" + pin),
      }),
    ).toThrow("40-character");
  },
);

test.each([
  [
    "input",
    "missing required input",
    (workflow: any) => {
      workflow.on.workflow_call.inputs.required = {
        type: "string",
        required: true,
      };
    },
  ],
  [
    "type",
    "incompatible type for input",
    (workflow: any) => {
      workflow.on.workflow_call.inputs.agent_backend.type = "number";
    },
  ],
  [
    "secret",
    "missing required secret",
    (workflow: any) => {
      workflow.on.workflow_call.secrets.NEW_KEY = { required: true };
    },
  ],
  [
    "output",
    "removed workflow output",
    (workflow: any) => {
      delete workflow.on.workflow_call.outputs.conclusion;
    },
  ],
  [
    "permission",
    "grant contents: write",
    (workflow: any) => {
      workflow.jobs["review-command"].permissions.contents = "write";
    },
  ],
] as const)(
  "sync refuses the entire repository plan on %s drift",
  (_, message, mutate) => {
    const workflow = parse(read(sharedPath("pr-review")));
    mutate(workflow);
    const target = new Map(contracts).set(
      "pr-review",
      parseContract(stringify(workflow), "pr-review"),
    );
    expect(() =>
      planRepository({
        ...setup,
        mode: "sync",
        contracts: target,
        selected: ["comment", "pr-review"],
        readFile: (path) =>
          path === callerPath("comment")
            ? template("comment")
            : template("pr-review"),
      }),
    ).toThrow(message);
  },
);

test("interactive selection rejects unknown entries and encodes script markup", () => {
  const payload = "</script><script>bad()</script>";
  const state = {
    mode: "sync",
    write: false,
    repositories: [payload],
    flows: selectFlows("pr-review"),
  };
  expect(
    renderSelection(
      "<script>const state = __STATE__;</script>",
      state,
      "token",
    ),
  ).not.toContain(payload);
  expect(
    validateSelection(
      { repositories: [payload, payload], flows: ["pr-review"] },
      state,
    ),
  ).toEqual({
    repositories: [payload],
    flows: ["pr-review"],
  });
  expect(() =>
    validateSelection(
      { repositories: ["other/repo"], flows: ["pr-review"] },
      state,
    ),
  ).toThrow("available repository");
  expect(() =>
    validateSelection({ repositories: [payload], flows: ["implement"] }, state),
  ).toThrow("available flow");
});
