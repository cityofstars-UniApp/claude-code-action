import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  regenerationCommand,
  repositoryRoot,
  syncGeneratedDocs,
  type GeneratedPage,
} from "../scripts/generate-docs";
import { renderManagedPrContextActionMapping } from "../scripts/action-docs";
import { collectWorkflowVariables } from "../scripts/workflow-variables";

test("checked-in generated documentation is current", async () => {
  const stale = await syncGeneratedDocs(repositoryRoot, "check");
  expect(
    stale,
    `Stale generated documentation:\n${stale.join("\n")}\nRun ${regenerationCommand}`,
  ).toEqual([]);
});

test("the variable table combines references into one numbered row per variable", async () => {
  const guide = await readFile(
    join(repositoryRoot, "docs/guides/configuration.md"),
    "utf8",
  );
  const rows = [...guide.matchAll(/^\| `([A-Z_\d]+)`\s+\|.*$/gm)];
  const variables = rows.map(([, variable]) => variable);
  expect(new Set(variables).size).toBe(variables.length);

  const backend = rows.find(
    ([, variable]) => variable === "AGENT_BACKEND",
  )?.[0];
  expect(backend).toContain("1, 2: [`.github/workflows/claude.yml`]");
  expect(backend).toContain("3: [`.github/workflows/claude-review.yml`]");
  expect(backend).toContain(
    "1. `claude / select · env.AGENT_BACKEND`<br>2. `pr-mention / select · env.AGENT_BACKEND`<br>3. `review / select · env.AGENT_BACKEND`",
  );

  const codexModel = rows.find(
    ([, variable]) => variable === "CODEX_MAIN_MODEL",
  )?.[0];
  expect(codexModel).toContain("1, 2: [`.github/workflows/claude.yml`]");
  expect(codexModel).toContain("3: [`.github/workflows/claude-review.yml`]");
  expect(codexModel).toContain("4: [`examples/agent-run.yml`]");

  const reviewContext = rows.find(
    ([, variable]) => variable === "AGENT_PR_REVIEW_CONTEXT",
  )?.[0];
  expect(reviewContext).toContain("1, 2, 3: [`.github/workflows/claude.yml`]");
  expect(reviewContext).toContain(
    "4, 5, 6: [`.github/workflows/claude-review.yml`]",
  );
  expect(reviewContext).toContain("with.managed_pr_context");
});

test("managed PR context documentation is generated from action.yml", async () => {
  const action = Bun.YAML.parse(
    await readFile(join(repositoryRoot, "action.yml"), "utf8"),
  ) as {
    inputs?: Record<string, { description?: string; default?: unknown }>;
  };
  const input = action.inputs?.managed_pr_context;
  expect(input?.default).toBe("diff");

  const mapping = await renderManagedPrContextActionMapping(repositoryRoot);
  expect(mapping).toContain("`diff`, `repository`");
  expect(mapping).toContain("`diff`");
  expect(mapping).toContain("Managed PR `mention` and `review` only");
  expect(mapping).toContain(input?.description ?? "");

  const page = await readFile(
    join(repositoryRoot, "docs/actions/root-action.md"),
    "utf8",
  );
  expect(page).toContain("BEGIN GENERATED: managed-pr-context-action-mapping");
  expect(page).toContain("## Managed PR modes");
  expect(page).toContain("`AGENT_PR_REVIEW_CONTEXT`");
});

async function variablesIn(file: string) {
  return collectWorkflowVariables(
    await readFile(join(repositoryRoot, file), "utf8"),
  );
}

test("workflow variable references identify model role values", async () => {
  const issue = await variablesIn(".github/workflows/claude.yml");
  expect(issue).toContainEqual({
    variable: "CODEX_MAIN_MODEL",
    destination: "claude / codex · with.codex_main_model",
    use: "Value",
  });
  expect(issue).toContainEqual({
    variable: "CODEX_SUBAGENT_MODEL",
    destination: "claude / codex · with.codex_subagent_model",
    use: "Value",
  });
  expect(issue).toContainEqual({
    variable: "CLAUDE_MAIN_MODEL",
    destination: "claude / claude · with.claude_main_model",
    use: "Value",
  });
  expect(issue).toContainEqual({
    variable: "CLAUDE_SUBAGENT_MODEL",
    destination: "claude / claude · with.claude_subagent_model",
    use: "Value",
  });
  for (const removed of [
    "CODEX_MODEL",
    "CLAUDE_MODEL",
    "CODEX_GATEWAY_ENABLED",
    "CLAUDE_GATEWAY_ENABLED",
    "CLAUDE_GATEWAY_MAIN_MODEL",
  ]) {
    expect(issue.some(({ variable }) => variable === removed)).toBe(false);
  }

  const review = await variablesIn(".github/workflows/claude-review.yml");
  expect(review.some(({ variable }) => variable.startsWith("ANTHROPIC_"))).toBe(
    false,
  );
  expect(review).toContainEqual({
    variable: "CODEX_MAIN_MODEL",
    destination: "review / codex · with.codex_main_model",
    use: "Value",
  });

  expect(await variablesIn(".github/workflows/agent-run.yml")).toContainEqual({
    variable: "AGENT_BACKEND",
    destination: "agent-run / select · env.REPOSITORY_DEFAULT_BACKEND",
    use: "Value",
  });
});

