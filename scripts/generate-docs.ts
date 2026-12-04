import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { format, resolveConfig } from "prettier";
import { codexDocsBlocks } from "./codex-docs";
import { workflowDocsPages } from "./workflow-docs";

export const repositoryRoot = resolve(import.meta.dir, "..");
export const regenerationCommand = "bun run docs:generate";

export interface GeneratedPage {
  path: string;
  blocks: Record<string, (root: string) => string | Promise<string>>;
}

type Mapping = Record<string, unknown>;

function mapping(value: unknown): Mapping {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Mapping)
    : {};
}

interface VariableReference {
  variable: string;
  destination: string;
  use: "Value" | "Credential gate";
}

function referencesInField(value: string, destination: string) {
  const references = new Map<string, VariableReference>();
  for (const expression of value.matchAll(
    /\$\{\{((?:'(?:''|[^'])*'|[^'}]|\}(?!\}))*?)\}\}/g,
  )) {
    // Keep quoted literals intact so references and operators in them are ignored.
    const tokens: string[] =
      expression[1]?.match(
        /'(?:''|[^'])*'|\b(?:vars|secrets)\.[A-Za-z_]\w*|&&|\|\||\S/gi,
      ) ?? [];
    const and = tokens.lastIndexOf("&&");
    // GitHub Actions uses "condition && secrets.KEY || ''" for optional credentials.
    const credential = tokens[and + 1] ?? "";
    const gatesCredential =
      value.trim() === expression[0] &&
      and > 0 &&
      /^secrets\./i.test(credential) &&
      tokens[and + 2] === "||" &&
      tokens[and + 3] === "''" &&
      and + 4 === tokens.length;
    for (const [index, token] of tokens.entries()) {
      if (!/^vars\./i.test(token)) continue;
      const variable = token.slice("vars.".length).toUpperCase();
      const use = gatesCredential && index < and ? "Credential gate" : "Value";
      references.set(`${variable}:${use}`, { variable, destination, use });
    }
  }
  return references.values();
}

export function collectWorkflowVariables(yaml: string): VariableReference[] {
  const workflow = mapping(Bun.YAML.parse(yaml));
  const references: VariableReference[] = [];

  function collect(scope: Mapping, location: string) {
    for (const section of ["env", "with"]) {
      for (const [field, value] of Object.entries(mapping(scope[section]))) {
        if (typeof value === "string") {
          references.push(
            ...referencesInField(value, `${location} · ${section}.${field}`),
          );
        }
      }
    }
  }

  for (const [jobId, value] of Object.entries(mapping(workflow.jobs))) {
    const job = mapping(value);
    collect(job, jobId);
    if (!Array.isArray(job.steps)) continue;
    for (const [index, value] of job.steps.entries()) {
      const step = mapping(value);
      const label = step.id ?? step.name ?? `step ${index + 1}`;
      collect(step, `${jobId} / ${label}`);
    }
  }
  return references;
}

const workflowPaths = [
  ".github/workflows/claude.yml",
  ".github/workflows/claude-review.yml",
  ".github/workflows/agent-run.yml",
  "examples/agent-run.yml",
];

function numberedGroups(values: string[]): string {
  const groups = new Map<string, number[]>();
  for (const [index, value] of values.entries()) {
    const numbers = groups.get(value) ?? [];
    numbers.push(index + 1);
    groups.set(value, numbers);
  }
  if (groups.size === 1) return values[0] ?? "";
  return [...groups]
    .map(([value, numbers]) => `${numbers.join(", ")}: ${value}`)
    .join("<br>");
}

async function renderWorkflowVariables(root: string): Promise<string> {
  const byWorkflow = await Promise.all(
    workflowPaths.map(async (workflow) => {
      const yaml = await readFile(resolve(root, workflow), "utf8");
      return collectWorkflowVariables(yaml).map((reference) => ({
        workflow,
        ...reference,
      }));
    }),
  );
  const byVariable = Map.groupBy(byWorkflow.flat(), ({ variable }) => variable);
  return [
    "| GitHub variable | Workflow file | Job / step · field | Use |",
    "| --- | --- | --- | --- |",
    ...[...byVariable.keys()].sort().map((variable) => {
      const references = byVariable.get(variable)!;
      const workflows = numberedGroups(
        references.map(
          ({ workflow }) => `[\`${workflow}\`](../../${workflow})`,
        ),
      );
      const destinations = references
        .map(({ destination }, index) => {
          const label = `\`${destination.replaceAll("|", "\\|")}\``;
          return references.length === 1 ? label : `${index + 1}. ${label}`;
        })
        .join("<br>");
      const uses = numberedGroups(references.map(({ use }) => use));
      return `| \`${variable}\` | ${workflows} | ${destinations} | ${uses} |`;
    }),
  ].join("\n");
}

