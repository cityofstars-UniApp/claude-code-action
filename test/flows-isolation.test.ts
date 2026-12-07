import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isolateTargetConfiguration } from "../src/flows/run-flow";

describe("managed flow target isolation", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    roots.length = 0;
  });

  test("removes executable configuration while preserving project memory", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-isolation-"));
    roots.push(root);

    for (const [directory, file] of [
      [".codex", "config.toml"],
      [".claude", "settings.json"],
      [".codebuddy", "settings.json"],
      [".agents", "skills/review/SKILL.md"],
    ] as const) {
      const path = join(root, directory, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "untrusted executable configuration");
    }
    writeFileSync(join(root, ".mcp.json"), '{"mcpServers":{}}');

    const memory = new Map([
      ["AGENTS.md", "root agents memory"],
      ["CLAUDE.md", "root claude memory"],
      ["CLAUDE.local.md", "local claude memory"],
      ["CODEBUDDY.md", "root codebuddy memory"],
      ["CODEBUDDY.local.md", "local codebuddy memory"],
      ["CODEBUDDY.mdc", "codebuddy mdc memory"],
      ["services/AGENTS.md", "nested agents memory"],
      ["services/CLAUDE.md", "nested claude memory"],
    ]);
    for (const [path, contents] of memory) {
      const destination = join(root, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, contents);
    }

    await isolateTargetConfiguration(root);

    for (const directory of [".codex", ".claude", ".codebuddy", ".agents"]) {
      expect(existsSync(join(root, directory))).toBe(false);
    }
    expect(existsSync(join(root, ".mcp.json"))).toBe(false);
    for (const [path, contents] of memory) {
      expect(readFileSync(join(root, path), "utf8")).toBe(contents);
    }
  });
});
