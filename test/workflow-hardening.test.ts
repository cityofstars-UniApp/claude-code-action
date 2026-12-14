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

test("ordinary Issue comments keep the claude job least-privilege", () => {
  const workflow = YAML.parse(
    readFileSync(join(root, ".github/workflows/claude.yml"), "utf8"),
  ) as {
    jobs?: Record<string, { permissions?: Record<string, string> }>;
  };
  const permissions = workflow.jobs?.claude?.permissions;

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
