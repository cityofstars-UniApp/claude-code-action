import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { repositoryRoot, syncGeneratedDocs } from "../scripts/generate-docs";
import { promptDocsPages } from "../scripts/prompt-assembly-docs";
import { WORKFLOW_REGISTRY } from "../src/flows/registry";
import { compileWorkflowYaml } from "../src/flows/workflow-compiler";
import { PROMPT_VERSION } from "../src/flows/agent-prompt";

test("prompt pages cover all compiled Agent nodes and separate capabilities from evidence", async () => {
  const dir = join(repositoryRoot, "docs/workflows/prompt-assembly");
  const index = await readFile(join(dir, "README.md"), "utf8");
  expect(promptDocsPages).toHaveLength(WORKFLOW_REGISTRY.workflows.length + 1);
  let count = 0;
  for (const { id, configPath } of WORKFLOW_REGISTRY.workflows) {
    const doc = await readFile(join(dir, id + ".md"), "utf8");
    expect(index).toContain("(" + id + ".md)");
    expect(doc).not.toMatch(
      /example\/repository|Fixes #1|candidate-1|src\/api\.ts|BEGIN_UNTRUSTED|requestId":/,
    );
    expect(doc).toMatch(
      /\*\*initial\*\* .*角色资源.*Host 工具.*ResultContract/,
    );
    expect(doc).toMatch(/\*\*resume\*\* .*修正资源.*草稿进度.*ResultContract/);
    const plan = compileWorkflowYaml(
      await readFile(join(repositoryRoot, configPath), "utf8"),
      { context: { backend: "fake", mainModel: "fake/local" } },
    );
    for (const node of plan.nodes) {
      if (node.type !== "agent") continue;
      count++;
      const section = doc
        .split("### `" + node.id + "`\n")[1]!
        .split("\n##")[0]!;
      const contract = Object.values(node.outputs).find((o) => o.canonical)!;
      for (const expected of [
        node.agent.prompt.path,
        node.agent.modelRole,
        contract.contractId,
        "promptVersion " + PROMPT_VERSION,
        node.agent.sandbox,
        ...node.agent.tools,
      ])
        expect(section).toContain(expected);
      for (const resource of Object.values(node.agent.resume?.prompts ?? {}))
        expect(doc).toContain(resource.path);
      expect(section.includes("pr-description.md")).toBe(id === "implement-pr");
      expect(section.includes("candidates.json")).toBe(node.id === "judge");
      expect(doc.includes("UNCOMMITTED_CHANGES")).toBe(
        node.agent.sandbox === "workspace-write",
      );
      if (node.agent.sandbox === "workspace-write")
        expect(section).toContain("/agent/workspace (rw)");
      else expect(section).toContain("/agent/workspace (ro)");
    }
    if (id === "pr-review") {
      expect(doc).toContain("summary: exactly 1");
      expect(doc).toContain("finding: 0 to 20");
      expect(doc).toContain('kind: "report"');
      expect(doc).toContain("/agent/context/nodes/router/selection.json");
    }
  }
  expect(count).toBe(12);
});

test("docs check flags a stale prompt page and generation restores it", async () => {
  const root = await mkdtemp(join(tmpdir(), "prompt-docs-"));
  try {
    const page = promptDocsPages.find((p) => p.path.endsWith("/comment.md"))!;
    const flow = WORKFLOW_REGISTRY.workflows.find((w) => w.id === "comment")!;
    const path = join(root, page.path);
    const yaml = join(root, flow.configPath);
    await mkdir(dirname(path), { recursive: true });
    await mkdir(dirname(yaml), { recursive: true });
    await writeFile(
      yaml,
      await readFile(join(repositoryRoot, flow.configPath)),
    );
    const expected = await readFile(join(repositoryRoot, page.path), "utf8");
    await writeFile(
      path,
      expected.replace("promptVersion " + PROMPT_VERSION, "stale"),
    );
    expect(await syncGeneratedDocs(root, "check", [page])).toEqual([page.path]);
    expect(await syncGeneratedDocs(root, "write", [page])).toEqual([page.path]);
    expect(await readFile(path, "utf8")).toBe(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
