import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

type Mapping = Record<string, unknown>;
type GeneratedBlock = (root: string) => string | Promise<string>;

export interface WorkflowDocsPage {
  path: string;
  blocks: Record<string, GeneratedBlock>;
}

// Workflow pages keep their narrative in Markdown. These blocks generate only
// mechanical facts from the checked-in YAML, so a workflow edit cannot silently
// leave its triggers, jobs, permissions, or Action pins stale.
interface WorkflowGroupEntry {
  slug: string;
  description: string;
}

// This registration is also the coverage contract: a new workflow YAML must be
// added here and given the same-named page before docs:check can pass.
const workflowGroups: readonly {
  title: string;
  workflows: readonly WorkflowGroupEntry[];
}[] = [
  {
    title: "Agent entry points",
    workflows: [
      { slug: "claude", description: "`@agent` on Issues and PRs" },
      {
        slug: "issue-implement",
        description:
          "Owner-authorized Issue implementation and branch publication",
      },
      {
        slug: "issue-implement-pr",
        description:
          "Owner-authorized Issue implementation and draft PR publication",
      },
      {
        slug: "pr-review-multi",
        description:
          "One automatic review on opening plus explicit review commands",
      },
      {
        slug: "agent-run",
        description: "Stable event-routed reusable workflow",
      },
      {
        slug: "agent-smoke-test",
        description: "Manual hosted backend connectivity smoke test",
      },
      {
        slug: "agent-reusable-acceptance",
        description: "Event-routed reusable PR review acceptance",
      },
    ],
  },
  {
    title: "CI and validation",
    workflows: [
      {
        slug: "ci-all",
        description: "Orchestrates the deterministic CI workflows",
      },
      { slug: "ci", description: "Bun tests, formatting, and TypeScript" },
      {
        slug: "non-write-users-check",
        description: "Warns on changes to `allowed_non_write_users`",
      },
      {
        slug: "managed-agent-tests",
        description: "Deterministic managed Agent contracts and gateway tests",
      },
      {
        slug: "workflow-hardening",
        description: "Runner, egress, and Action input checks",
      },
    ],
  },
];

export const workflowDocSlugs = workflowGroups.flatMap(({ workflows }) =>
  workflows.map(({ slug }) => slug),
);

function mapping(value: unknown): Mapping {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Mapping)
    : {};
}

function cell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/g, "<br>");
}

function code(value: string): string {
  return `\`${cell(value).replaceAll("`", "\\`")}\``;
}

function compact(value: string): string {
  return value.trim().replaceAll(/\s+/g, " ");
}

function list(value: unknown): unknown[] {
  if (value === undefined || value === null || value === "") return [];
  return Array.isArray(value) ? value : [value];
}

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value === "" ? '""' : value;
  return String(value);
}

function filterValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length === 0
      ? "—"
      : value.map((entry) => code(scalar(entry))).join(", ");
  }
  if (value && typeof value === "object") {
    return code(JSON.stringify(value));
  }
  return code(scalar(value));
}

interface WorkflowSource {
  slug: string;
  relativePath: string;
  workflow: Mapping;
}

async function workflowFiles(root: string) {
  const directory = resolve(root, ".github/workflows");
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const bySlug = new Map<string, string>();
  for (const file of files) {
    const slug = file.replace(/\.ya?ml$/i, "");
    if (bySlug.has(slug)) {
      throw new Error(
        `multiple workflow YAML files map to docs/workflows/${slug}.md: ${bySlug.get(slug)}, ${file}`,
      );
    }
    bySlug.set(slug, file);
  }
  return { directory, bySlug };
}

async function workflowSource(
  root: string,
  slug: string,
): Promise<WorkflowSource> {
  const { directory, bySlug } = await workflowFiles(root);
  const file = bySlug.get(slug);
  if (!file) {
    throw new Error(`missing workflow YAML for docs/workflows/${slug}.md`);
  }
  const path = resolve(directory, file);
  return {
    slug,
    relativePath: relative(root, path).replaceAll("\\", "/"),
    workflow: mapping(Bun.YAML.parse(await readFile(path, "utf8"))),
  };
}

function events(workflow: Mapping): [string, unknown][] {
  const on = workflow.on;
  if (typeof on === "string") return [[on, null]];
  if (Array.isArray(on)) {
    return on.map((event) => [scalar(event), null]);
  }
  if (on && typeof on === "object") return Object.entries(on);
  throw new Error("workflow does not declare an on: trigger");
}

function activityTypes(config: unknown): string {
  const types = list(mapping(config).types);
  return types.length === 0
    ? "—"
    : types.map((type) => code(scalar(type))).join(", ");
}

