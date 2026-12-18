import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

test("root README links final hosted acceptance without a deferred claim", async () => {
  const readme = await readFile(join(repositoryRoot, "README.md"), "utf8");
  expect(readme).toContain(
    "[Hosted acceptance: Issue #101 declarative workflows](docs/guides/hosted-acceptance-issue-101.md)",
  );
  expect(readme).not.toContain("new hosted acceptance is deferred");
});

test("flow documentation preserves complete flow IDs and repaired structure", async () => {
  const targetFiles = [
    "docs/architecture.md",
    "docs/guides/usage.md",
    "docs/setup.md",
    "docs/workflows/claude.md",
    "docs/workflows/claude-review.md",
    "docs/workflows/pr-review-multi.md",
    "docs/actions/root-action.md",
  ];
  const pages = new Map(
    await Promise.all(
      targetFiles.map(
        async (file) =>
          [file, await readFile(join(repositoryRoot, file), "utf8")] as const,
      ),
    ),
  );

  for (const page of pages.values()) {
    expect(page).not.toMatch(/\blow_id\b/);
    expect(page).not.toMatch(
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f]/,
    );
  }

  for (const [file, values] of [
    ["docs/architecture.md", ["comment", "pr-review"]],
    ["docs/guides/usage.md", ["comment", "pr-review"]],
    ["docs/setup.md", ["comment", "pr-review"]],
    ["docs/workflows/claude.md", ["comment", "pr-review"]],
    ["docs/workflows/claude-review.md", ["pr-review"]],
    ["docs/workflows/pr-review-multi.md", ["pr-review"]],
  ] as const) {
    for (const value of values) {
      expect(pages.get(file)).toContain(`flow_id: ${value}`);
    }
  }

  expect(pages.get("docs/architecture.md")).toContain(
    "Hosted acceptance: Issue #101",
  );
  expect(pages.get("docs/guides/usage.md")).toContain(
    "`@agent implement plan=<comment_id> [<request>]`",
  );
  expect(pages.get("docs/guides/usage.md")).toContain(
    "Ordinary PR comments use `flow_id: comment`. Automatic review runs once when `CI All` succeeds for the PR's opening head. An explicit `@agent review-pr` command reviews the current head immediately. Both use `flow_id: pr-review`",
  );
  expect(pages.get("docs/setup.md")).toContain(
    "## Declarative flows\n\nThe repository workflows select `flow_id: comment`",
  );
  expect(pages.get("docs/setup.md")).toContain(
    "Flow scope comes only from `config/flows/*.yml`. `AGENT_PR_REVIEW_CONTEXT` is obsolete and is not read by active workflows. `managed_pr` and `managed_pr_context` have been removed and now fail explicitly.\n\n## Security\n\nNever commit provider keys.",
  );
  expect(pages.get("docs/workflows/claude-review.md")).toContain(
    "Legacy manual execution is disabled. Active review execution calls accepted runtime root Action `1825af7fc22d099aed875ce4c423eedd80b24762` with `flow_id: pr-review`",
  );
  expect(pages.get("docs/actions/root-action.md")).toContain(
    "## Rollout\n\nDeterministic local and Linux checks cover the v2 declarative graphs",
  );
  expect(pages.get("docs/actions/root-action.md")).toContain(
    "Hosted acceptance: Issue #101",
  );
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
  expect(backend).toContain("3, 4: [`.github/workflows/pr-review-multi.yml`]");
  expect(backend).toContain(
    "1. `claude / select · env.AGENT_BACKEND`<br>2. `pr-mention / select · env.AGENT_BACKEND`<br>3. `review-ci-success / select · env.AGENT_BACKEND`<br>4. `review-command / select · env.AGENT_BACKEND`",
  );

  const codexModel = rows.find(
    ([, variable]) => variable === "CODEX_MAIN_MODEL",
  )?.[0];
  expect(codexModel).toContain("1, 2: [`.github/workflows/claude.yml`]");
  expect(codexModel).toContain(
    "3, 4: [`.github/workflows/pr-review-multi.yml`]",
  );
  expect(codexModel).toContain("5: [`examples/agent-run.yml`]");
});

