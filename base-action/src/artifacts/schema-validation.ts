/**
 * Fixed, offline JSON Schema validation for backend structured output.
 *
 * The runner compiles an output schema *before* any model request, validates
 * the backend's final structured value against it, and treats a missing or
 * invalid value as failure. This module deliberately does not:
 *
 * - extract JSON from natural-language text (no `match`/`parse` of prose);
 * - hand-roll keyword checks (Ajv owns validation);
 * - resolve remote references or `$async` schemas;
 * - echo input values (or credential literals) in validation errors.
 *
 * Supported dialect is JSON Schema draft-07 (the Ajv 8 default meta-schema).
 * Any other dialect, a remote/external `$ref`, or an `$async` schema is
 * rejected up front rather than silently weakened.
 */
import Ajv from "ajv";
import type { ErrorObject, ValidateFunction } from "ajv";
import { readFile } from "fs/promises";

import {
  hasStructuredOutput,
  jsonValueSchema,
  sanitizeContractPath,
} from "../contracts";
import type { AgentRunOutcome, JsonValue } from "../contracts";

const DRAFT7_SCHEMA_URIS = new Set([
  "http://json-schema.org/draft-07/schema#",
  "http://json-schema.org/draft-07/schema",
  "https://json-schema.org/draft-07/schema#",
  "https://json-schema.org/draft-07/schema",
]);

export type JsonSchemaErrorCode = "INVALID_INPUT" | "UNSUPPORTED_CAPABILITY";

/**
 * Typed failure for schema compilation/loading. The message is a fixed,
 * value-free description so a rejected schema or credential literal cannot
 * leak through a log line.
 */
export class JsonSchemaError extends Error {
  readonly code: JsonSchemaErrorCode;

  constructor(
    code: JsonSchemaErrorCode,
    message: string,
    _options?: { cause?: unknown },
  ) {
    // Underlying errors may contain schema text, credentials or file paths.
    super(message);
    this.name = "JsonSchemaError";
    this.code = code;
  }
}

export interface JsonSchemaValidationIssue {
  /** Instance path (structure only; never the offending value). */
  readonly path: string;
  /** The failed schema keyword, a schema-owned identifier. */
  readonly keyword: string;
  /** Fixed, value-free description of the failure. */
  readonly message: string;
}

export interface JsonSchemaValidationResult {
  readonly valid: boolean;
  readonly errors: readonly JsonSchemaValidationIssue[];
}

export interface CompiledJsonSchema {
  /** The original schema document, for reference/recording. */
  readonly schema: unknown;
  /** Synchronous validation. Never throws for ordinary data. */
  validate(value: unknown): JsonSchemaValidationResult;
}

/** Presence-aware candidate for structured output. */
export interface StructuredOutputCandidate {
  /** `true` when the outcome actually carries a `structuredOutput` key. */
  readonly present: boolean;
  readonly value?: unknown;
}

export type StructuredOutputStatus =
  | "valid"
  | "missing"
  | "not-json"
  | "schema-mismatch";

export interface StructuredOutputValidation {
  readonly status: StructuredOutputStatus;
  readonly ok: boolean;
  /** Only returned when `ok` is `true`. */
  readonly value?: JsonValue;
  readonly errors: readonly JsonSchemaValidationIssue[];
}

/**
 * Compiles a single JSON Schema document with a fixed Ajv configuration.
 *
 * Fails fast (before any model request) when the schema uses an unsupported
 * dialect, a remote `$ref`, `$async`, or a construct Ajv's strict mode rejects.
 */
