#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import { escapeWorkflowCommands } from "../src/log";

describe("escapeWorkflowCommands", () => {
  test.each([
    ["::warning::x", "\\::warning::x"],
    ["a\n::warning::x", "a\n\\::warning::x"],
    ["a\r::warning::x", "a\r\\::warning::x"],
    ["a\r\n \t::warning::x", "a\r\n \t\\::warning::x"],
    [" \u0085 ::warning::x", " \u0085 \\::warning::x"],
    ["::warning file=a::x", "\\::warning file=a::x"],
    ["a ##[warning]x", "a ##[\\warning]x"],
    ["##[##[warning]x", "##[\\##[\\warning]x"],
    ["####[warning]x", "####[\\warning]x"],
  ])("escapes %j", (text, escaped) => {
    expect(escapeWorkflowCommands(text)).toBe(escaped);
  });

  test.each(["std::string::npos", "## [x]", "a: b", "- see ::x", ""])(
    "keeps %j",
    (text) => {
      expect(escapeWorkflowCommands(text)).toBe(text);
    },
  );
});

test("escapeConsoleOutput escapes what console writes, and not @actions/core", () => {
  const { stdout, stderr } = spawnSync(
    process.execPath,
    [
      "-e",
      `import { escapeConsoleOutput } from "./src/log";
       import * as core from "@actions/core";
       escapeConsoleOutput();
       console.log("a\\n::warning::b", { c: "##[warning]d" }, "100%s");
       console.error("failed:", new Error("\\n::warning::e"));
       try { await Bun.$\`git no-such-command\`.quiet(); } catch (e) { console.error(e); }
       core.warning("f\\n::warning::g");`,
    ],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" },
  );
  const out = stdout.replaceAll("\r\n", "\n");
  const err = stderr.replaceAll("\r\n", "\n");
  expect(out).toContain("a\n\\::warning::b");
  expect(out).toContain("##[\\warning]d");
  expect(out).toContain("100%s");
  expect(out).toContain("\n::warning::f%0A::warning::g\n");
  expect(err).toContain("\n\\::warning::e");
  expect(err).toContain("no-such-command' is not a git command");
});
