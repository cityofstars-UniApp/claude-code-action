import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
  for (const file of [
    ".github/workflows/claude.yml",
    ".github/workflows/agent-run.yml",
  ]) {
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