function eventFilters(event: string, config: unknown): string {
  if (event === "workflow_call") return "Reusable workflow contract";
  if (event === "workflow_dispatch") return "Manual dispatch";
  if (config === null || config === undefined) {
    return "All/default activity";
  }
  if (Array.isArray(config)) {
    return config.length === 0
      ? "All/default activity"
      : config.map(filterValue).join("<br>");
  }
  const fields = Object.entries(mapping(config)).filter(
    ([name]) =>
      name !== "types" &&
      name !== "inputs" &&
      name !== "secrets" &&
      name !== "outputs",
  );
  if (fields.length === 0) return "All/default activity";
  return fields
    .map(([name, value]) => `${code(name)}: ${filterValue(value)}`)
    .join("<br>");
}

export async function renderWorkflowTriggers(
  root: string,
  slug: string,
): Promise<string> {
  const { workflow } = await workflowSource(root, slug);
  return [
    "| Event | Activity types | Filters |",
    "| --- | --- | --- |",
    ...events(workflow).map(
      ([event, config]) =>
        `| ${code(event)} | ${activityTypes(config)} | ${eventFilters(event, config)} |`,
    ),
  ].join("\n");
}

function declaredPermissions(value: unknown): string {
  if (typeof value === "string") return code(value);
  const entries = Object.entries(mapping(value));
  return entries.length === 0
    ? value != null && typeof value === "object" && !Array.isArray(value)
      ? "None (explicit)"
      : "Not declared"
    : entries
        .map(
          ([name, permission]) => `${code(name)}: ${code(scalar(permission))}`,
        )
        .join("<br>");
}

function jobLabel(jobId: string, job: Mapping): string {
  const name = typeof job.name === "string" ? compact(job.name) : "";
  return name ? `${code(jobId)}<br>${cell(name)}` : code(jobId);
}

function formatNeeds(value: unknown): string {
  const needs = list(value);
  return needs.length === 0
    ? "—"
    : needs.map((entry) => code(scalar(entry))).join(", ");
}

function formatRunner(job: Mapping): string {
  if (typeof job.uses === "string") return "Delegated to called workflow";
  const runners = list(job["runs-on"]);
  return runners.length === 0
    ? "Not declared"
    : runners.map((runner) => code(scalar(runner))).join(", ");
}

function conditionOrCall(job: Mapping): string {
  const details: string[] = [];
  if (typeof job.uses === "string") {
    details.push(`Reusable: ${code(job.uses)}`);
  }
  if (job.if !== undefined && job.if !== null) {
    details.push(`if: ${code(compact(scalar(job.if)))}`);
  }
  return details.length === 0 ? "—" : details.join("<br>");
}

function stepLabel(step: Mapping, index: number): string {
  const id = typeof step.id === "string" ? step.id : "";
  const name = typeof step.name === "string" ? compact(step.name) : "";
  if (id && name) return `${code(id)}<br>${cell(name)}`;
  if (id) return code(id);
  if (name) return cell(name);
  return `Step ${index + 1}`;
}

function actionCalls(workflow: Mapping) {
  const rows: string[] = [];
  for (const [jobId, value] of Object.entries(mapping(workflow.jobs))) {
    const job = mapping(value);
    if (!Array.isArray(job.steps)) continue;
    for (const [index, value] of job.steps.entries()) {
      const step = mapping(value);
      if (typeof step.uses !== "string") continue;
      const condition =
        step.if === undefined || step.if === null
          ? "—"
          : code(compact(scalar(step.if)));
      rows.push(
        `| ${code(jobId)} / ${stepLabel(step, index)} | ${code(step.uses)} | ${condition} |`,
      );
    }
  }
  return rows;
}

export async function renderWorkflowJobs(
  root: string,
  slug: string,
): Promise<string> {
  const { workflow } = await workflowSource(root, slug);
  const calls = actionCalls(workflow);
  return [
    `**Workflow-level permissions:** ${declaredPermissions(workflow.permissions)}`,
    "",
    "The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.",
    "",
    "| Job | Runner | Needs | Declared permissions | Condition / reusable call |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(mapping(workflow.jobs)).map(([jobId, value]) => {
      const job = mapping(value);
      return `| ${jobLabel(jobId, job)} | ${formatRunner(job)} | ${formatNeeds(job.needs)} | ${declaredPermissions(job.permissions)} | ${conditionOrCall(job)} |`;
    }),
    "",
    "**Action calls**",
    "",
    ...(calls.length === 0
      ? ["_No step-level Action calls._"]
      : [
          "| Job / step | Action reference | Declared condition |",
          "| --- | --- | --- |",
          ...calls,
        ]),
  ].join("\n");
}

