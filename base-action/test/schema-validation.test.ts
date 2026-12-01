#!/usr/bin/env bun

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { inspect } from "util";

import {
  JsonSchemaError,
  compileJsonSchema,
  loadJsonSchemaFile,
  structuredOutputCandidate,
  validateStructuredOutput,
} from "../src/artifacts/schema-validation";
import type { AgentRunOutcome } from "../src/contracts";

let tempRoots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "schema-validation-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function expectSchemaError(
  action: () => unknown,
  code: JsonSchemaError["code"],
): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(JsonSchemaError);
    expect((error as JsonSchemaError).code).toBe(code);
    return;
  }
  throw new Error("expected a JsonSchemaError, but nothing was thrown");
}

const baseOutcome: AgentRunOutcome = {
  schemaVersion: 1,
  runId: "run-schema",
  backend: "claude",
  status: "success",
  conclusion: "success",
  phase: "execute",
  durationMs: 1,
  artifacts: {},
};

/* --------------------------------------------------------------------------
 * Compilation
 * ------------------------------------------------------------------------ */

describe("compileJsonSchema", () => {
  test("JsonSchemaError discards even explicitly supplied unsafe causes", () => {
    const secret = "sk-live-CONSTRUCTOR-CAUSE";
    const error = new JsonSchemaError("INVALID_INPUT", "safe", {
      cause: new Error(secret),
    });
    expect(error.cause).toBeUndefined();
    expect(Object.hasOwn(error, "cause")).toBe(false);
    expect(inspect(error)).not.toContain(secret);
    expect(error.code).toBe("INVALID_INPUT");
  });

  test("accepts an explicit draft-07 schema", () => {
    const schema = compileJsonSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    });

    expect(schema.validate({ value: "ok" }).valid).toBe(true);
    expect(schema.validate({ value: 1 }).valid).toBe(false);
    expect(schema.validate({ value: "ok", extra: true }).valid).toBe(false);
  });

  test("treats a missing $schema as draft-07", () => {
    const schema = compileJsonSchema({ type: "number", minimum: 0 });
    expect(schema.validate(0).valid).toBe(true);
    expect(schema.validate(-1).valid).toBe(false);
  });

  test("reserved names inside literal data are not schema keywords", () => {
    const literal = {
      $ref: "https://example.invalid/data",
      $async: true,
      $dynamicRef: "data",
    };
    for (const keyword of ["enum", "const", "default", "examples"]) {
      const compiled = compileJsonSchema({
        type: "object",
        [keyword]:
          keyword === "enum" || keyword === "examples" ? [literal] : literal,
      });
      expect(compiled.validate(literal).valid).toBe(true);
    }
    const compiled = compileJsonSchema({
      type: "object",
      properties: { $ref: { type: "string" }, $async: { type: "boolean" } },
      dependencies: { $ref: ["$async"] },
    });
    expect(compiled.validate({ $ref: "data", $async: true }).valid).toBe(true);
  });

  test("still rejects remote refs and async in actual subschemas", () => {
    const remote = { $ref: "https://example.invalid/schema" };
    const wrappers = [
      { type: "object", properties: { x: remote } },
      { type: "object", patternProperties: { x: remote } },
      { definitions: { x: remote } },
      { $defs: { x: remote } },
      { type: "object", additionalProperties: remote },
      { type: "object", propertyNames: remote },
      { type: "object", dependencies: { x: remote } },
      { type: "array", items: remote },
      { type: "array", items: [remote] },
      { type: "array", additionalItems: remote },
      { type: "array", contains: remote },
      { allOf: [remote] },
      { anyOf: [remote] },
      { oneOf: [remote] },
      { not: remote },
      { if: remote },
      { then: remote },
      { else: remote },
      { definitions: { x: { $async: true } } },
      { definitions: { x: { $dynamicRef: "#x" } } },
    ];
    for (const schema of wrappers) {
      expectSchemaError(
        () => compileJsonSchema(schema),
        "UNSUPPORTED_CAPABILITY",
      );
    }
  });

  test("rejects a newer draft", () => {
    expectSchemaError(
      () =>
        compileJsonSchema({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
        }),
      "UNSUPPORTED_CAPABILITY",
    );
  });

  test("rejects a remote or external $ref", () => {
    expectSchemaError(
      () => compileJsonSchema({ $ref: "https://example.com/schema.json" }),
      "UNSUPPORTED_CAPABILITY",
    );
    expectSchemaError(
      () => compileJsonSchema({ $ref: "other.json#/definitions/x" }),
      "UNSUPPORTED_CAPABILITY",
    );
  });

  test("accepts a local $ref", () => {
    const schema = compileJsonSchema({
      type: "object",
      properties: { a: { $ref: "#/definitions/part" } },
      definitions: { part: { type: "string" } },
    });
    expect(schema.validate({ a: "x" }).valid).toBe(true);
    expect(schema.validate({ a: 1 }).valid).toBe(false);
  });

  test("rejects an $async schema", () => {
    expectSchemaError(
      () => compileJsonSchema({ $async: true, type: "object" }),
      "UNSUPPORTED_CAPABILITY",
    );
  });

  test("rejects constructs that fail Ajv strict mode", () => {
    expectSchemaError(
      () => compileJsonSchema({ type: "object", bogusKeyword: true }),
      "UNSUPPORTED_CAPABILITY",
    );
    // Missing an explicit `type` for `properties` is a strict-mode error.
    expectSchemaError(
      () => compileJsonSchema({ properties: { a: { type: "string" } } }),
      "UNSUPPORTED_CAPABILITY",
    );
  });

  test("rejects a non-object schema", () => {
    expectSchemaError(() => compileJsonSchema([]), "INVALID_INPUT");
  });

  test("does not retain the raw Ajv cause for unsupported constructs", () => {
    try {
      compileJsonSchema({ type: "object", bogusKeyword: true });
    } catch (error) {
      expect(error).toBeInstanceOf(JsonSchemaError);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
      expect((error as Error).message).not.toContain("bogusKeyword");
      return;
    }
    throw new Error("expected the schema to be rejected");
  });
});

