#!/usr/bin/env bun

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import prettier from "prettier";
import { zodToJsonSchema } from "zod-to-json-schema";

import { NodeMetaShape } from "../src/flows/node-meta";

export const NODE_META_SCHEMA_PATH =
  "docs/design/schemas/node-meta.schema.json";

export function generateNodeMetaJsonSchema(): Record<string, unknown> {
  const generated = zodToJsonSchema(NodeMetaShape, {
    name: "AgentWorkflowNodeMeta",
    target: "jsonSchema7",
    definitionPath: "$defs",
    $refStrategy: "root",
  }) as Record<string, unknown>;

  return {
    ...generated,
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://github.com/cityofstars-UniApp/claude-code-action/docs/design/schemas/node-meta.schema.json",
    title: "Agent Workflow Node Meta",
    description:
      "Generated shape-only JSON Schema for state/nodes/<nodeId>/meta.json. Runtime Zod validation is the source of truth; semantic and filesystem checks are documented in workflow/node-state.md.",
  };
}

export async function generateNodeMetaSchemaText(): Promise<string> {
  return await prettier.format(JSON.stringify(generateNodeMetaJsonSchema()), {
    parser: "json",
    endOfLine: "lf",
  });
}

if (import.meta.main) {
  const repositoryRoot = resolve(import.meta.dir, "..");
  const destination = resolve(repositoryRoot, NODE_META_SCHEMA_PATH);
  await writeFile(destination, await generateNodeMetaSchemaText(), "utf8");
  console.log(`Generated ${NODE_META_SCHEMA_PATH}`);
}