test("the pinned caller maps main and subagent model roles", async () => {
  const caller = await variablesIn("examples/agent-run.yml");
  for (const [variable, field] of [
    ["CODEX_MAIN_MODEL", "codex_main_model"],
    ["CODEX_SUBAGENT_MODEL", "codex_subagent_model"],
    ["CLAUDE_MAIN_MODEL", "claude_main_model"],
    ["CLAUDE_SUBAGENT_MODEL", "claude_subagent_model"],
    ["CODEBUDDY_MODEL", "codebuddy_model"],
  ] as const) {
    expect(caller).toContainEqual({
      variable,
      destination: `agent · with.${field}`,
      use: "Value",
    });
  }
  for (const removed of [
    "CODEX_MODEL",
    "CLAUDE_MODEL",
    "CODEX_GATEWAY_ENABLED",
    "CLAUDE_GATEWAY_ENABLED",
    "CLAUDE_GATEWAY_MAIN_MODEL",
  ]) {
    expect(caller.some(({ variable }) => variable === removed)).toBe(false);
  }
});

test("variable extraction reads job and step env/with expressions only", () => {
  const yaml = `
env:
  GLOBAL: \${{ vars.WORKFLOW_ENV }}
jobs:
  job:
    env:
      JOB_ENV: "prefix-\${{ format('vars.QUOTED }}', vars.ACTUAL) }}-\${{ vars.ACTUAL }}"
      LITERAL: "vars.PLAIN_TEXT"
    steps:
      - id: step
        if: \${{ vars.CONDITION }}
        run: echo \${{ vars.SHELL }}
        env:
          STEP_ENV: \${{ vars.STEP_ENV || 'fallback' }}
`;
  expect(collectWorkflowVariables(yaml)).toEqual([
    { variable: "ACTUAL", destination: "job · env.JOB_ENV", use: "Value" },
    {
      variable: "STEP_ENV",
      destination: "job / step · env.STEP_ENV",
      use: "Value",
    },
  ]);
});

const pages: GeneratedPage[] = [
  {
    path: "first.md",
    blocks: { first: () => "| A | B |\n|---|---|\n|alpha|beta|" },
  },
  { path: "second.md", blocks: { second: () => "New output." } },
];

const begin = (name: string) => `<!-- BEGIN GENERATED: ${name} -->`;
const end = (name: string) => `<!-- END GENERATED: ${name} -->`;
const oldFirst = [
  "Intro with intentional trailing spaces.  ",
  "",
  begin("first"),
  "old output",
  end("first"),
  "",
  "Closing prose without a final newline.",
];

test.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"],
])(
  "check detects stale %s blocks and only generation rewrites them",
  async (_label, eol) => {
    const root = await mkdtemp(join(tmpdir(), "generated-docs-"));
    try {
      const page = join(root, "first.md");
      const old = oldFirst.join(eol);
      await writeFile(page, old);
      await writeFile(
        join(root, "second.md"),
        [begin("second"), "", "New output.", "", end("second")].join(eol),
      );

      expect(await syncGeneratedDocs(root, "check", pages)).toEqual([
        "first.md",
      ]);
      expect(await readFile(page, "utf8")).toBe(old);
      expect(await syncGeneratedDocs(root, "write", pages)).toEqual([
        "first.md",
      ]);
      const updated = [
        ...oldFirst.slice(0, 3),
        "",
        "| A     | B    |",
        "| ----- | ---- |",
        "| alpha | beta |",
        "",
        ...oldFirst.slice(4),
      ].join(eol);
      expect(await readFile(page, "utf8")).toBe(updated);
      expect(await syncGeneratedDocs(root, "check", pages)).toEqual([]);
      expect(await syncGeneratedDocs(root, "write", pages)).toEqual([]);
      expect(await readFile(page, "utf8")).toBe(updated);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each([
  [begin("second"), "missing END GENERATED"],
  [end("second"), "unmatched END GENERATED"],
  [
    [begin("second"), end("second"), begin("second")].join("\n"),
    "invalid BEGIN GENERATED",
  ],
  [[begin("second"), end("wrong")].join("\n"), "unexpected generated marker"],
  ["<!-- BEGIN GENERATED second -->", "unexpected generated marker"],
  ["No markers.", "missing BEGIN GENERATED"],
])(
  "invalid markers in the second page prevent writes (%s)",
  async (contents, error) => {
    const root = await mkdtemp(join(tmpdir(), "generated-docs-"));
    try {
      const page = join(root, "first.md");
      const old = oldFirst.join("\n");
      await writeFile(page, old);
      await writeFile(join(root, "second.md"), contents + "\n");

      await expect(syncGeneratedDocs(root, "write", pages)).rejects.toThrow(
        `second.md: ${error}`,
      );
      expect(await readFile(page, "utf8")).toBe(old);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