test("flow documentation matches the current Action routing surface", async () => {
  const action = Bun.YAML.parse(
    await readFile(join(repositoryRoot, "action.yml"), "utf8"),
  ) as {
    inputs?: Record<string, { description?: string; default?: unknown }>;
  };
  expect(action.inputs?.publication_concurrency_key?.default).toBe("");
  expect(action.inputs?.managed_pr).toBeUndefined();
  expect(action.inputs?.managed_pr_context).toBeUndefined();

  const page = await readFile(
    join(repositoryRoot, "docs/actions/root-action.md"),
    "utf8",
  );
  expect(page).not.toContain("managed-pr-context-action-mapping");
  expect(page).toContain("managed_pr");
  expect(page).toContain("publication_concurrency_key");
  expect(page).toContain("## Declarative flows");
  expect(page).toContain("`flow_id`");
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

  const review = await variablesIn(".github/workflows/pr-review-multi.yml");
  expect(review.some(({ variable }) => variable.startsWith("ANTHROPIC_"))).toBe(
    false,
  );
  expect(review).toContainEqual({
    variable: "CODEX_MAIN_MODEL",
    destination: "review-ci-success / codex · with.codex_main_model",
    use: "Value",
  });
  expect(review).toContainEqual({
    variable: "CODEX_MAIN_MODEL",
    destination: "review-command / codex · with.codex_main_model",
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

test("integrity failures prevent every generated-doc write", async () => {
  const root = await mkdtemp(join(tmpdir(), "generated-docs-"));
  try {
    const firstPage = join(root, "first.md");
    const secondPage = join(root, "second.md");
    const originalFirst = oldFirst.join("\n");
    const originalSecond = [
      begin("second"),
      "",
      "Old output.",
      "",
      end("second"),
    ].join("\n");
    await writeFile(firstPage, originalFirst);
    await writeFile(secondPage, originalSecond);

    const unsafePages: GeneratedPage[] = [
      {
        path: "first.md",
        blocks: { first: () => "| A | B |\n|---|---|\n|changed|value|" },
      },
      {
        path: "second.md",
        blocks: {
          second: () => `New ${String.fromCharCode(0x0c)} output.`,
        },
      },
    ];
    await expect(syncGeneratedDocs(root, "write", unsafePages)).rejects.toThrow(
      /second\.md:.*forbidden control character U\+000C/,
    );

    expect(await readFile(firstPage, "utf8")).toBe(originalFirst);
    expect(await readFile(secondPage, "utf8")).toBe(originalSecond);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("injected docs and config failures prevent writes in a temp root", async () => {
  const root = await mkdtemp(join(tmpdir(), "generated-docs-"));
  try {
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "config"), { recursive: true });
    const generated = join(root, "docs/generated.md");
    const flow = join(root, "config/bad.md");
    const originalGenerated = [
      begin("flow-doc"),
      "",
      "Old output.",
      "",
      end("flow-doc"),
    ].join("\n");
    const originalFlow = `Bad ${String.fromCharCode(0x85)} control.`;
    await writeFile(generated, originalGenerated);
    await writeFile(flow, originalFlow);

    const pages: GeneratedPage[] = [
      {
        path: "docs/generated.md",
        blocks: { "flow-doc": () => "New output." },
      },
    ];
    await expect(
      syncGeneratedDocs(root, "write", pages, {
        documentationRoots: ["docs", "config"],
      }),
    ).rejects.toThrow(/config\/bad\.md:.*forbidden control character U\+0085/);

    expect(await readFile(generated, "utf8")).toBe(originalGenerated);
    expect(await readFile(flow, "utf8")).toBe(originalFlow);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
