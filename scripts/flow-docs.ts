import { readFile, stat } from "node:fs/promises";

import {
  WORKFLOW_REGISTRY,
  actionPath,
  type ResourceRegistration,
} from "../src/flows/registry";
import {
  REPOSITORY_SETTINGS_FIELD_METADATA,
  type SchemaFieldMetadata,
} from "../src/flows/schema";
import { RESULT_SOCKET_TARGET } from "../base-action/src/runtime/result-ipc-contract";
import { REPOSITORY_SETTING_INPUTS } from "../src/flows/settings";
import { agentCliArguments } from "../base-action/src/backends/cli-stream";
import { workspaceToolsMcpArguments } from "../src/managed-agent";
import {
  RESULT_MCP_SERVER_ID,
  qualifiedResultToolNames,
  resultToolDefinitions,
  SUBMIT_RESULT_TOOL_NAME,
  UPDATE_RESULT_TOOL_NAME,
} from "../src/mcp/result-broker";
import {
  COMMENT_REPLY_CONTRACT_ID,
  PR_REVIEW_REPORT_CONTRACT_ID,
  RESULT_ERROR_CODES,
} from "../src/mcp/result-contracts";

function cell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/g, "<br>");
}

function code(value: string): string {
  return `\`${cell(value).replaceAll("`", "\\`")}\``;
}

function values(values: readonly string[] | undefined): string {
  return values && values.length > 0
    ? values.map((value) => code(value)).join(", ")
    : "—";
}

function fieldTable(fields: readonly SchemaFieldMetadata[]): string {
  return [
    "| Field | Type | Required | Allowed values | Description |",
    "| --- | --- | --- | --- | --- |",
    ...fields.map(
      (field) =>
        `| ${code(field.name)} | ${cell(field.type)} | ${field.required ? "Yes" : "No"} | ${values(field.allowedValues)} | ${cell(field.description)} |`,
    ),
  ].join("\n");
}
const FLOW_CONFIG_FIELDS: readonly SchemaFieldMetadata[] = Object.freeze([
  {
    name: "schemaVersion",
    type: "literal",
    required: true,
    allowedValues: ["2"],
    description: "Declarative workflow schema version.",
  },
  {
    name: "workflow",
    type: "workflow ID",
    required: true,
    description: "Registered public workflow ID.",
  },
  {
    name: "version",
    type: "positive integer",
    required: true,
    description: "Declarative workflow content version.",
  },
  {
    name: "runtime",
    type: "literal",
    required: true,
    allowedValues: ["linux-bubblewrap"],
    description: "Host-owned Agent runtime.",
  },
  {
    name: "scope",
    type: "array<scope>",
    required: true,
    allowedValues: ["head", "base", "diff", "worktree"],
    description: "Read-only repository views required by the workflow.",
  },
  {
    name: "settings",
    type: "object",
    required: true,
    description: "Frozen timeout and serial fail-fast execution settings.",
  },
  {
    name: "nodes",
    type: "array<node>",
    required: true,
    description: "Agent, reduce, and publish nodes in declaration order.",
  },
]);

export function renderFlowConfigFields(): string {
  return [
    fieldTable(FLOW_CONFIG_FIELDS),
    "",
    "An agent node can set `agent.resume.prompts` to a nonempty map from `RESULT_MISSING`, `RESULT_INVALID`, or `UNCOMMITTED_CHANGES` to registered prompt IDs under `config/prompts/resume/`. The last code requires a writable worktree with shell. `agent.resume.maxResumes` accepts `0` or `1` and defaults to `1` when the block is present. The whole attempt shares the budget.",
  ].join("\n");
}

