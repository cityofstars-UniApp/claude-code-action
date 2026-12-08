import { expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

const repositoryRoot = resolve(import.meta.dir, "..");

async function read(relativePath: string): Promise<string> {
  return readFile(join(repositoryRoot, relativePath), "utf8");
}

async function markdownFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name === "history") continue;
      files.push(...(await markdownFiles(join(directory, entry.name))));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

test("current Issue and PR review flows retain their declared read-only scopes", async () => {
  const comment = Bun.YAML.parse(
    await read("config/flows/comment.yml"),
  ) as Record<string, unknown>;
  const review = Bun.YAML.parse(
    await read("config/flows/pr-review.yml"),
  ) as Record<string, unknown>;

  expect(comment.scope).toEqual(["head"]);
  expect(comment.output).toBe("comment-reply@1");
  expect(comment.publish).toBe("github-reply");
  expect(review.scope).toEqual(["head", "diff"]);
  expect(review.output).toBe("pr-review-report@1");
  expect(review.publish).toBe("github-pr-review");

  const issueWorkflow = await read("docs/workflows/claude.md");
  expect(issueWorkflow).toContain(
    "It does not create, commit, or push a task branch.",
  );

  const reviewWorkflow = await read("docs/workflows/claude-review.md");
  expect(reviewWorkflow).toContain("exact head and diff scopes");
  expect(reviewWorkflow).toContain("result MCP");
  expect(reviewWorkflow).toContain("COMMENT review");

  const faq = await read("docs/faq.md");
  expect(faq).toContain("### What can the current `pr-review` flow read?");
  expect(faq).toContain(
    "### What can the legacy repository-context mode read?",
  );
});

test("backend documentation matches current MCP and session boundaries", async () => {
  const codex = await read("docs/base-action/backend/codex.md");
  expect(codex).toContain(
    "Current read-only Codex flows add required `workspace` and `result` MCP servers",
  );
  expect(codex).toContain("mcp_servers.workspace.required=true");
  expect(codex).toContain("mcp_servers.result.required=true");
  expect(codex).toContain("--sandbox read-only");

  const claude = await read("docs/base-action/backend/claude.md");
  expect(claude).toContain(
    "Current declarative flows use native Claude `Read`, `Glob`, and `Grep`",
  );
  expect(claude).toContain("do not configure the workspace MCP server");
  expect(claude).toContain("Declarative flows retain a verified session");
  expect(claude).toContain(
    "Legacy non-flow managed runs use `--permission-mode auto` and `--no-session-persistence`",
  );
  expect(claude).toContain("`mcp__result__submit_result`");

  const codebuddy = await read("docs/base-action/backend/codebuddy.md");
  expect(codebuddy).toContain(
    "Current declarative flows use native `Glob`, `Read`, and `Grep`",
  );
  expect(codebuddy).toContain("do not configure the workspace MCP");
  expect(codebuddy).toContain(
    "Current flows retain a verified session for at most one Result MCP resume turn",
  );
  expect(codebuddy).toContain("Non-flow runs use `--no-session-persistence`");

  const backendIndex = await read("docs/base-action/backend/README.md");
  expect(backendIndex).toContain(
    "Native `Glob`, `Read`, and `Grep`; no workspace MCP in current flows",
  );
  const sharedRunner = await read("docs/base-action/README.md");
  expect(sharedRunner).toContain(
    "Claude and CodeBuddy use their native `Glob`, `Read`, and `Grep` tools",
  );
  const security = await read("docs/security.md");
  expect(security).toContain(
    "current Claude and CodeBuddy flows use native `Glob`/`Read`/`Grep` plus the required Result MCP",
  );
});

test("retired and legacy context selectors remain explicitly separated", async () => {
  for (const path of [
    "docs/guides/configuration.md",
    "docs/setup.md",
    "docs/faq.md",
  ]) {
    const page = await read(path);
    expect(page).toContain("`AGENT_PR_REVIEW_CONTEXT`");
    expect(page).toMatch(/AGENT_PR_REVIEW_CONTEXT[^.]*obsolete/i);
    expect(page).toMatch(/`managed_pr_context`[^.]*legacy/i);
    expect(page).toMatch(/must not be set (?:when using|with) `flow_id`/i);
  }
});

test("active documentation confines obsolete behavior to explicit legacy context", async () => {
  const docs = await markdownFiles(join(repositoryRoot, "docs"));
  const files = [
    ...docs,
    join(repositoryRoot, "README.md"),
    join(repositoryRoot, "AGENTS.md"),
  ];
  const issues: string[] = [];

  for (const file of files) {
    const relativePath = relative(repositoryRoot, file).split(sep).join("/");
    const lines = (await readFile(file, "utf8")).split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const location = `${relativePath}:${index + 1}`;
      if (
        line.includes("AGENT_PR_REVIEW_CONTEXT") &&
        !/obsolete|not read by active workflows/i.test(line)
      ) {
        issues.push(
          `${location}: AGENT_PR_REVIEW_CONTEXT lacks obsolete marker`,
        );
      }
      if (line.includes("managed_pr_context") && !/legacy/i.test(line)) {
        issues.push(`${location}: managed_pr_context lacks legacy marker`);
      }
      if (
        /task branch|task-branch/i.test(line) &&
        !/not create|do not create|legacy|writable|requires a separately|publication is not/i.test(
          line,
        )
      ) {
        issues.push(`${location}: task branch lacks current/legacy qualifier`);
      }
      if (
        /diff-mode|repository-context.*(?:passed|verified|acceptance)|repository context.*(?:passed|verified|acceptance)/i.test(
          line,
        ) &&
        !/not current-flow|component evidence|legacy/i.test(line)
      ) {
        issues.push(
          `${location}: context acceptance lacks legacy/component qualifier`,
        );
      }
    }
  }

  expect(issues).toEqual([]);
});