/* --------------------------------------------------------------------------
 * Structured output validation
 * ------------------------------------------------------------------------ */

describe("validateStructuredOutput", () => {
  test("treats false, 0 and null as present values", () => {
    const boolean = compileJsonSchema({ type: "boolean" });
    const number = compileJsonSchema({ type: "number" });
    const nullable = compileJsonSchema({ type: "null" });

    expect(
      validateStructuredOutput(boolean, { present: true, value: false }),
    ).toMatchObject({ status: "valid", ok: true, value: false });
    expect(
      validateStructuredOutput(number, { present: true, value: 0 }),
    ).toMatchObject({ status: "valid", ok: true, value: 0 });
    expect(
      validateStructuredOutput(nullable, { present: true, value: null }),
    ).toMatchObject({ status: "valid", ok: true, value: null });
  });

  test("does not coerce strings to scalars", () => {
    const boolean = compileJsonSchema({ type: "boolean" });
    expect(
      validateStructuredOutput(boolean, { present: true, value: "false" })
        .status,
    ).toBe("schema-mismatch");
    expect(
      validateStructuredOutput(boolean, { present: true, value: "0" }).status,
    ).toBe("schema-mismatch");
  });

  test("distinguishes missing from non-JSON from schema mismatch", () => {
    const object = compileJsonSchema({ type: "object" });

    expect(validateStructuredOutput(object, { present: false }).status).toBe(
      "missing",
    );
    expect(
      validateStructuredOutput(object, { present: true, value: undefined })
        .status,
    ).toBe("not-json");
    expect(
      validateStructuredOutput(object, { present: true, value: Number.NaN })
        .status,
    ).toBe("not-json");
    expect(
      validateStructuredOutput(object, { present: true, value: 10n }).status,
    ).toBe("not-json");
    expect(
      validateStructuredOutput(object, {
        present: true,
        value: () => undefined,
      }).status,
    ).toBe("not-json");
    expect(
      validateStructuredOutput(object, { present: true, value: {} }).status,
    ).toBe("valid");
    expect(
      validateStructuredOutput(object, { present: true, value: [] }).status,
    ).toBe("schema-mismatch");
    expect(
      validateStructuredOutput(object, { present: true, value: 1 }).status,
    ).toBe("schema-mismatch");
  });

  test("does not extract JSON from natural language", () => {
    const schema = compileJsonSchema({
      type: "object",
      properties: { a: { type: "number" } },
      required: ["a"],
    });
    const result = validateStructuredOutput(schema, {
      present: true,
      value: 'here is the answer {"a":1}',
    });
    expect(result.status).toBe("schema-mismatch");
    expect(result.value).toBeUndefined();
  });

  test("validation errors never echo input values or credentials", () => {
    const schema = compileJsonSchema({
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
      additionalProperties: false,
    });

    const result = schema.validate({
      count: "sk-live-secret-value",
      leaky_secret: "sk-live-secret-value",
    });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sk-live-secret-value");
    expect(serialized).not.toContain("leaky_secret");
    for (const issue of result.errors) {
      expect(typeof issue.path).toBe("string");
      expect(typeof issue.keyword).toBe("string");
      expect(typeof issue.message).toBe("string");
    }
  });

  test("sanitizes data-derived instance path segments", () => {
    const schema = compileJsonSchema({
      type: "object",
      properties: {
        nested: {
          type: "object",
          additionalProperties: { type: "string" },
        },
      },
    });

    const result = schema.validate({ nested: { "sk-live-LEAK": 123 } });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sk-live-LEAK");
    expect(
      result.errors.some((issue) => issue.path.includes("[redacted]")),
    ).toBe(true);
  });

  test("builds the candidate from outcome presence, not truthiness", () => {
    expect(
      structuredOutputCandidate({ ...baseOutcome, structuredOutput: false }),
    ).toEqual({ present: true, value: false });
    expect(structuredOutputCandidate(baseOutcome)).toEqual({ present: false });
  });
});