function contractRows(value: unknown, kind: "input" | "secret" | "output") {
  return Object.entries(mapping(value)).map(([name, value]) => {
    const contract = mapping(value);
    const sourceDescription =
      typeof contract.description === "string"
        ? cell(contract.description)
        : "—";
    const description =
      kind === "output" && name === "branch_name"
        ? `${sourceDescription} Legacy root Action compatibility output; read-only reusable tasks leave it empty.`
        : sourceDescription;
    if (kind === "input") {
      const type =
        typeof contract.type === "string" ? code(contract.type) : "—";
      const required = contract.required === true ? "Yes" : "No";
      const defaultValue = Object.hasOwn(contract, "default")
        ? code(JSON.stringify(contract.default))
        : "—";
      return `| ${code(name)} | ${type} | ${required} | ${defaultValue} | ${description} |`;
    }
    if (kind === "secret") {
      const required = contract.required === true ? "Yes" : "No";
      return `| ${code(name)} | ${required} | ${description} |`;
    }
    const outputValue =
      typeof contract.value === "string" ? code(contract.value) : "—";
    return `| ${code(name)} | ${description} | ${outputValue} |`;
  });
}

export async function renderWorkflowCallContract(
  root: string,
  slug: string,
): Promise<string> {
  const { workflow } = await workflowSource(root, slug);
  const contract = mapping(mapping(workflow.on).workflow_call);
  if (Object.keys(contract).length === 0) {
    throw new Error(
      `docs/workflows/${slug}.md requests workflow-call-contract, but ${slug}.yml does not declare workflow_call`,
    );
  }
  const inputs = contractRows(contract.inputs, "input");
  const secrets = contractRows(contract.secrets, "secret");
  const outputs = contractRows(contract.outputs, "output");
  return [
    "Generated from `on.workflow_call`.",
    "",
    "### Inputs",
    "",
    ...(inputs.length === 0
      ? ["_None declared._"]
      : [
          "| Input | Type | Required | Default | Description |",
          "| --- | --- | --- | --- | --- |",
          ...inputs,
        ]),
    "",
    "### Secrets",
    "",
    ...(secrets.length === 0
      ? ["_None declared._"]
      : [
          "| Secret | Required | Description |",
          "| --- | --- | --- |",
          ...secrets,
        ]),
    "",
    "### Outputs",
    "",
    ...(outputs.length === 0
      ? ["_None declared._"]
      : [
          "| Output | Description | Value |",
          "| --- | --- | --- |",
          ...outputs,
        ]),
  ].join("\n");
}

async function assertWorkflowCoverage(root: string) {
  const { bySlug } = await workflowFiles(root);
  const expected = new Set(workflowDocSlugs);
  const actual = new Set(bySlug.keys());
  const missingPages = [...actual].filter((slug) => !expected.has(slug));
  const missingWorkflows = [...expected].filter((slug) => !actual.has(slug));
  if (missingPages.length > 0 || missingWorkflows.length > 0) {
    const details = [
      missingPages.length > 0
        ? `workflow YAML without a page registration: ${missingPages.join(", ")}`
        : "",
      missingWorkflows.length > 0
        ? `page registration without workflow YAML: ${missingWorkflows.join(", ")}`
        : "",
    ].filter(Boolean);
    throw new Error(
      `workflow documentation coverage mismatch: ${details.join("; ")}`,
    );
  }
}

export async function renderWorkflowIndex(root: string): Promise<string> {
  await assertWorkflowCoverage(root);
  const sections: string[] = [];
  for (const group of workflowGroups) {
    sections.push(
      [
        `## ${group.title}`,
        "",
        "| Workflow | YAML | Events | Coverage |",
        "| --- | --- | --- | --- |",
        ...(await Promise.all(
          group.workflows.map(async ({ slug, description }) => {
            const { relativePath, workflow } = await workflowSource(root, slug);
            const eventList = events(workflow)
              .map(([event]) => code(event))
              .join(", ");
            return `| [${cell(slug)}](${slug}.md) | [\`${relativePath}\`](../../${relativePath}) | ${eventList} | ${cell(description)} |`;
          }),
        )),
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

export const workflowDocsPages: readonly WorkflowDocsPage[] = [
  ...workflowDocSlugs.map((slug) => ({
    path: `docs/workflows/${slug}.md`,
    blocks: {
      "workflow-triggers": (root: string) => renderWorkflowTriggers(root, slug),
      "workflow-jobs": (root: string) => renderWorkflowJobs(root, slug),
      ...([
        "claude",
        "pr-review-multi",
        "issue-implement",
        "issue-implement-pr",
        "agent-reusable-acceptance",
        "agent-run",
      ].includes(slug)
        ? {
            "workflow-call-contract": (root: string) =>
              renderWorkflowCallContract(root, slug),
          }
        : {}),
    },
  })),
  {
    path: "docs/workflows/README.md",
    blocks: { "workflow-index": renderWorkflowIndex },
  },
];
