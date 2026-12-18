import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { flows, templatePath } from "./agent-caller-paths";

export const callerVariablePaths = flows.map(templatePath);

type Mapping = Record<string, unknown>;

export interface VariableReference {
  variable: string;
  destination: string;
  use: "Value" | "Credential gate";
}

function mapping(value: unknown): Mapping {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Mapping)
    : {};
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
  ".github/workflows/comment.yml",
  ".github/workflows/pr-review.yml",
  ".github/workflows/implement.yml",
  ".github/workflows/implement-pr.yml",
  ".github/workflows/agent-reusable-acceptance.yml",
  ...callerVariablePaths,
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

export async function renderWorkflowVariables(root: string): Promise<string> {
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

export const workflowVariablesDocsBlocks = {
  "github-variables": renderWorkflowVariables,
};