export function compileJsonSchema(schema: unknown): CompiledJsonSchema {
  assertSupportedSchema(schema);

  let validateFn: ValidateFunction;
  try {
    const ajv = new Ajv({ strict: true, allErrors: true });
    validateFn = ajv.compile(schema as object);
  } catch {
    // Never retain the raw Ajv error as `cause`: Ajv's message embeds schema
    // text (for example an unknown keyword name), which would leak through a
    // log or serialized error.
    throw new JsonSchemaError(
      "UNSUPPORTED_CAPABILITY",
      "schema uses a construct the fixed validator does not support",
    );
  }

  return {
    schema,
    validate(value: unknown): JsonSchemaValidationResult {
      let valid: boolean;
      try {
        // Ajv reports ordinary mismatches as `false` plus `errors`; a throw
        // here means the schema produced an unsupported runtime check.
        valid = validateFn(value);
      } catch {
        return {
          valid: false,
          errors: [
            {
              path: "",
              keyword: "schema",
              message: "schema validation could not be completed",
            },
          ],
        };
      }
      if (valid) {
        return { valid: true, errors: [] };
      }
      return { valid: false, errors: sanitizeAjvErrors(validateFn.errors) };
    },
  };
}

/** Reads, parses and compiles an output schema file. */
export async function loadJsonSchemaFile(
  filePath: string,
): Promise<CompiledJsonSchema> {
  let text: string;
  try {
    text = await readFile(filePath, { encoding: "utf8" });
  } catch (error) {
    throw new JsonSchemaError(
      "INVALID_INPUT",
      "unable to read the output schema file",
      { cause: error },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new JsonSchemaError(
      "INVALID_INPUT",
      "output schema file is not valid JSON",
    );
  }

  return compileJsonSchema(parsed);
}

/**
 * Validates a presence-aware structured-output candidate.
 *
 * - `present: false` is `missing` (never inferred from truthiness).
 * - A value that is not strict JSON is `not-json`.
 * - A JSON value that fails the schema is `schema-mismatch`.
 * - `false`, `0` and `null` are real values and validate normally.
 */
export function validateStructuredOutput(
  schema: CompiledJsonSchema,
  candidate: StructuredOutputCandidate,
): StructuredOutputValidation {
  if (!candidate.present) {
    return { status: "missing", ok: false, errors: [] };
  }

  const json = jsonValueSchema.safeParse(candidate.value);
  if (!json.success) {
    return { status: "not-json", ok: false, errors: [] };
  }

  const result = schema.validate(json.data);
  if (!result.valid) {
    return { status: "schema-mismatch", ok: false, errors: result.errors };
  }

  return { status: "valid", ok: true, value: json.data, errors: [] };
}

/**
 * Builds the candidate from an outcome using key presence, not truthiness, so
 * a persisted `false`, `0` or `null` is still recognized as present.
 */
export function structuredOutputCandidate(
  outcome: AgentRunOutcome,
): StructuredOutputCandidate {
  if (!hasStructuredOutput(outcome)) {
    return { present: false };
  }
  return { present: true, value: outcome.structuredOutput };
}

/* --------------------------------------------------------------------------
 * Internals
 * ------------------------------------------------------------------------ */

function assertSupportedSchema(schema: unknown): void {
  if (!isPlainObject(schema)) {
    throw new JsonSchemaError(
      "INVALID_INPUT",
      "output schema must be a JSON object",
    );
  }

  if (schema.$async === true) {
    throw new JsonSchemaError(
      "UNSUPPORTED_CAPABILITY",
      "$async schemas are not supported",
    );
  }

  const dialect = schema.$schema;
  if (dialect !== undefined) {
    if (typeof dialect !== "string" || !DRAFT7_SCHEMA_URIS.has(dialect)) {
      throw new JsonSchemaError(
        "UNSUPPORTED_CAPABILITY",
        "only JSON Schema draft-07 is supported",
      );
    }
  }

  assertNoRemoteRefs(schema);
}

function assertNoRemoteRefs(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoRemoteRefs(item);
    }
    return;
  }
  if (!isPlainObject(value)) {
    return;
  }

  if (typeof value.$async === "boolean" && value.$async) {
    throw new JsonSchemaError(
      "UNSUPPORTED_CAPABILITY",
      "$async schemas are not supported",
    );
  }
  for (const keyword of ["$recursiveRef", "$dynamicRef"]) {
    if (keyword in value) {
      throw new JsonSchemaError(
        "UNSUPPORTED_CAPABILITY",
        "only draft-07 references are supported",
      );
    }
  }

  const ref = value.$ref;
  if (typeof ref === "string" && !ref.startsWith("#")) {
    throw new JsonSchemaError(
      "UNSUPPORTED_CAPABILITY",
      "remote or external $ref values are not supported",
    );
  }

  // Only schema-valued draft-07 keywords contain subschemas. In particular,
  // enum/const/default/examples are data, even if they contain reserved names.
  for (const keyword of [
    "additionalItems",
    "contains",
    "additionalProperties",
    "propertyNames",
    "not",
    "if",
    "then",
    "else",
  ]) {
    assertNoRemoteRefs(value[keyword]);
  }
  const items = value.items;
  if (Array.isArray(items)) items.forEach(assertNoRemoteRefs);
  else assertNoRemoteRefs(items);
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    const schemas = value[keyword];
    if (Array.isArray(schemas)) schemas.forEach(assertNoRemoteRefs);
  }
  for (const keyword of [
    "properties",
    "patternProperties",
    "definitions",
    "$defs",
  ]) {
    const schemas = value[keyword];
    if (isPlainObject(schemas))
      Object.values(schemas).forEach(assertNoRemoteRefs);
  }
  if (isPlainObject(value.dependencies)) {
    for (const dependency of Object.values(value.dependencies)) {
      if (!Array.isArray(dependency)) assertNoRemoteRefs(dependency);
    }
  }
}

