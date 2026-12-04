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

  const gateway = rows.find(
    ([, variable]) => variable === "CODEX_GATEWAY_ENABLED",
  )?.[0];
  expect(gateway).toContain("1, 4, 7: Value");
  expect(gateway).toContain("2, 3, 5, 6, 8, 9: Credential gate");
});

async function variablesIn(file: string) {
  return collectWorkflowVariables(
    await readFile(join(repositoryRoot, file), "utf8"),
  );
}

test("workflow variable references identify Action values and credential gates", async () => {
  const issue = await variablesIn(".github/workflows/claude.yml");
  expect(issue).toContainEqual({
    variable: "CODEX_MODEL",
    destination: "claude / codex · with.model",
    use: "Value",
  });
  expect(
    issue.filter(
      ({ variable, destination }) =>
        variable === "CODEX_GATEWAY_ENABLED" &&
        destination.startsWith("claude / "),
    ),
  ).toEqual([
    {
      variable: "CODEX_GATEWAY_ENABLED",
      destination: "claude / codex · with.codex_gateway_enabled",
      use: "Value",
    },
    {
      variable: "CODEX_GATEWAY_ENABLED",
      destination: "claude / codex · with.codex_main_api_key",
      use: "Credential gate",
    },
    {
      variable: "CODEX_GATEWAY_ENABLED",
      destination: "claude / codex · with.codex_subagent_api_key",
      use: "Credential gate",
    },
  ]);

  const review = await variablesIn(".github/workflows/claude-review.yml");
  expect(review.some(({ variable }) => variable.startsWith("ANTHROPIC_"))).toBe(
    false,
  );
  for (const [references, job, claude] of [
    [issue, "claude", "claude-managed"],
    [issue, "pr-mention", "claude"],
    [review, "review", "claude"],
  ] as const) {
    expect(references).toContainEqual({
      variable: "AGENT_BACKEND",
      destination: `${job} / select · env.AGENT_BACKEND`,
      use: "Value",
    });
    expect(references).toContainEqual({
      variable: "CLAUDE_GATEWAY_MAIN_MODEL",
      destination: `${job} / ${claude} · with.claude_gateway_main_model`,
      use: "Value",
    });
    for (const role of ["main", "subagent"]) {
      expect(references).toContainEqual({
        variable: "CLAUDE_GATEWAY_ENABLED",
        destination: `${job} / ${claude} · with.claude_${role}_api_key`,
        use: "Credential gate",
      });
    }
  }

  expect(await variablesIn(".github/workflows/agent-run.yml")).toContainEqual({
    variable: "AGENT_BACKEND",
    destination: "agent-run / select · env.REPOSITORY_DEFAULT_BACKEND",
    use: "Value",
  });
});

test("the pinned caller maps the Claude gateway and standard Codex model", async () => {
  const caller = await variablesIn("examples/agent-run.yml");
  expect(caller).toContainEqual({
    variable: "CODEX_MODEL",
    destination: "agent · with.codex_model",
    use: "Value",
  });
  expect(caller).toContainEqual({
    variable: "CLAUDE_GATEWAY_ENABLED",
    destination: "agent · with.claude_gateway_enabled",
    use: "Value",
  });
  expect(caller).toContainEqual({
    variable: "CLAUDE_GATEWAY_MAIN_MODEL",
    destination: "agent · with.claude_gateway_main_model",
    use: "Value",
  });
  expect(
    caller.some(({ variable }) => variable === "CODEX_GATEWAY_ENABLED"),
  ).toBe(false);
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
