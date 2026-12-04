import { agentCliArguments } from "../base-action/src/backends/cli-stream";
import {
  gatewayCliOptions,
  loadCodexGatewayProfile,
} from "../src/codex/gateway-config";

function gatewayOptions(profile = loadCodexGatewayProfile()) {
  return gatewayCliOptions(
    "http://127.0.0.1:<port>/v1",
    "/<runtime-dir>/codex-model-catalog.json",
    profile.subagent.model,
  );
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
  const profile = loadCodexGatewayProfile();
  const examples = [
    {
      title: "Issue run with a model override",
      args: agentCliArguments("codex", {
        readOnly: false,
        model: "<model-id>",
      }),
    },
    {
      title: "Reusable run with the CLI default model",
      args: agentCliArguments("codex", { readOnly: true }),
    },
    {
      title: "Reusable run with the gateway enabled",
      args: agentCliArguments("codex", {
        readOnly: true,
        model: profile.main.model.slug,
        codexConfigOverrides: gatewayOptions(profile),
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
  const { main, subagent } = loadCodexGatewayProfile();
  return [
    "| Role | Responses base URL | Catalog model |",
    "| --- | --- | --- |",
    `| Main | \`${main.baseUrl}\` | \`${main.model.slug}\` |`,
    `| Subagent | \`${subagent.baseUrl}\` | \`${subagent.model.slug}\` |`,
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