const generatedPages: readonly GeneratedPage[] = [
  {
    path: "docs/guides/configuration.md",
    blocks: { "github-variables": renderWorkflowVariables },
  },
  {
    path: "docs/base-action/backend/codex.md",
    blocks: codexDocsBlocks,
  },
  ...workflowDocsPages,
];

interface BlockRange {
  name: string;
  start: number;
  end: number;
  eol: "\n" | "\r\n";
}

function findBlocks(page: GeneratedPage, contents: string): BlockRange[] {
  const marker = /^<!-- (BEGIN|END) GENERATED: ([a-z0-9-]+) -->$/;
  const blocks: BlockRange[] = [];
  let open: Omit<BlockRange, "end"> | undefined;
  const seen = new Set<string>();
  for (const line of contents.matchAll(/[^\r\n]*(?:\r\n|\n|$)/g)) {
    if (!/<!--\s*(?:BEGIN|END)\s+GENERATED\b/i.test(line[0])) continue;
    const [, kind, name] = marker.exec(line[0].trimEnd()) ?? [];
    const error = (reason: string) => new Error(`${page.path}: ${reason}`);
    if (!kind || !name || !Object.hasOwn(page.blocks, name)) {
      throw error(`unexpected generated marker ${line[0].trim()}`);
    }

    if (kind === "BEGIN") {
      if (open || seen.has(name) || !line[0].endsWith("\n")) {
        throw error(`invalid BEGIN GENERATED marker for ${name}`);
      }
      seen.add(name);
      open = {
        name,
        start: line.index + line[0].length,
        eol: line[0].endsWith("\r\n") ? "\r\n" : "\n",
      };
    } else {
      if (open?.name !== name) {
        throw error(`unmatched END GENERATED marker for ${name}`);
      }
      blocks.push({ ...open, end: line.index });
      open = undefined;
    }
  }
  if (open) {
    throw new Error(
      `${page.path}: missing END GENERATED marker for ${open.name}`,
    );
  }
  for (const name of Object.keys(page.blocks)) {
    if (!seen.has(name)) {
      throw new Error(
        `${page.path}: missing BEGIN GENERATED marker for ${name}`,
      );
    }
  }
  return blocks;
}

export async function syncGeneratedDocs(
  root: string,
  mode: "check" | "write",
  pages = generatedPages,
): Promise<string[]> {
  // Validate markers across all pages before rendering or writing any changes.
  const sources = await Promise.all(
    pages.map(async (page) => {
      const path = resolve(root, page.path);
      const contents = await readFile(path, "utf8");
      return { page, path, contents, blocks: findBlocks(page, contents) };
    }),
  );
  const updates = await Promise.all(
    sources.map(async ({ page, path, contents, blocks }) => {
      const options = await resolveConfig(path);
      let rendered = contents;
      for (const { name, start, end, eol } of blocks.toReversed()) {
        const body = await format(await page.blocks[name]!(root), {
          ...options,
          filepath: path,
          endOfLine: "lf",
        });
        rendered =
          rendered.slice(0, start) +
          eol +
          body.trimEnd().replaceAll("\n", eol) +
          eol.repeat(2) +
          rendered.slice(end);
      }
      return { path, relativePath: page.path, contents, rendered };
    }),
  );
  const stale = updates.filter(
    ({ contents, rendered }) => contents !== rendered,
  );
  if (mode === "write") {
    for (const { path, rendered } of stale) {
      await writeFile(path, rendered, "utf8");
    }
  }
  return stale.map(({ relativePath }) => relativePath);
}

if (import.meta.main) {
  try {
    const mode = process.argv[2] ?? "write";
    if (mode !== "check" && mode !== "write") {
      throw new Error("Usage: bun scripts/generate-docs.ts [write|check]");
    }
    const stale = await syncGeneratedDocs(repositoryRoot, mode);
    if (mode === "check" && stale.length > 0) {
      console.error(
        `Stale generated documentation:\n${stale.join("\n")}\nRun ${regenerationCommand}`,
      );
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
