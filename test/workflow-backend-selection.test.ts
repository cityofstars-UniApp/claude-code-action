import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAML } from "bun";

const root = join(import.meta.dir, "..");
const selectors = [
  [
    "claude.yml",
    "issue-comment",
    "AGENT_BACKEND must be empty or one of codex or codebuddy.",
  ],
  [
    "claude.yml",
    "pr-mention",
    "AGENT_BACKEND must be empty or one of codex or codebuddy.",
  ],
  [
    "pr-review-multi.yml",
    "review-ci-success",
    "AGENT_BACKEND must be empty or one of codex or codebuddy.",
  ],
  [
    "pr-review-multi.yml",
    "review-command",
    "AGENT_BACKEND must be empty or one of codex or codebuddy.",
  ],
  ["issue-implement.yml", "implement", "Unsupported AGENT_BACKEND."],
  ["issue-implement-pr.yml", "implement", "Unsupported AGENT_BACKEND."],
] as const;

function workflowSource(file: string): string {
  return readFileSync(join(root, ".github/workflows", file), "utf8");
}

describe.skipIf(process.platform === "win32")(
  "direct workflow Bash selectors",
  () => {
    for (const [file, job, rejection] of selectors) {
      test.each(["claude", "fake"])(
        file + " / " + job + " rejects %s",
        (backend) => {
          const workflow = YAML.parse(workflowSource(file)) as {
            jobs?: Record<
              string,
              { steps?: Array<{ id?: string; shell?: string; run?: string }> }
            >;
          };
          const selector = workflow.jobs?.[job]?.steps?.find(
            ({ id }) => id === "select",
          );
          expect(selector?.shell).toBe("bash");
          expect(selector?.run).toBeDefined();

          const directory = mkdtempSync(join(tmpdir(), "workflow-backend-"));
          const output = join(directory, "output");
          writeFileSync(output, "", "utf8");
          try {
            const result = spawnSync(
              "bash",
              ["--noprofile", "--norc", "-c", selector!.run!],
              {
                env: {
                  PATH: process.env.PATH,
                  AGENT_BACKEND: backend,
                  COMMENT_BODY: "",
                  GITHUB_OUTPUT: output,
                },
                encoding: "utf8",
              },
            );
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(rejection);
            expect(readFileSync(output, "utf8")).toBe("");
          } finally {
            rmSync(directory, { recursive: true, force: true });
          }
        },
      );
    }
  },
);

test("repository workflows expose only the production backends", () => {
  expect(existsSync(join(root, ".github/workflows/claude-review.yml"))).toBe(
    false,
  );
  expect(existsSync(join(root, "examples/claude.yml"))).toBe(false);
  for (const file of [
    "claude.yml",
    "agent-run.yml",
    "agent-reusable-acceptance.yml",
    "agent-smoke-test.yml",
    "issue-implement.yml",
    "issue-implement-pr.yml",
    "pr-review-multi.yml",
  ]) {
    const source = workflowSource(file);
    expect(source).not.toMatch(/\b(?:CLAUDE|ANTHROPIC)_[A-Z_]+/iu);
    expect(source).not.toMatch(/\bagent_backend:\s*(?:claude|fake)\b/u);
  }
});
