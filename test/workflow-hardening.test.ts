import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAML } from "bun";

const root = join(import.meta.dir, "..");
const action = YAML.parse(readFileSync(join(root, "action.yml"), "utf8")) as {
  inputs: Record<string, unknown>;
};

test("root Action has no legacy provider inputs", () => {
  const forbidden = [
    ["anthropic", "api", "key"].join("_"),
    ["claude", "code", "oauth", "token"].join("_"),
    "settings",
    "claude_args",
    "output_schema_file",
    "managed_cli",
  ];
  for (const name of forbidden) expect(action.inputs[name]).toBeUndefined();
});

test("repository workflows do not call the standalone base Action", () => {
  for (const file of [".github/workflows/claude.yml"]) {
    expect(readFileSync(join(root, file), "utf8")).not.toContain(
      "./base-action",
    );
  }
});

test("ordinary Issue comments keep the Issue-comment job least-privilege", () => {
  const workflow = YAML.parse(
    readFileSync(join(root, ".github/workflows/claude.yml"), "utf8"),
  ) as {
    jobs?: Record<string, { permissions?: Record<string, string> }>;
  };
  const permissions = workflow.jobs?.["issue-comment"]?.permissions;

  expect(permissions).toEqual({
    contents: "read",
    issues: "write",
  });
  expect(permissions?.contents).not.toBe("write");
  expect(permissions?.["pull-requests"]).toBeUndefined();
  expect(permissions?.actions).toBeUndefined();
  expect(workflow.jobs?.["fork-check"]?.permissions).toEqual({
    "pull-requests": "read",
  });
  expect(workflow.jobs?.["pr-mention"]?.permissions).toEqual({
    contents: "read",
    "pull-requests": "write",
  });
});

test("the comment workflow reserves implementation verbs only on Issues", () => {
  const workflow = readFileSync(
    join(root, ".github/workflows/claude.yml"),
    "utf8",
  );
  expect(workflow).toContain(
    'if [[ -z "$PR_NUMBER" && "$ISSUE_COMMENT_BODY" =~',
  );
  expect(workflow).toContain("(implement-pr|implement)([[:space:]]|$)");
});
test("Issue implementation workflows isolate the secret-free authorization and draft PR permissions", () => {
  const readImplementationWorkflow = (name: string) =>
    YAML.parse(
      readFileSync(join(root, ".github/workflows", `${name}.yml`), "utf8"),
    ) as {
      jobs: {
        authorize: { permissions: Record<string, string> };
        implement: {
          needs: string;
          "runs-on": string;
          concurrency: { group: string; "cancel-in-progress": boolean };
          permissions: Record<string, string>;
          steps: unknown[];
        };
      };
    };
  const branch = readImplementationWorkflow("issue-implement");
  const draft = readImplementationWorkflow("issue-implement-pr");
  for (const workflow of [branch, draft]) {
    expect(workflow.jobs.authorize.permissions).toEqual({
      contents: "read",
      issues: "read",
    });
    expect(JSON.stringify(workflow.jobs.authorize)).not.toContain("secrets.");
    expect(workflow.jobs.implement.needs).toBe("authorize");
    expect(workflow.jobs.implement["runs-on"]).toBe("ubuntu-24.04-firewall");
    expect(workflow.jobs.implement.concurrency["cancel-in-progress"]).toBe(
      false,
    );
    expect(JSON.stringify(workflow.jobs.implement.steps)).toContain(
      "vars.AGENT_ISSUE_IMPLEMENTATION_POLICY",
    );
  }
  expect(branch.jobs.implement.concurrency.group).toBe(
    draft.jobs.implement.concurrency.group,
  );
  expect(branch.jobs.implement.permissions).toEqual({
    contents: "write",
    issues: "write",
  });
  expect(draft.jobs.implement.permissions).toEqual({
    contents: "write",
    issues: "write",
    "pull-requests": "write",
    actions: "read",
  });
});

