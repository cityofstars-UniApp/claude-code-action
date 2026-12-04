import { expect, test } from "bun:test";
import { codexDocsBlocks } from "../scripts/codex-docs";
import { gatewayCliOptions } from "../src/codex/gateway-config";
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
    baseUrl: single.main.endpoint,
    catalogPath: "/<runtime-dir>/codex-model-catalog.json",
  });
  const dualOverrides = gatewayCliOptions({
    baseUrl: "http://127.0.0.1:<port>/v1",
    catalogPath: "/<runtime-dir>/codex-model-catalog.json",
    subagentModel: pair.sub.metadata,
  });
  const examples = Array.from(
    codexDocsBlocks["codex-cli-examples"]().matchAll(
      /\`\`\`text\n([\s\S]*?)\n\`\`\`/g,
    ),
    ([, invocation]) => invocation,
  );
  const prefix =
    "codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check";
  const configLines = (overrides: string[]) =>
    overrides
      .filter((_, index) => index % 2 === 1)
      .map((assignment) => `  -c '${assignment}'`);
  const singleExample = (sandbox: "workspace-write" | "read-only") =>
    [
      prefix,
      `  --sandbox ${sandbox} --model ${single.main.model}`,
      ...configLines(singleOverrides),
      "  -",
    ].join("\n");

  expect(examples).toEqual([
    singleExample("workspace-write"),
    singleExample("read-only"),
    [
      prefix,
      `  --sandbox read-only --model ${pair.main.model}`,
      ...configLines(dualOverrides),
      "  -",
    ].join("\n"),
  ]);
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
      baseUrl: "http://127.0.0.1:<port>/v1",
      catalogPath: "/<runtime-dir>/codex-model-catalog.json",
      subagentModel: pair.sub.metadata,
    }),
  );
});
