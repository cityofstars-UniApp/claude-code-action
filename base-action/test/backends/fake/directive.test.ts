import { describe, expect, test } from "bun:test";

import {
  FakeDirectiveError,
  parseFakeDirective,
} from "../../../src/backends/fake/directive";
import {
  FAKE_DIRECTIVE_MAX_STEPS,
  FAKE_SLEEP_TOTAL_MAX_MS,
} from "../../../src/backends/fake/types";

const wrap = (payload: string) =>
  `<local-fake-backend version="1">\n${payload}\n</local-fake-backend>`;

describe("fake directive parser", () => {
  test("parses workspace, sleep and result steps", () => {
    const directive = parseFakeDirective(
      wrap(`
node: review-correctness
steps:
  - kind: workspace
    tool: Read
    arguments:
      file_path: /agent/diff/changes.diff
  - kind: workspace
    tool: Glob
    arguments:
      pattern: "**/*.ts"
      path: /agent/workspace
  - kind: workspace
    tool: Grep
    arguments:
      pattern: firstValue
      path: /agent/workspace
  - kind: sleep
    durationMs: 1500
  - kind: result
    tool: submit_result
    arguments:
      items: []
`),
      "review-correctness",
    );
    expect(directive.steps.map((step) => step.kind)).toEqual([
      "workspace",
      "workspace",
      "workspace",
      "sleep",
      "result",
    ]);
  });

  test("rejects node mismatches and multiple blocks", () => {
    expect(() =>
      parseFakeDirective(wrap("node: router\nsteps: []"), "judge"),
    ).toThrow("does not match judge");
    const one = wrap("node: router\nsteps: []");
    expect(() => parseFakeDirective(`${one}\n${one}`, "router")).toThrow(
      "exactly one",
    );
  });

  test("rejects unknown fields, tools and invalid sleep budgets", () => {
    expect(() =>
      parseFakeDirective(
        wrap(`
node: router
steps:
  - kind: workspace
    tool: Write
    arguments: {}
`),
        "router",
      ),
    ).toThrow(FakeDirectiveError);
    expect(() =>
      parseFakeDirective(
        wrap(`
node: router
steps:
  - kind: sleep
    durationMs: 60000
  - kind: sleep
    durationMs: 60000
  - kind: sleep
    durationMs: 1
`),
        "router",
      ),
    ).toThrow("total budget");
    expect(() =>
      parseFakeDirective(
        wrap(`
node: router
steps:
  - kind: result
    tool: submit_result
    arguments: {}
    extra: true
`),
        "router",
      ),
    ).toThrow(FakeDirectiveError);
  });

  test("enforces the step and prompt limits", () => {
    const steps = Array.from(
      { length: FAKE_DIRECTIVE_MAX_STEPS + 1 },
      () => "  - kind: sleep\n    durationMs: 1",
    ).join("\n");
    expect(() =>
      parseFakeDirective(wrap(`node: router\nsteps:\n${steps}`), "router"),
    ).toThrow("128");
    expect(() => parseFakeDirective("x".repeat(65 * 1024), "router")).toThrow(
      "64 KiB",
    );
  });
});
