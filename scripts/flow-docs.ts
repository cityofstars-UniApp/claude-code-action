import { readFile } from "node:fs/promises";
import {
  AGENT_REGISTRATIONS,
  BACKEND_REGISTRATIONS,
  FLOW_REGISTRATIONS,
  PROMPT_REGISTRATIONS,
  SKILL_REGISTRATIONS,
  actionPath,
  assertRegisteredResources,
  loadFlowConfig,
} from "../src/flows/registry";
import {
  FLOW_RESULT_PUBLICATION_REGISTRATIONS,
  OUTPUT_REGISTRATIONS,
  PUBLISH_REGISTRATIONS,
} from "../src/flows/result-publication";
import {
  FLOW_CONFIG_FIELD_METADATA,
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
import { RESULT_ERROR_CODES } from "../src/mcp/result-contracts";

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

export function renderFlowConfigFields(): string {
  return fieldTable(FLOW_CONFIG_FIELD_METADATA);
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
  for (const flow of FLOW_REGISTRATIONS) {
    await loadFlowConfig(root, flow.id);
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

export async function renderRegisteredResources(root: string): Promise<string> {
  await assertRegisteredResources(root);
  const rows: ResourceRow[] = [
    ...PROMPT_REGISTRATIONS.map((entry) => ({ kind: "prompt", ...entry })),
    ...AGENT_REGISTRATIONS.map((entry) => ({ kind: "agent", ...entry })),
    ...SKILL_REGISTRATIONS.map((entry) => ({ kind: "skill", ...entry })),
  ];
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
    "| Backend | Model roles | Native subagents | Resume | Capability | Backend tools | Constraint |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...BACKEND_REGISTRATIONS.flatMap((backend) =>
      backend.tools.map(
        (mapping) =>
          `| ${code(backend.id)} | ${code(backend.modelRoles)} | ${backend.nativeSubagents ? "Yes" : "No"} | ${backend.sessionResume ? "Yes" : "No"} | ${code(mapping.capability)} | ${mapping.tools.map(code).join(", ")} | ${cell(mapping.constraint)} |`,
      ),
    ),
  ].join("\n");
}

export function renderOutputAndPublishMappings(): string {
  const outputSections = [
    "### Output contracts",
    "",
    "| Output | Flows | Compatible publishers | Item kinds | Whole-result rule |",
    "| --- | --- | --- | --- | --- |",
    ...OUTPUT_REGISTRATIONS.map((output) => {
      const registrations = FLOW_RESULT_PUBLICATION_REGISTRATIONS.filter(
        (registration) => registration.outputId === output.id,
      );
      const flows = [
        ...new Set(
          registrations.flatMap((registration) => registration.flowIds),
        ),
      ];
      const publishers = [
        ...new Set(registrations.map((registration) => registration.publishId)),
      ];
      const itemKinds = output.itemKinds
        .map(
          (item) => `${code(item.kind)} (${item.fields.map(code).join(", ")})`,
        )
        .join("<br>");
      return `| ${code(output.id)} | ${flows.map(code).join(", ")} | ${publishers.map(code).join(", ")} | ${itemKinds} | ${cell(output.wholeRule)} |`;
    }),
  ];
  const publishSections = [
    "### Publishers",
    "",
    "| Publisher | Flows | Target kinds | Description |",
    "| --- | --- | --- | --- |",
    ...PUBLISH_REGISTRATIONS.map((publish) => {
      const registrations = FLOW_RESULT_PUBLICATION_REGISTRATIONS.filter(
        (registration) => registration.publishId === publish.id,
      );
      const flows = [
        ...new Set(
          registrations.flatMap((registration) => registration.flowIds),
        ),
      ];
      return `| ${code(publish.id)} | ${flows.map(code).join(", ")} | ${publish.targetKinds.map(code).join(", ")} | ${cell(publish.description)} |`;
    }),
  ];
  return [...outputSections, "", ...publishSections].join("\n");
}

export function renderFlowIndex(): string {
  return [
    "| Flow | YAML | Read-only | Description |",
    "| --- | --- | --- | --- |",
    ...FLOW_REGISTRATIONS.map(
      (flow) =>
        `| ${code(flow.id)} | ${code(flow.configPath)} | ${flow.readOnly ? "Yes" : "No"} | ${cell(flow.description)} |`,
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
