import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const readme = readFileSync(join(root, "README.md"), "utf8");

test("base-action is documented as an internal shared library", () => {
  expect(readme).toContain("not a standalone GitHub Action");
  expect(readme).toContain("root Action");
});

test("standalone base-action metadata is not present", () => {
  expect(existsSync(join(root, "action.yml"))).toBe(false);
});
