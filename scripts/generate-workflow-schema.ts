#!/usr/bin/env bun

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import prettier from "prettier";
import { zodToJsonSchema } from "zod-to-json-schema";

import { WorkflowDslShape } from "../src/flows/workflow-schema";

export const WORKFLOW_SCHEMA_PATH = "docs/design/schemas/workflow.schema.json";

export function generateWorkflowJsonSchema(): Record<string, unknown> {
  const generated = zodToJsonSchema(WorkflowDslShape, {
    name: "DeclarativeAgentWorkflow",
    target: "jsonSchema7",
    definitionPath: "$defs",
    $refStrategy: "root",
  }) as Record<string, unknown>;

  return {
    ...generated,
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://github.com/cityofstars-UniApp/claude-code-action/docs/design/schemas/workflow.schema.json",
    title: "Declarative Agent Workflow",
    description:
      "Generated shape-only JSON Schema for the declarative workflow DSL. Runtime Zod validation is the source of truth; registry-aware semantics and compilation rules are documented in workflow/compiler.md.",
  };
}

export async function generateWorkflowSchemaText(): Promise<string> {
  return await prettier.format(JSON.stringify(generateWorkflowJsonSchema()), {
    parser: "json",
    endOfLine: "lf",
  });
}

if (import.meta.main) {
  const repositoryRoot = resolve(import.meta.dir, "..");
  const destination = resolve(repositoryRoot, WORKFLOW_SCHEMA_PATH);
  await writeFile(destination, await generateWorkflowSchemaText(), "utf8");
  console.log(`Generated ${WORKFLOW_SCHEMA_PATH}`);
}
