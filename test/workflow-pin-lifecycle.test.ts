import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const files = [
  ".github/workflows/claude.yml",
  ".github/workflows/claude-review.yml",
  ".github/workflows/agent-run.yml",
  "examples/agent-run.yml",
] as const;

test("published Agent entry points use one current runtime pin", () => {
  const pins = new Set<string>();
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    for (const match of source.matchAll(
      /cityofstars-UniApp\/claude-code-action(?:[^@\s]*)?@([0-9a-f]{40})/g,
    )) {
      pins.add(match[1]!);
    }
  }

  expect(pins.size).toBe(1);
  const [pin] = pins;
  const caller = readFileSync(join(root, "examples/agent-run.yml"), "utf8");
  expect(caller).toContain(
    `cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@${pin}`,
  );
});
