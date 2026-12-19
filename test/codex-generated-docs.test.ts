import { expect, test } from "bun:test";
import { agentCliArguments } from "../base-action/src/backends/cli-stream";
import { codexDocsBlocks } from "../scripts/codex-docs";
import { gatewayCliOptions } from "../src/codex/gateway-config";
import {
  qualifiedResultToolNames,
  RESULT_MCP_SERVER_ID,
} from "../src/mcp/result-broker";
import { resolveModelPair } from "../src/providers/model-routing";

test("Codex examples preserve launch order, sandbox, models, and routes", () => {
  const single = resolveModelPair(
    "codex",
    "allin-ai/gpt-6.2-sol",
    "allin-ai/gpt-6.2-sol",
  );
  const pair = resolveModelPair(
    "codex",
    "allin-ai/gpt-6.2-sol",
    "opencode/deepseek-v4.1-flash",
  );
  const singleOverrides = gatewayCliOptions({
    baseUrl: "http://127.0.0.1:<port>/nodes/<execution-id>/v1",
    catalogPath: "/<runtime-dir>/codex-model-catalog.json",
  });
  const dualOverrides = gatewayCliOptions({
    baseUrl: "http://127.0.0.1:<port>/nodes/<execution-id>/v1",
    catalogPath: "/<runtime-dir>/codex-model-catalog.json",
    subagentModel: pair.sub.metadata,
  });
  const runtimeDir = "/<runtime-dir>";
  const commentFlow = {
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
      command: `${runtimeDir}/bin/bun`,
      args: [
        "--no-env-file",
        `--config=${runtimeDir}/workspace-tools-bunfig.toml`,
        `--tsconfig-override=${runtimeDir}/workspace-tools-tsconfig.json`,
        `${runtimeDir}/workspace-tools-launcher.ts`,
        `${runtimeDir}/workspace-tools-server.ts`,
        `${runtimeDir}/workspace-tools-bunfig.toml`,
        `${runtimeDir}/workspace-tools-tsconfig.json`,
        "/agent/workspace",
        "",
        "",
        "",
        "/<managed-home>/workspace-tools-state.json",
        `${runtimeDir}/vendor/x86_64-unknown-linux-musl/codex-path/rg`,
      ],
      approvedTools: [
        "mcp__workspace__Glob",
        "mcp__workspace__Read",
        "mcp__workspace__Grep",
      ],
    },
    resultMcp: {
      serverId: RESULT_MCP_SERVER_ID,
      command: `${runtimeDir}/bin/bun`,
      args: [
        "--no-env-file",
        `--config=${runtimeDir}/result-stdio-bunfig.toml`,
        `--tsconfig-override=${runtimeDir}/result-stdio-tsconfig.json`,
        `${runtimeDir}/result-stdio-launcher.ts`,
        `${runtimeDir}/result-stdio-main.ts`,
        `${runtimeDir}/result-stdio-bunfig.toml`,
        `${runtimeDir}/result-stdio-tsconfig.json`,
        "/agent/ipc/result.sock",
      ],
      approvedTools: qualifiedResultToolNames(RESULT_MCP_SERVER_ID),
    },
  } as const;
  const examples = Array.from(
    codexDocsBlocks["codex-cli-examples"]().matchAll(
      /\`\`\`text\n([\s\S]*?)\n\`\`\`/g,
    ),
    ([, invocation]) => invocation,
  );
  const prefix =
    "codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check";
  const flowPrefix =
    "codex --ask-for-approval never exec --json --ignore-user-config --ignore-rules --skip-git-repo-check";
  const configLines = (overrides: string[]) =>
    overrides
      .filter((_, index) => index % 2 === 1)
      .map((assignment) => `  -c '${assignment}'`);
  const invocationConfigLines = (args: string[]) =>
    args.flatMap((arg, index) =>
      index > 0 && args[index - 1] === "-c" ? [`  -c '${arg}'`] : [],
    );
  const singleExample = (sandbox: "read-only") =>
    [
      prefix,
      `  --sandbox ${sandbox} --model ${single.main.model}`,
      ...configLines(singleOverrides),
      "  -",
    ].join("\n");
  const commentExample = agentCliArguments("codex", {
    readOnly: true,
    model: single.main.model,
    codexConfigOverrides: gatewayCliOptions({
      baseUrl: "http://127.0.0.1:<port>/nodes/<execution-id>/v1",
      catalogPath: "/<runtime-dir>/codex-model-catalog.json",
    }),
    flow: commentFlow,
  });
  const renderExample = (args: string[]) =>
    [
      flowPrefix,
      `  --sandbox read-only --model ${single.main.model}`,
      ...invocationConfigLines(args),
      "  -",
    ].join("\n");

  expect(examples).toEqual([
    renderExample(commentExample),
    singleExample("read-only"),
    [
      prefix,
      `  --sandbox read-only --model ${pair.main.model}`,
      ...configLines(dualOverrides),
      "  -",
    ].join("\n"),
  ]);
  expect(examples[0]).toContain("features.shell_tool=false");
  expect(examples[0]).toContain("features.unified_exec=false");
  expect(examples[0]).toContain("mcp_servers.workspace.required=true");
  expect(examples[0]).toContain("mcp_servers.result.required=true");
  expect(examples[0]).not.toContain("workspace-write");
  expect(codexDocsBlocks["codex-cli-examples"]()).toContain(
    "### Read-only comment flow with allin-ai/gpt-6.2-sol",
  );
  expect(codexDocsBlocks["codex-cli-examples"]()).not.toContain(
    "### Issue run with allin-ai/gpt-6.2-sol",
  );
});

test("gateway tables include both configured routes and every CLI override", () => {
  const pair = resolveModelPair(
    "codex",
    "allin-ai/gpt-6.2-sol",
    "opencode/deepseek-v4.1-flash",
  );
  const routes = codexDocsBlocks["codex-gateway-routes"]();
  expect(routes).toContain(
    `| Main | \`${pair.main.reference}\` | \`${pair.main.endpoint}\` |`,
  );
  expect(routes).toContain(
    `| Subagent | \`${pair.sub.reference}\` | \`${pair.sub.endpoint}\` |`,
  );
  const assignments = Array.from(
    codexDocsBlocks["codex-gateway-overrides"]().matchAll(
      /\| `([^`]+)` \| `([^`]+)` \|/g,
    ),
    ([, key, value]) => ["-c", `${key}=${value}`],
  ).flat();
  expect(assignments).toEqual(
    gatewayCliOptions({
      baseUrl: "http://127.0.0.1:<port>/nodes/<execution-id>/v1",
      catalogPath: "/<runtime-dir>/codex-model-catalog.json",
      subagentModel: pair.sub.metadata,
    }),
  );
});
