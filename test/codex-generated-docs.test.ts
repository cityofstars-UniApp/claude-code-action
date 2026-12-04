import { expect, test } from "bun:test";
import { codexDocsBlocks } from "../scripts/codex-docs";
import {
  gatewayCliOptions,
  loadCodexGatewayProfile,
} from "../src/codex/gateway-config";

test("Codex examples preserve the launch order, sandbox, and model arguments", () => {
  const { main, subagent } = loadCodexGatewayProfile();
  const overrides = gatewayCliOptions(
    "http://127.0.0.1:<port>/v1",
    "/<runtime-dir>/codex-model-catalog.json",
    subagent.model,
  );
  const examples = Array.from(
    codexDocsBlocks["codex-cli-examples"]().matchAll(
      /```text\n([\s\S]*?)\n```/g,
    ),
    ([, invocation]) => invocation,
  );
  const prefix =
    "codex --ask-for-approval never exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check";

  expect(examples).toEqual([
    `${prefix}\n  --sandbox workspace-write --model <model-id> -`,
    `${prefix}\n  --sandbox read-only -`,
    [
      prefix,
      `  --sandbox read-only --model ${main.model.slug}`,
      ...overrides
        .filter((_, index) => index % 2 === 1)
        .map((assignment) => `  -c '${assignment}'`),
      "  -",
    ].join("\n"),
  ]);
});

test("gateway tables include both configured routes and every CLI override", () => {
  const { main, subagent } = loadCodexGatewayProfile();
  const routes = codexDocsBlocks["codex-gateway-routes"]();
  expect(routes).toContain(
    `| Main | \`${main.baseUrl}\` | \`${main.model.slug}\` |`,
  );
  expect(routes).toContain(
    `| Subagent | \`${subagent.baseUrl}\` | \`${subagent.model.slug}\` |`,
  );
  const assignments = Array.from(
    codexDocsBlocks["codex-gateway-overrides"]().matchAll(
      /\| `([^`]+)` \| `([^`]+)` \|/g,
    ),
    ([, key, value]) => ["-c", `${key}=${value}`],
  ).flat();
  expect(assignments).toEqual(
    gatewayCliOptions(
      "http://127.0.0.1:<port>/v1",
      "/<runtime-dir>/codex-model-catalog.json",
      subagent.model,
    ),
  );
});
