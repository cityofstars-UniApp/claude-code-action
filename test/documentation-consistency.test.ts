import { expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import { RESULT_SOCKET_TARGET } from "../base-action/src/runtime/result-ipc-contract";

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
  expect(
    (comment.nodes as Array<Record<string, any>>)[0]?.meta?.outputs?.reply,
  ).toMatchObject({ contract: "comment-reply@1", canonical: true });
  expect(
    (comment.nodes as Array<Record<string, any>>).at(-1)?.publish?.handler,
  ).toBe("github-reply");
  expect(review.scope).toEqual(["head", "diff"]);
  expect(
    (review.nodes as Array<Record<string, any>>).at(-1)?.meta?.outputs
      ?.publication,
  ).toMatchObject({ contract: "publication-result@1", canonical: true });
  expect(
    (review.nodes as Array<Record<string, any>>).at(-1)?.publish?.handler,
  ).toBe("github-pr-review");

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

test("top-level tool summaries distinguish backend access modes", async () => {
  const rootAction = await read("docs/actions/root-action.md");
  expect(rootAction).toContain(
    "Codex uses the host-owned workspace MCP for `Glob`, `Read`, and `Grep`",
  );
  expect(rootAction).toContain(
    "Claude and CodeBuddy use their native `Glob`, `Read`, and `Grep` tools",
  );
  expect(rootAction).toContain("through the result MCP");

  const capabilities = await read(
    "docs/guides/capabilities-and-limitations.md",
  );
  expect(capabilities).toContain("Codex uses workspace MCP");
  expect(capabilities).toContain("Claude/CodeBuddy use native tools");
  expect(capabilities).toContain("result MCP");
});

test("diagnostic layout docs match the current Result MCP, Context, and upload paths", async () => {
  const architecture = await read("docs/architecture.md");
  const diagnostics = await read("docs/base-action/diagnostics.md");
  const workflow = await read("docs/workflows/pr-review-multi.md");
  const prReviewFlow = await read("docs/design/flows/pr-review.md");
  const diagnosticsDesign = await read("docs/design/workflow/diagnostics.md");
  const nodeState = await read("docs/design/workflow/node-state.md");
  const resultMcp = await read("docs/design/workflow/result-mcp.md");
  const workflowRuntime = await read("src/flows/workflow-runtime.ts");
  const productionRuntime = await read(
    "src/flows/workflow-production-runtime.ts",
  );

  expect(prReviewFlow).toContain("Host-owned");
  expect(prReviewFlow).toContain("/agent/context/nodes/<nodeId>/<output>.json");
  expect(workflow).toContain(RESULT_SOCKET_TARGET);
  expect(workflow).toContain("nodes/<nodeId>");
  expect(workflow).toContain("<runRoot>/context");
  expect(workflow).toContain("manifest.json");
  expect(prReviewFlow).toContain("review-judge-report@1");
  for (const document of [
    architecture,
    diagnostics,
    workflow,
    diagnosticsDesign,
  ]) {
    expect(document).toContain("stages.json");
  }
  expect(diagnosticsDesign).toContain("agent-workflow-diagnostics/");
  expect(diagnosticsDesign).toContain("nodes/<nodeId>/");
  expect(diagnosticsDesign).toContain("7 天");
  expect(nodeState).toContain("state/nodes/<nodeId>/");
  expect(nodeState).toContain("meta.json");
  expect(resultMcp).toContain("submit_result");
  expect(resultMcp).toContain("update_result");
  expect(resultMcp).toContain("不开放 finalize/read/validate_result");
  expect(diagnostics).toContain("<runRoot>/context");
  expect(diagnostics).toContain("manifest.json");
  expect(diagnostics).toContain("review-judge-report@1");
  expect(diagnostics).toContain("${{ runner.temp }}/agent-diagnostics");
  expect(workflowRuntime).toContain('"stages",');
  expect(productionRuntime).toContain("writeWorkflowDiagnosticsBestEffort");
  expect(productionRuntime).toContain("NodeResultStore");
});

function markdownAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^(?:#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    anchors.add(
      heading[1]!
        .toLowerCase()
        .replaceAll(/[`*_]/g, "")
        .replaceAll(/[^\p{L}\p{N}\s-]/gu, "")
        .trim()
        .replaceAll(/\s+/g, "-"),
    );
  }
  return anchors;
}

test("architecture Markdown anchors resolve to real headings", async () => {
  const architecturePath = join(repositoryRoot, "docs/architecture.md");
  const architecture = await readFile(architecturePath, "utf8");
  const links = [...architecture.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
    .map((match) => match[1]!)
    .filter((target) => target.includes("#") && target.endsWith(".md"));
  const failures: string[] = [];
  for (const target of links) {
    const [relativeTarget, anchor] = target.split("#", 2);
    if (!relativeTarget || !anchor) continue;
    const resolvedTarget = resolve(dirname(architecturePath), relativeTarget);
    const markdown = await readFile(resolvedTarget, "utf8");
    if (!markdownAnchors(markdown).has(anchor)) {
      failures.push(`${target}: missing #${anchor}`);
    }
  }
  expect(failures).toEqual([]);
});

test("retired context selectors are documented as removed or obsolete", async () => {
  for (const path of [
    "docs/guides/configuration.md",
    "docs/setup.md",
    "docs/faq.md",
  ]) {
    const page = await read(path);
    expect(page).toContain("`AGENT_PR_REVIEW_CONTEXT`");
    expect(page).toMatch(/AGENT_PR_REVIEW_CONTEXT[^.]*obsolete/i);
    expect(page).toMatch(/`managed_pr`[^.]*removed/i);
    expect(page).toMatch(/`managed_pr_context`[^.]*removed/i);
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
      if (
        line.includes("managed_pr_context") &&
        !/removed|移除|legacy|historical|not current|not exposed/i.test(line)
      ) {
        issues.push(`${location}: managed_pr_context lacks removal marker`);
      }
      if (
        /task branch|task-branch/i.test(line) &&
        !/not create|do not create|legacy|writable|requires a separately|publication is not|issue implementation|@agent implement/i.test(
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
      if (/Run an Issue fix/i.test(line)) {
        issues.push(`${location}: writable Issue-fix wording remains active`);
      }
    }
  }

  expect(issues).toEqual([]);
});