export function renderRepositorySettings(): string {
  const inputs = new Map<string, (typeof REPOSITORY_SETTING_INPUTS)[number]>(
    REPOSITORY_SETTING_INPUTS.map((entry) => [entry.field, entry]),
  );
  return [
    "| Field | Type | Required | Allowed values | Action inputs | Default | Description |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...REPOSITORY_SETTINGS_FIELD_METADATA.map((field) => {
      const binding = inputs.get(field.name);
      const actionInputs = binding?.inputs.map(code).join(", ") ?? "—";
      const defaultValue = binding ? code(binding.defaultValue) : "—";
      return `| ${code(field.name)} | ${cell(field.type)} | ${field.required ? "Yes" : "No"} | ${values(field.allowedValues)} | ${actionInputs} | ${defaultValue} | ${cell(field.description)} |`;
    }),
  ].join("\n");
}

export async function renderFlowExamples(root: string): Promise<string> {
  const sections: string[] = [];
  for (const flow of WORKFLOW_REGISTRY.workflows) {
    const yaml = await readFile(actionPath(root, flow.configPath), "utf8");
    sections.push(
      `### ${code(flow.id)}`,
      "",
      `Source: ${code(flow.configPath)}. ${flow.description}`,
      "",
      "```yaml",
      yaml.trimEnd(),
      "```",
    );
  }
  return sections.join("\n");
}

interface ResourceRow {
  readonly kind: string;
  readonly id: string;
  readonly path: string;
  readonly description: string;
}

async function assertResource(root: string, resource: ResourceRegistration) {
  const info = await stat(actionPath(root, resource.path));
  if (!info.isFile())
    throw new Error(`Missing registered resource ${resource.id}`);
}

export async function renderRegisteredResources(root: string): Promise<string> {
  const rows: ResourceRow[] = [
    ...WORKFLOW_REGISTRY.prompts.map((entry) => ({
      kind: "prompt",
      ...entry,
    })),
    ...WORKFLOW_REGISTRY.skills.map((entry) => ({ kind: "skill", ...entry })),
  ];
  for (const row of rows) await assertResource(root, row);
  return [
    "| Kind | ID | Source | Description |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${code(row.kind)} | ${code(row.id)} | ${code(row.path)} | ${cell(row.description)} |`,
    ),
  ].join("\n");
}

export function renderFlowToolMappings(): string {
  return [
    "| Backend | Model roles | Agent tools | Workspace MCP |",
    "| --- | --- | --- | --- |",
    `| ${code("codex")} | ${code("main, subagent")} | ${code("read, glob, grep")} | ${code("mcp__workspace__Glob, mcp__workspace__Read, mcp__workspace__Grep")} |`,
    `| ${code("claude")} | ${code("main, subagent")} | ${code("read, glob, grep")} | ${code("Glob, Read, Grep")} |`,
    `| ${code("codebuddy")} | ${code("main")} | ${code("read, glob, grep")} | ${code("Glob, Read, Grep")} |`,
  ].join("\n");
}

export function renderOutputAndPublishMappings(): string {
  return [
    "### Output contracts",
    "",
    "| Output | Flow | Publisher |",
    "| --- | --- | --- |",
    `| ${code(COMMENT_REPLY_CONTRACT_ID)} | ${code("comment")} | ${code("github-reply")} |`,
    `| ${code(PR_REVIEW_REPORT_CONTRACT_ID)} | ${code("pr-review")} | ${code("github-pr-review")} |`,
    "",
    "### Publishers",
    "",
    "| Publisher | Flow | Target |",
    "| --- | --- | --- |",
    `| ${code("github-reply")} | ${code("comment")} | ${code("Issue or PR conversation")} |`,
    `| ${code("github-pr-review")} | ${code("pr-review")} | ${code("Formal COMMENT review")} |`,
  ].join("\n");
}

export function renderFlowIndex(): string {
  return [
    "| Flow | YAML | Read-only | Description |",
    "| --- | --- | --- | --- |",
    ...WORKFLOW_REGISTRY.workflows.map(
      (flow) =>
        `| ${code(flow.id)} | ${code(flow.configPath)} | Yes | ${cell(flow.description)} |`,
    ),
  ].join("\n");
}

