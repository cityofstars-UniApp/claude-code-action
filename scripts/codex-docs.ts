import { agentCliArguments } from "../base-action/src/backends/cli-stream";
import { gatewayCliOptions } from "../src/codex/gateway-config";
import { workspaceToolsMcpArguments } from "../src/managed-agent";
import {
  qualifiedResultToolNames,
  RESULT_MCP_SERVER_ID,
} from "../src/mcp/result-broker";
import { resolveModelPair } from "../src/providers/model-routing";

const RUNTIME_DIR = "/<runtime-dir>";

function commentFlowOptions() {
  return {
    tools: [
      "mcp__workspace__Glob",
      "mcp__workspace__Read",
      "mcp__workspace__Grep",
    ],
    enableSubagents: false,
    enableSkills: false,
    shell: false,
    workspaceMcp: {
      serverId: "workspace",
      command: `${RUNTIME_DIR}/bin/bun`,
      args: workspaceToolsMcpArguments({
        launcherPath: `${RUNTIME_DIR}/workspace-tools-launcher.ts`,
        serverPath: `${RUNTIME_DIR}/workspace-tools-server.ts`,
        bunfigPath: `${RUNTIME_DIR}/workspace-tools-bunfig.toml`,
        tsconfigPath: `${RUNTIME_DIR}/workspace-tools-tsconfig.json`,
        workspacePath: "/agent/workspace",
        statePath: "/<managed-home>/workspace-tools-state.json",
        ripgrepPath:
          "/<runtime-dir>/vendor/x86_64-unknown-linux-musl/codex-path/rg",
      }),
      approvedTools: [
        "mcp__workspace__Glob",
        "mcp__workspace__Read",
        "mcp__workspace__Grep",
      ],
    },
    resultMcp: {
      serverId: RESULT_MCP_SERVER_ID,
      command: `${RUNTIME_DIR}/bin/bun`,
      args: [
        "--no-env-file",
        `--config=${RUNTIME_DIR}/result-stdio-bunfig.toml`,
        `--tsconfig-override=${RUNTIME_DIR}/result-stdio-tsconfig.json`,
        `${RUNTIME_DIR}/result-stdio-launcher.ts`,
        `${RUNTIME_DIR}/result-stdio-main.ts`,
        `${RUNTIME_DIR}/result-stdio-bunfig.toml`,
        `${RUNTIME_DIR}/result-stdio-tsconfig.json`,
        "/agent/ipc/result.sock",
      ],
      approvedTools: qualifiedResultToolNames(RESULT_MCP_SERVER_ID),
    },
  } as const;
}

function modelPair() {
  return resolveModelPair(
    "codex",
    "allin-ai/gpt-6.2-sol",
    "opencode/deepseek-v4.1-flash",
  );
}

function gatewayOptions(pair = modelPair()) {
  return gatewayCliOptions({
    baseUrl: "http://127.0.0.1:<port>/nodes/<execution-id>/v1",
    catalogPath: "/<runtime-dir>/codex-model-catalog.json",
    subagentModel: pair.sub.metadata,
  });
}

function renderInvocation(args: string[]): string {
  let command = "codex";
  for (const [index, arg] of args.entries()) {
    if (args[index - 1] === "-c") {
      command += ` '${arg.replaceAll("'", "'\\''")}'`;
    } else if (
      arg === "--sandbox" ||
      arg === "-c" ||
      (arg === "-" && args[index - 2] === "-c")
    ) {
      command += `\n  ${arg}`;
    } else {
      command += ` ${arg}`;
    }
  }
  return command;
}

function renderExamples() {
  const single = resolveModelPair(
    "codex",
    "allin-ai/gpt-6.2-sol",
    "allin-ai/gpt-6.2-sol",
  );
  const dual = modelPair();
  const examples = [
    {
      title: "Read-only comment flow with allin-ai/gpt-6.2-sol",
      args: agentCliArguments("codex", {
        readOnly: true,
        model: single.main.model,
        codexConfigOverrides: gatewayCliOptions({
          baseUrl: "http://127.0.0.1:<port>/nodes/<execution-id>/v1",
          catalogPath: "/<runtime-dir>/codex-model-catalog.json",
        }),
        flow: commentFlowOptions(),
      }),
    },
    {
      title: "Reusable run with allin-ai/gpt-6.2-sol",
      args: agentCliArguments("codex", {
        readOnly: true,
        model: single.main.model,
        codexConfigOverrides: gatewayCliOptions({
          baseUrl: "http://127.0.0.1:<port>/nodes/<execution-id>/v1",
          catalogPath: "/<runtime-dir>/codex-model-catalog.json",
        }),
      }),
    },
    {
      title: "Reusable run with the two-provider gateway",
      args: agentCliArguments("codex", {
        readOnly: true,
        model: dual.main.model,
        codexConfigOverrides: gatewayOptions(dual),
      }),
    },
  ];
  return examples
    .map(({ title, args }) =>
      [`### ${title}`, "", "```text", renderInvocation(args), "```"].join("\n"),
    )
    .join("\n\n");
}

function renderRoutes() {
  const pair = modelPair();
  return [
    "| Role | Provider/model | Responses base URL |",
    "| --- | --- | --- |",
    `| Main | \`${pair.main.reference}\` | \`${pair.main.endpoint}\` |`,
    `| Subagent | \`${pair.sub.reference}\` | \`${pair.sub.endpoint}\` |`,
  ].join("\n");
}
function renderOverrides() {
  const args = gatewayOptions();
  const rows: string[] = [];
  for (let index = 0; index < args.length; index += 2) {
    const assignment = args[index + 1] ?? "";
    const separator = assignment.indexOf("=");
    if (args[index] !== "-c" || separator < 1) {
      throw new Error("Expected a Codex gateway -c key=value pair");
    }
    const key = assignment.slice(0, separator);
    const value = assignment.slice(separator + 1).replaceAll("|", "\\|");
    rows.push(`| \`${key}\` | \`${value}\` |`);
  }
  return [
    "| Config key | Host-supplied value |",
    "| --- | --- |",
    ...rows,
  ].join("\n");
}

export const codexDocsBlocks = {
  "codex-cli-examples": renderExamples,
  "codex-gateway-routes": renderRoutes,
  "codex-gateway-overrides": renderOverrides,
};
