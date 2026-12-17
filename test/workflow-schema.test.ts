import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020";
import { resolve } from "node:path";

import {
  WorkflowDslSchema,
  WorkflowSchemaError,
  parseWorkflowDsl,
  type WorkflowDsl,
} from "../src/flows/workflow-schema";
import {
  WORKFLOW_SCHEMA_PATH,
  generateWorkflowSchemaText,
} from "../scripts/generate-workflow-schema";

const repositoryRoot = resolve(import.meta.dir, "..");
const fixtures = {
  comment: "test/fixtures/workflows/comment-v2.yml",
  review: "test/fixtures/workflows/pr-review-v2.yml",
} as const;

function loadFixture(name: keyof typeof fixtures): WorkflowDsl {
  const value = Bun.YAML.parse(
    readFileSync(resolve(repositoryRoot, fixtures[name]), "utf8"),
  );
  const parsed = WorkflowDslSchema.safeParse(value);
  expect(parsed.success).toBe(true);
  return parsed.data as WorkflowDsl;
}

function clone(value: WorkflowDsl): WorkflowDsl {
  return structuredClone(value);
}

function output(
  canonical: boolean,
  derivedFrom?: string,
): {
  readonly contract: string;
  readonly canonical: boolean;
  readonly derivedFrom?: string;
} {
  return {
    contract: "comment-reply@1",
    canonical,
    ...(derivedFrom === undefined ? {} : { derivedFrom }),
  };
}

