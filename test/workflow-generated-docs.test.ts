import { expect, test } from "bun:test";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRoot } from "../scripts/generate-docs";
import {
  renderWorkflowCallContract,
  renderWorkflowIndex,
  renderWorkflowJobs,
  renderWorkflowTriggers,
  workflowDocSlugs,
  workflowDocsPages,
} from "../scripts/workflow-docs";

test("every workflow YAML has exactly one registered documentation page", async () => {
  const workflowSlugs = (
    await readdir(join(repositoryRoot, ".github/workflows"))
  )
    .filter((file) => /\.ya?ml$/i.test(file))
    .map((file) => file.replace(/\.ya?ml$/i, ""))
    .sort();
  const pageSlugs = workflowDocsPages
    .map(({ path }) => path.match(/^docs\/workflows\/([^/]+)\.md$/)?.[1])
    .filter((slug): slug is string => Boolean(slug) && slug !== "README")
    .sort();

  expect(pageSlugs).toEqual(workflowSlugs);
  expect(new Set(workflowDocSlugs).size).toBe(workflowDocSlugs.length);
});

test("generated trigger tables preserve event activity types and filters", async () => {
  const legacy = await renderWorkflowTriggers(repositoryRoot, "claude-review");
  expect(legacy).toContain("| `workflow_dispatch` | — | Manual dispatch |");

  const review = await renderWorkflowTriggers(
    repositoryRoot,
    "pr-review-multi",
  );
  expect(review).toContain(
    "| `workflow_run` | `completed` | `workflows`: `CI All` |",
  );
  expect(review).toContain(
    "| `issue_comment` | `created` | All/default activity |",
  );

  const aggregate = await renderWorkflowTriggers(repositoryRoot, "ci-all");
  expect(aggregate).toContain("| `push` | — | `branches`: `main` |");
  expect(aggregate).toContain("| `pull_request` | — | All/default activity |");
  expect(aggregate).toContain("| `workflow_dispatch` | — | Manual dispatch |");
});

test("generated job and Action tables preserve runners, permissions, and pins", async () => {
  const aggregate = await renderWorkflowJobs(repositoryRoot, "ci-all");
  expect(aggregate).toMatch(/`mark-pr-opened`[^\n]*None \(explicit\)/);

  const review = await renderWorkflowJobs(repositoryRoot, "claude-review");
  expect(review).toContain("**Workflow-level permissions:** Not declared");
  expect(review).toContain(
    "| `review` | `ubuntu-24.04-firewall` | — | `contents`: `read`<br>`pull-requests`: `write` |",
  );
  expect(review).toContain("if: `false`");
  for (const backend of ["Claude", "Codex", "CodeBuddy"]) {
    expect(review).toContain(`Run ${backend}`);
  }

  const reusable = await renderWorkflowJobs(repositoryRoot, "agent-run");
  const source = await readFile(
    join(repositoryRoot, ".github/workflows/agent-run.yml"),
    "utf8",
  );
  const pins = [
    ...source.matchAll(
      /cityofstars-UniApp\/claude-code-action@([0-9a-f]{40})/g,
    ),
  ].map((match) => match[1]);
  expect(pins).toHaveLength(3);
  expect(new Set(pins).size).toBe(1);
  const pin = pins[0]!;
  expect(reusable.match(new RegExp(pin, "g"))).toHaveLength(3);
  expect(reusable).toContain(
    "`actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`",
  );
  expect(reusable).toContain("`ubuntu-24.04-firewall`");
});

test("the generated reusable contract covers every workflow_call port", async () => {
  const yaml = Bun.YAML.parse(
    await readFile(
      join(repositoryRoot, ".github/workflows/agent-run.yml"),
      "utf8",
    ),
  ) as {
    on: {
      workflow_call: {
        inputs: Record<string, unknown>;
        secrets: Record<string, unknown>;
        outputs: Record<string, unknown>;
      };
    };
  };
  const contract = await renderWorkflowCallContract(
    repositoryRoot,
    "agent-run",
  );
  for (const section of ["inputs", "secrets", "outputs"] as const) {
    for (const name of Object.keys(yaml.on.workflow_call[section])) {
      expect(contract).toContain(`| \`${name}\` |`);
    }
  }
  expect(contract).toContain(
    "Legacy root Action compatibility output; read-only reusable tasks leave it empty.",
  );
});

test("the generated workflow index links every registered page", async () => {
  const index = await renderWorkflowIndex(repositoryRoot);
  expect(index).toContain("## Agent entry points");
  expect(index).toContain("## CI and validation");
  for (const slug of workflowDocSlugs) {
    expect(index).toContain(`](${slug}.md)`);
  }
});

test("workflow coverage fails when a YAML file has no registered page", async () => {
  const root = await mkdtemp(join(tmpdir(), "workflow-docs-coverage-"));
  const source = join(repositoryRoot, ".github/workflows");
  const target = join(root, ".github/workflows");
  try {
    await mkdir(target, { recursive: true });
    for (const file of await readdir(source)) {
      await cp(join(source, file), join(target, file));
    }
    await writeFile(
      join(target, "unregistered.yml"),
      "name: Unregistered\non: push\njobs: {}\n",
    );
    await expect(renderWorkflowIndex(root)).rejects.toThrow(
      "workflow YAML without a page registration: unregistered",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
