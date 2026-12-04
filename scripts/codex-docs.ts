import { agentCliArguments } from "../base-action/src/backends/cli-stream";
import { gatewayCliOptions } from "../src/codex/gateway-config";
import { resolveModelPair } from "../src/providers/model-routing";

function modelPair() {
  return resolveModelPair(
    "codex",
    "allin-ai/gpt-6.2-sol",
    "opencode/deepseek-v4.1-flash",
  );
}

function gatewayOptions(pair = modelPair()) {
  return gatewayCliOptions({
    baseUrl: "http://127.0.0.1:<port>/v1",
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
      title: "Issue run with allin-ai/gpt-6.2-sol",
      args: agentCliArguments("codex", {
        readOnly: false,
        model: single.main.model,
        codexConfigOverrides: gatewayCliOptions({
          baseUrl: single.main.endpoint,
          catalogPath: "/<runtime-dir>/codex-model-catalog.json",
        }),
      }),
    },
    {
      title: "Reusable run with allin-ai/gpt-6.2-sol",
      args: agentCliArguments("codex", {
        readOnly: true,
        model: single.main.model,
        codexConfigOverrides: gatewayCliOptions({
          baseUrl: single.main.endpoint,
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
