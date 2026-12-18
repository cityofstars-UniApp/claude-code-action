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

  const reusable = await renderWorkflowJobs(repositoryRoot, "claude");
  expect(reusable).toContain("`$/`");
  expect(reusable).toContain(
    "`actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`",
  );
  expect(reusable).toContain("`ubuntu-24.04-firewall`");
});

test("the generated reusable contract covers every workflow_call port", async () => {
  for (const slug of [
    "claude",
    "pr-review-multi",
    "issue-implement",
    "issue-implement-pr",
  ]) {
    const yaml = Bun.YAML.parse(
      await readFile(
        join(repositoryRoot, `.github/workflows/${slug}.yml`),
        "utf8",
      ),
    ) as {
      on: {
        workflow_call: {
          inputs: Record<string, unknown>;
          secrets: Record<string, unknown>;
          outputs: Record<string, { value: string; description: string }>;
        };
      };
    };
    const contract = await renderWorkflowCallContract(repositoryRoot, slug);
    expect(Object.keys(yaml.on.workflow_call.secrets)).toHaveLength(3);
    for (const name of Object.keys(yaml.on.workflow_call.secrets)) {
      expect(contract).toContain(`| \`${name}\` |`);
    }
    for (const name of Object.keys(yaml.on.workflow_call.inputs)) {
      expect(contract).toContain(`| \`${name}\` |`);
    }
    expect(Object.keys(yaml.on.workflow_call.outputs)).toHaveLength(5);
    for (const [name, output] of Object.entries(
      yaml.on.workflow_call.outputs,
    )) {
      expect(contract).toContain(`| \`${name}\` | ${output.description} |`);
      expect(contract).toContain(output.value.replaceAll("|", "\\|"));
    }
  }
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
