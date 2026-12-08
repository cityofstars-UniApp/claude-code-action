import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  renderFlowCliCommands,
  renderResultMcpContract,
} from "../scripts/flow-docs";
import {
  resultMcpDisabledSection,
  resultMcpSubagentExclusions,
} from "../src/flows/resources";
import {
  RESULT_MCP_SERVER_ID,
  RESULT_TOOL_NAMES,
  SUBMIT_RESULT_TOOL_NAME,
  UPDATE_RESULT_TOOL_NAME,
  qualifiedResultToolNames,
  resultToolDefinitions,
} from "../src/mcp/result-broker";

const PROJECT_ROOT = resolve(import.meta.dir, "..");

test("Result MCP names derive from the central server and tool constants", () => {
  expect(RESULT_TOOL_NAMES).toEqual([
    SUBMIT_RESULT_TOOL_NAME,
    UPDATE_RESULT_TOOL_NAME,
  ]);
  expect(
    resultToolDefinitions().map((definition) =>
      typeof definition === "object" &&
      definition !== null &&
      "name" in definition
        ? definition.name
        : undefined,
    ),
  ).toEqual([...RESULT_TOOL_NAMES]);

  expect(
    qualifiedResultToolNames("alternate", [
      "alternate_submit",
      "alternate_update",
    ]),
  ).toEqual([
    "mcp__alternate__alternate_submit",
    "mcp__alternate__alternate_update",
  ]);
  expect(resultMcpSubagentExclusions("alternate")).toEqual(
    qualifiedResultToolNames("alternate"),
  );
  expect(resultMcpDisabledSection("alternate")).toBe(
    "[mcp_servers.alternate]\nenabled = false",
  );
});

test("generated docs derive qualified and unqualified Result MCP names", () => {
  const commandDocs = renderFlowCliCommands();
  const contractDocs = renderResultMcpContract();
  for (const toolName of qualifiedResultToolNames(RESULT_MCP_SERVER_ID)) {
    expect(commandDocs).toContain(toolName);
  }
  expect(contractDocs).toContain(
    `"name": ${JSON.stringify(SUBMIT_RESULT_TOOL_NAME)}`,
  );
  expect(contractDocs).toContain(
    `"name": ${JSON.stringify(UPDATE_RESULT_TOOL_NAME)}`,
  );
});

test("production consumers do not reintroduce current Result MCP literals", () => {
  const files = [
    "src/flows/resources.ts",
    "src/flows/run-flow.ts",
    "src/flows/result-publication.ts",
    "src/managed-agent.ts",
    "src/mcp/result-draft.ts",
    "scripts/flow-docs.ts",
  ] as const;
  const forbidden = [
    /mcp__result__/,
    /mcp_servers\.result/,
    /"submit_result"/,
    /"update_result"/,
    /`submit_result`/,
    /`update_result`/,
  ];

  for (const path of files) {
    const source = readFileSync(resolve(PROJECT_ROOT, path), "utf8");
    for (const pattern of forbidden) expect(source).not.toMatch(pattern);
  }
});