describe("workflow DSL shape", () => {
  test("accepts both checked-in v2 fixture graphs", () => {
    expect(
      WorkflowDslSchema.safeParse(
        Bun.YAML.parse(
          readFileSync(resolve(repositoryRoot, fixtures.comment), "utf8"),
        ),
      ).success,
    ).toBe(true);
    expect(
      WorkflowDslSchema.safeParse(
        Bun.YAML.parse(
          readFileSync(resolve(repositoryRoot, fixtures.review), "utf8"),
        ),
      ).success,
    ).toBe(true);
  });

  test("generated schema is deterministic shape-only output", async () => {
    const checkedIn = readFileSync(
      resolve(repositoryRoot, WORKFLOW_SCHEMA_PATH),
      "utf8",
    );
    expect(await generateWorkflowSchemaText()).toBe(checkedIn);
    const schema = JSON.parse(checkedIn) as {
      readonly $schema?: string;
      readonly $ref?: string;
      readonly $defs?: Readonly<Record<string, unknown>>;
    };
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$ref).toBe("#/$defs/DeclarativeAgentWorkflow");
    expect(schema.$defs).toBeObject();
    const validate = new Ajv2020({
      strict: true,
      strictRequired: false,
    }).compile(schema);
    const fixture = loadFixture("comment");
    expect(validate(fixture)).toBe(true);
    Object.assign(fixture.nodes[0]!.meta, { timeoutSeconds: 1 });
    expect(validate(fixture)).toBe(false);
    expect(WorkflowDslSchema.safeParse(fixture).success).toBe(false);
  });

  test("rejects unknown fields and malformed payloads", () => {
    const value = clone(loadFixture("comment"));
    (value as unknown as Record<string, unknown>).unexpected = true;
    expect(WorkflowDslSchema.safeParse(value).success).toBe(false);

    const mismatched = clone(loadFixture("comment"));
    (mismatched.nodes[0]!.meta as { type: string }).type = "reduce";
    expect(WorkflowDslSchema.safeParse(mismatched).success).toBe(false);
  });

  test("rejects invalid scope combinations and reserved output names", () => {
    const missingHead = clone(loadFixture("comment"));
    missingHead.scope = ["diff"];
    expect(WorkflowDslSchema.safeParse(missingHead).success).toBe(false);

    const mixedWorktree = clone(loadFixture("comment"));
    mixedWorktree.scope = ["head", "worktree"];
    expect(WorkflowDslSchema.safeParse(mixedWorktree).success).toBe(false);

    const reserved = clone(loadFixture("comment"));
    (reserved.nodes[0]!.meta.outputs as Record<string, unknown>).meta =
      output(true);
    expect(WorkflowDslSchema.safeParse(reserved).success).toBe(false);
  });

  test("requires one canonical output and a valid derived graph", () => {
    const noCanonical = clone(loadFixture("comment"));
    noCanonical.nodes[0]!.meta.outputs.reply = output(false, "publication");
    const missingCanonical = parseError(noCanonical);
    expect(missingCanonical.issues.map(({ code }) => code)).toContain(
      "WF_CANONICAL_OUTPUT_INVALID",
    );

    const dangling = clone(loadFixture("comment"));
    dangling.nodes[0]!.meta.outputs.extra = output(false, "missing");
    expect(parseError(dangling).issues.map(({ code }) => code)).toContain(
      "WF_DERIVED_OUTPUT_INVALID",
    );

    const cycle = clone(loadFixture("comment"));
    cycle.nodes[0]!.meta.outputs.first = output(false, "second");
    cycle.nodes[0]!.meta.outputs.second = output(false, "first");
    expect(parseError(cycle).issues.map(({ code }) => code)).toContain(
      "WF_DERIVED_OUTPUT_INVALID",
    );
  });

  test("reports duplicate node IDs as the primary structured schema issue", () => {
    const duplicate = clone(loadFixture("comment"));
    duplicate.nodes[1]!.meta.id = duplicate.nodes[0]!.meta.id;
    const error = parseError(duplicate);
    expect(error.code).toBe("WF_DUPLICATE_NODE_ID");
    expect(error.issues[0]).toMatchObject({
      code: "WF_DUPLICATE_NODE_ID",
      path: ["nodes", 1, "meta", "id"],
    });
  });

  test("rejects self-targeting nodeStatus as a self dependency", () => {
    const self = clone(loadFixture("comment"));
    self.nodes[1]!.meta.when = {
      nodeStatus: { node: "publish-reply", equals: "succeeded" },
    };
    const error = parseError(self);
    expect(error.code).toBe("WF_SELF_DEPENDENCY");
    expect(error.issues.map(({ code }) => code)).toContain(
      "WF_SELF_DEPENDENCY",
    );
  });
  test("checks condition status targets and AST shape", () => {
    const unknownStatus = clone(loadFixture("comment"));
    unknownStatus.nodes[1]!.meta.when = {
      nodeStatus: { node: "missing", equals: "succeeded" },
    };
    expect(parseError(unknownStatus).issues.map(({ code }) => code)).toContain(
      "WF_UNKNOWN_DEPENDENCY",
    );

    const emptyAny = clone(loadFixture("comment"));
    (emptyAny.nodes[1]!.meta as { when: unknown }).when = { any: [] };
    expect(WorkflowDslSchema.safeParse(emptyAny).success).toBe(false);

    const bothStatusComparators = clone(loadFixture("comment"));
    bothStatusComparators.nodes[1]!.meta.when = {
      nodeStatus: {
        node: "comment-agent",
        equals: "succeeded",
        in: ["skipped"],
      },
    } as never;
    expect(WorkflowDslSchema.safeParse(bothStatusComparators).success).toBe(
      false,
    );
  });

  test("enforces output and agent context limits through structured parse errors", () => {
    const tooMany = clone(loadFixture("comment"));
    for (let index = 0; index < 16; index += 1) {
      tooMany.nodes[0]!.meta.outputs[`extra-${index}`] = output(false, "reply");
    }
    expect(parseError(tooMany).issues.map(({ code }) => code)).toContain(
      "WF_LIMIT_EXCEEDED",
    );

    const contextEscape = clone(loadFixture("comment"));
    (
      contextEscape.nodes[0] as { agent: { context: { scopes: string[] } } }
    ).agent.context.scopes = ["diff"];
    expect(parseError(contextEscape).issues.map(({ code }) => code)).toContain(
      "WF_UNSUPPORTED_SCOPE",
    );
  });
});

function parseError(value: unknown): WorkflowSchemaError {
  try {
    parseWorkflowDsl(value);
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowSchemaError);
    return error as WorkflowSchemaError;
  }
  throw new Error("Expected workflow parsing to fail");
}