/**
 * Maps Ajv errors to value-free issues. Ajv's `params` may carry data-derived
 * values (for example an `additionalProperty` name), so they are discarded.
 * The `keyword` is a schema-owned identifier, but `instancePath` segments are
 * derived from the *data* (property names / map keys), so each segment is run
 * through the shared path sanitizer before it can reach a log or serialized
 * error.
 */
function sanitizeAjvErrors(
  errors: readonly ErrorObject[] | null | undefined,
): JsonSchemaValidationIssue[] {
  if (!errors) {
    return [];
  }
  return errors.map((error) => ({
    path: sanitizeInstancePath(error.instancePath),
    keyword: error.keyword,
    message: describeKeyword(error.keyword),
  }));
}

/** Sanitizes a JSON Pointer instance path derived from user data. */
function sanitizeInstancePath(instancePath: string): string {
  if (instancePath === "") {
    return "";
  }
  const segments = instancePath
    .split("/")
    .slice(1)
    .map((raw): string | number => {
      const decoded = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      return /^\d+$/.test(decoded) ? Number(decoded) : decoded;
    });
  const sanitized = sanitizeContractPath(segments);
  return `/${sanitized.join("/")}`;
}

function describeKeyword(keyword: string): string {
  switch (keyword) {
    case "type":
      return "value is not of the expected type";
    case "required":
      return "a required property is missing";
    case "additionalProperties":
      return "the object has an unexpected property";
    case "enum":
      return "value is not one of the allowed values";
    case "const":
      return "value does not match the expected constant";
    case "minimum":
    case "maximum":
    case "exclusiveMinimum":
    case "exclusiveMaximum":
    case "multipleOf":
      return "number is outside the allowed range";
    case "minLength":
    case "maxLength":
    case "pattern":
    case "format":
      return "string does not satisfy the constraint";
    case "minItems":
    case "maxItems":
    case "uniqueItems":
    case "contains":
      return "array does not satisfy the constraint";
    case "minProperties":
    case "maxProperties":
    case "propertyNames":
      return "object does not satisfy the constraint";
    case "anyOf":
    case "oneOf":
    case "allOf":
    case "not":
    case "if":
      return "value does not match the required combination";
    default:
      return "value does not satisfy the schema";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