/* --------------------------------------------------------------------------
 * Loading a schema file
 * ------------------------------------------------------------------------ */

describe("loadJsonSchemaFile", () => {
  test("loads and compiles a valid schema file", async () => {
    const root = makeRoot();
    const file = join(root, "schema.json");
    writeFileSync(
      file,
      JSON.stringify({
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      }),
    );

    const schema = await loadJsonSchemaFile(file);
    expect(schema.validate({ ok: false }).valid).toBe(true);
    expect(schema.validate({ ok: "no" }).valid).toBe(false);
  });

  test("schema read failures do not retain sensitive paths or causes", async () => {
    const secret = "sk-live-SCHEMA-PATH";
    const error = await loadJsonSchemaFile(
      join(makeRoot(), secret, "missing.json"),
    ).then(
      () => {
        throw new Error("expected failure");
      },
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(JsonSchemaError);
    expect((error as Error).cause).toBeUndefined();
    expect(inspect(error)).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
  });

  test("rejects a missing schema file", async () => {
    const root = makeRoot();
    await expect(
      loadJsonSchemaFile(join(root, "does-not-exist.json")),
    ).rejects.toBeInstanceOf(JsonSchemaError);
  });

  test("rejects a schema file that is not valid JSON", async () => {
    const root = makeRoot();
    const file = join(root, "broken.json");
    writeFileSync(file, "{ not json");
    await expect(loadJsonSchemaFile(file)).rejects.toBeInstanceOf(
      JsonSchemaError,
    );
  });

  test("propagates unsupported-schema rejection when loading", async () => {
    const root = makeRoot();
    const file = join(root, "remote.json");
    writeFileSync(file, JSON.stringify({ $ref: "https://example.com/x.json" }));
    await expect(loadJsonSchemaFile(file)).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
    });
  });
});