export const flowDocsBlocks = {
  "flow-index": renderFlowIndex,
  "flow-config-fields": renderFlowConfigFields,
  "flow-repository-settings": renderRepositorySettings,
  "flow-config-examples": renderFlowExamples,
  "flow-resources": renderRegisteredResources,
  "flow-tool-mappings": renderFlowToolMappings,
  "flow-output-publish": renderOutputAndPublishMappings,
  "flow-cli-commands": renderFlowCliCommands,
  "result-mcp-contract": renderResultMcpContract,
};
export function renderFlowCliCommands(): string {
  const runtime = "/agent/runtime";
  const resultMcp = {
    serverId: RESULT_MCP_SERVER_ID,
    command: `${runtime}/bin/bun`,
    args: [
      "--no-env-file",
      `--config=${runtime}/result-stdio-bunfig.toml`,
      `--tsconfig-override=${runtime}/result-stdio-tsconfig.json`,
      `${runtime}/result-stdio-launcher.ts`,
      `${runtime}/result-stdio-main.ts`,
      `${runtime}/result-stdio-bunfig.toml`,
      `${runtime}/result-stdio-tsconfig.json`,
      RESULT_SOCKET_TARGET,
    ],
    approvedTools: qualifiedResultToolNames(RESULT_MCP_SERVER_ID),
  } as const;
  const workspaceMcp = {
    serverId: "workspace",
    command: `${runtime}/bin/bun`,
    args: workspaceToolsMcpArguments({
      launcherPath: `${runtime}/workspace-tools-launcher.ts`,
      serverPath: `${runtime}/workspace-tools-server.ts`,
      bunfigPath: `${runtime}/workspace-tools-bunfig.toml`,
      tsconfigPath: `${runtime}/workspace-tools-tsconfig.json`,
      workspacePath: "/agent/workspace",
      statePath: "/agent/home/workspace-tools-state.json",
      ripgrepPath: `${runtime}/vendor/x86_64-unknown-linux-musl/codex-path/rg`,
    }),
    approvedTools: [
      "mcp__workspace__Glob",
      "mcp__workspace__Read",
      "mcp__workspace__Grep",
    ],
  } as const;
  const rows: string[] = [];
  for (const backend of ["codex", "claude", "codebuddy"] as const) {
    const flow =
      backend === "codex"
        ? {
            tools: [
              "mcp__workspace__Glob",
              "mcp__workspace__Read",
              "mcp__workspace__Grep",
            ],
            enableSubagents: false,
            enableSkills: false,
            shell: false,
            workspaceMcp,
            resultMcp,
          }
        : {
            tools: ["Glob", "Read", "Grep"],
            enableSubagents: false,
            enableSkills: false,
            shell: false,
            resultMcp,
          };
    for (const mode of ["start", "resume"] as const) {
      const args = agentCliArguments(backend, {
        ...(backend === "codebuddy"
          ? { model: "codebuddy-model" }
          : { model: "provider/model" }),
        readOnly: true,
        flow: {
          ...flow,
          ...(mode === "resume" ? { resumeSessionId: "session-id" } : {}),
        },
      });
      rows.push(
        `| ${code(backend)} | ${code(mode)} | ${code(args.join(" "))} |`,
      );
    }
  }
  return [
    "| Backend | Mode | Arguments |",
    "| --- | --- | --- |",
    ...rows,
  ].join("\n");
}

export function renderResultMcpContract(): string {
  return [
    "The result MCP advertises only these tools. The checked-in definition is the runtime `tools/list` source.",
    "",
    "```json",
    JSON.stringify(resultToolDefinitions(), null, 2),
    "```",
    "",
    `Stable tool error codes: ${RESULT_ERROR_CODES.map(code).join(", ")}.`,
    "",
    `${code(SUBMIT_RESULT_TOOL_NAME)} accepts \`requestId\` and one \`item\`. ${code(UPDATE_RESULT_TOOL_NAME)} accepts \`requestId\`, \`resultId\`, \`operation\` (\`replace\` or \`withdraw\`), and an \`item\` only for \`replace\`. Reusing a \`requestId\` with different content returns \`request-conflict\`.`,
  ].join("\n");
}
