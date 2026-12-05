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