test("workflow hardening checks out pinned Git objects", () => {
  const workflow = YAML.parse(
    readFileSync(
      join(root, ".github/workflows/workflow-hardening.yml"),
      "utf8",
    ),
  ) as {
    jobs?: {
      "workflow-hardening"?: {
        steps?: Array<{ name?: string; with?: Record<string, unknown> }>;
      };
    };
  };
  const checkout = workflow.jobs?.["workflow-hardening"]?.steps?.find(
    (step) => step.name === "Checkout repository",
  );
  expect(checkout?.with?.["fetch-depth"]).toBe(0);
});

type ManagedStep = {
  name: string;
  uses: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};

const revision = "a".repeat(40);
const managedAction = "cityofstars-UniApp/claude-code-action@" + revision;
const localManagedAction = "./actions/agent";

type DispatchInput = {
  type: string;
  options: readonly string[];
  default: string;
};

function managedStep(backend: unknown, uses = managedAction): ManagedStep {
  return {
    name: "Run Agent",
    uses,
    with: { agent_backend: backend },
  };
}

function checkFixture({
  step,
  jobEnvironment,
  workflowEnvironment,
  dispatch,
  runner = "ubuntu-24.04-firewall",
  includePolicy = true,
}: {
  step: ManagedStep;
  jobEnvironment?: Record<string, string>;
  runner?: string | null;
  includePolicy?: boolean;
  workflowEnvironment?: Record<string, string>;
  dispatch?: Partial<Record<"backend" | "agent_backend", DispatchInput>>;
}) {
  const fixture = mkdtempSync(join(tmpdir(), "workflow-hardening-"));
  try {
    const github = join(fixture, ".github");
    const workflows = join(github, "workflows");
    mkdirSync(workflows, { recursive: true });
    if (includePolicy)
      writeFileSync(
        join(github, "egress-firewall.yaml"),
        "mode: enforce\nallow:\n  - api.github.com\n",
      );
    if (step.uses === localManagedAction || step.uses === "$/actions/agent") {
      const localAction = join(fixture, localManagedAction);
      mkdirSync(localAction, { recursive: true });
      writeFileSync(
        join(localAction, "action.yml"),
        YAML.stringify({
          name: "Local Agent fixture",
          inputs: { agent_backend: { description: "Managed backend" } },
          runs: {
            using: "composite",
            steps: [{ shell: "bash", run: "echo fixture" }],
          },
        }),
      );
    }

    writeFileSync(
      join(workflows, "fixture.yml"),
      YAML.stringify({
        on: dispatch
          ? {
              workflow_dispatch: {
                inputs: dispatch,
              },
            }
          : "workflow_dispatch",
        env: workflowEnvironment,
        jobs: {
          agent: {
            ...(runner === null ? {} : { "runs-on": runner }),
            env: jobEnvironment,
            steps: [step],
          },
        },
      }),
    );
    const result = spawnSync(
      process.platform === "win32" ? "python" : "python3",
      [join(root, ".github/scripts/check_workflow_hardening.py")],
      { cwd: fixture, encoding: "utf8", timeout: 15_000 },
    );
    expect(result.error).toBeUndefined();
    return result;
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

test.each(["codex", "codebuddy"])(
  "hardening accepts a literal %s step with its own configuration",
  (backend) => {
    const step = managedStep(backend);
    step.with = {
      ...step.with,
      ...(backend === "codex"
        ? { codex_main_model: "provider/model" }
        : { model: "native-model" }),
    };
    const result = checkFixture({
      step,
      jobEnvironment: { [backend.toUpperCase() + "_API_KEY"]: "test-sentinel" },
      dispatch: {
        backend: {
          type: "choice",
          options: ["codex", "codebuddy"],
          default: backend,
        },
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("checked 1 job(s)");
  },
);

test.each([
  ["removed", "claude"],
  ["test-only", "fake"],
  ["unknown", "other"],
  ["missing", undefined],
  ["blank", ""],
  ["dynamic", "${{ inputs.backend }}"],
])("hardening rejects a %s Action backend", (_label, backend) => {
  const result = checkFixture({ step: managedStep(backend) });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(
    "set one literal 'agent_backend' to codex or codebuddy",
  );
});

test.each([
  "anthropics/claude-code-action",
  "anthropics/claude-code-action/base-action",
  "anthropics/claude-code-base-action",
])("hardening rejects unsupported upstream Action %s", (repository) => {
  const step = managedStep("codex", repository + "@" + revision);
  step.with = {
    ...step.with,
    claude_args: "legacy-argument-sentinel",
    anthropic_api_key: "legacy-credential-sentinel",
  };
  const result = checkFixture({ step });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(
    "unsupported upstream Anthropic Action '" + repository + "'",
  );
});

test.each(["codex", "codebuddy"])(
  "hardening accepts a local composite Action with %s",
  (backend) => {
    const result = checkFixture({
      step: managedStep(backend, localManagedAction),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("checked 1 job(s)");
  },
);

test.each([
  ["missing", undefined],
  ["test-only", "fake"],
])(
  "hardening rejects a local composite Action with a %s backend",
  (_label, backend) => {
    const result = checkFixture({
      step: managedStep(backend, localManagedAction),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "set one literal 'agent_backend' to codex or codebuddy",
    );
  },
);

const validDispatch: DispatchInput = {
  type: "choice",
  options: ["codex", "codebuddy"],
  default: "codex",
};
const invalidDispatches = [
  [
    "a removed backend option",
    { ...validDispatch, options: ["codex", "claude"] },
  ],
  [
    "a test-only backend option",
    { ...validDispatch, options: ["codex", "fake"] },
  ],
  ["a non-choice type", { ...validDispatch, type: "string" }],
  ["empty options", { ...validDispatch, options: [] }],
  [
    "a default outside the options",
    { ...validDispatch, options: ["codebuddy"] },
  ],
] as const;

for (const name of ["backend", "agent_backend"] as const) {
  test("hardening accepts valid dispatch choices for " + name, () => {
    const result = checkFixture({
      step: managedStep("codex"),
      dispatch: { [name]: validDispatch },
    });
    expect(result.status).toBe(0);
  });

  test.each(invalidDispatches)(
    "hardening rejects " + name + " dispatch with %s",
    (_label, declaration) => {
      const result = checkFixture({
        step: managedStep("codex"),
        dispatch: { [name]: declaration },
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        "workflow_dispatch input '" +
          name +
          "' must offer literal codex or codebuddy choices with a default from those choices",
      );
    },
  );
}

test.each([
  ["codex", "codebuddy_api_key", "codebuddy"],
  ["codex", "model", "codebuddy"],
  ["codebuddy", "codex_main_model", "codex"],
])("hardening rejects cross-backend input %s / %s", (backend, input, owner) => {
  const step = managedStep(backend);
  step.with = { ...step.with, [input]: "test-sentinel" };
  const result = checkFixture({ step });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(
    "'with." +
      input +
      "' configures " +
      owner +
      " and must not be passed to " +
      backend,
  );
  expect(result.stdout).not.toContain("test-sentinel");
});

test.each(["workflow", "job", "step"])(
  "hardening rejects cross-backend environment from the %s",
  (scope) => {
    const step = managedStep("codebuddy");
    const env = { INPUT_CODEX_SUBAGENT_API_KEY: "test-sentinel" };
    if (scope === "step") step.env = env;
    const result = checkFixture({
      step,
      jobEnvironment: scope === "job" ? env : undefined,
      workflowEnvironment: scope === "workflow" ? env : undefined,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "'env.INPUT_CODEX_SUBAGENT_API_KEY' configures codex and must not be passed to codebuddy",
    );
    expect(result.stdout).not.toContain("test-sentinel");
  },
);

test.each([null, "ubuntu-latest"])(
  "self-repository Action rejects runner %j",
  (runner) => {
    const result = checkFixture({
      step: managedStep("codex", "$/actions/agent"),
      runner,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "must have 'runs-on: ubuntu-24.04-firewall'",
    );
  },
);

test("self-repository Action requires enforce policy evidence", () => {
  const result = checkFixture({
    step: managedStep("codex", "$/actions/agent"),
    includePolicy: false,
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(".github/egress-firewall.yaml is missing");
});

test("self-repository Action cannot override the workflow revision", () => {
  const result = checkFixture({
    step: managedStep("codex", "$/actions/agent@main"),
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("must use the running commit");
});
