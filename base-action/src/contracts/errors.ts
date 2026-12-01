/**
 * Typed failures for the shared, backend-neutral agent contracts.
 *
 * Validation errors are deliberately lossy: a Zod issue code is mapped to a
 * fixed, controlled message and the issue path is sanitized (dynamic record
 * keys are anonymized, secret-looking segments are redacted). The raw Zod
 * error is never attached as `cause`, so serializing the error cannot leak an
 * input value or an unknown field name.
 */
import type { ZodError } from "zod";

/**
 * The subset of the architecture's known error codes that contract validation
 * can raise. Execution codes (protocol, backend, install, ...) belong to the
 * runner and adapters.
 */
export type ContractErrorCode =
  | "INVALID_INPUT"
  | "UNSUPPORTED_POLICY"
  | "UNSUPPORTED_CAPABILITY";

export interface ContractIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export interface ContractErrorOptions {
  readonly issues?: readonly ContractIssue[];
  readonly cause?: unknown;
}

/**
 * Raised when a request, host policy, outcome, event or MCP definition fails
 * runtime validation. `issues` is safe to log and serialize: it contains only
 * sanitized paths and controlled messages, never input values.
 */
export class ContractValidationError extends Error {
  readonly code: ContractErrorCode;
  readonly issues: readonly ContractIssue[];

  constructor(
    code: ContractErrorCode,
    message: string,
    options?: ContractErrorOptions,
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ContractValidationError";
    this.code = code;
    this.issues = options?.issues ?? [];
  }
}

/**
 * Structural guard for a Zod error. Importing the runtime `ZodError` class
 * would couple this module to a specific Zod major; the shape is stable.
 */
export function isZodErrorLike(error: unknown): error is ZodError {
  return (
    typeof error === "object" &&
    error !== null &&
    "issues" in error &&
    Array.isArray((error as { issues?: unknown }).issues) &&
    (error as { name?: unknown }).name === "ZodError"
  );
}

/* --------------------------------------------------------------------------
 * Secret-literal detection shared with the schema layer
 * ------------------------------------------------------------------------ */

const SECRET_PREFIX_PATTERN =
  /^(?:sk-|pk-|pk_|rk_|ghp_|gho_|ghu_|ghs_|github_pat_|xox[abp]-|AKIA|ASIA)/i;
const JWT_PATTERN = /^eyJ[A-Za-z0-9_-]+\./;
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/**
 * Best-effort detection of a credential literal. This is not a general secret
 * scanner: values without a recognized shape can pass.
 */
export function looksLikeSecretLiteral(value: string): boolean {
  return (
    SECRET_PREFIX_PATTERN.test(value) ||
    JWT_PATTERN.test(value) ||
    PRIVATE_KEY_PATTERN.test(value)
  );
}

/* --------------------------------------------------------------------------
 * Controlled issue text and path sanitization
 * ------------------------------------------------------------------------ */

/**
 * Fixed messages keyed by Zod issue code. Never interpolates the issue's
 * message or payload, which is what would leak unknown field names or values.
 */
const CONTROLLED_ISSUE_MESSAGES: Readonly<Record<string, string>> = {
  invalid_type: "has an invalid type",
  invalid_literal: "must equal the required literal value",
  invalid_enum_value: "is not an allowed value",
  invalid_value: "is not an allowed value",
  invalid_union: "does not match any allowed shape",
  invalid_union_discriminator: "has an unrecognized discriminator value",
  invalid_arguments: "has invalid arguments",
  invalid_return_type: "has an invalid return type",
  invalid_date: "is not a valid date",
  invalid_string: "has an invalid format",
  invalid_format: "has an invalid format",
  unrecognized_keys: "contains unsupported field(s)",
  too_small: "is too small",
  too_big: "is too large",
  not_multiple_of: "is not a multiple of the required step",
  not_finite: "must be finite",
  invalid_intersection_types: "cannot satisfy the required intersection",
  invalid_key: "has an invalid key",
  invalid_element: "has an invalid element",
  custom: "violates a contract restriction",
};

function controlledIssueMessage(code: string): string {
  return CONTROLLED_ISSUE_MESSAGES[code] ?? "violates a contract restriction";
}

/**
 * Path segments whose children are user-chosen map keys. The child key is
 * replaced with `[key]` so an env/header/option name cannot leak even when it
 * has a secret-looking shape.
 */
const DYNAMIC_MAP_FIELDS: ReadonlySet<string> = new Set([
  "envRefs",
  "headerRefs",
  "backendOptions",
  "enforcedNativeDenyRules",
]);

const SAFE_SEGMENT_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const SANITIZED_SEGMENT_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "[key]",
  "[redacted]",
  "[empty]",
]);

function sanitizeSegment(segment: string): string {
  if (SANITIZED_SEGMENT_PLACEHOLDERS.has(segment)) {
    return segment;
  }
  if (looksLikeSecretLiteral(segment)) {
    return "[redacted]";
  }
  if (segment.length === 0) {
    return "[empty]";
  }
  if (!SAFE_SEGMENT_PATTERN.test(segment)) {
    return "[key]";
  }
  return segment;
}

/**
 * Returns a path safe to log/serialize: symbol segments become strings,
 * dynamic map keys become `[key]`, and secret-looking segments become
 * `[redacted]`.
 */
export function sanitizeContractPath(
  path: readonly PropertyKey[],
): (string | number)[] {
  const sanitized: (string | number)[] = [];
  let previous: PropertyKey | undefined;

  for (const segment of path) {
    if (typeof segment === "number") {
      sanitized.push(segment);
      previous = segment;
      continue;
    }

    const name = typeof segment === "symbol" ? segment.toString() : segment;
    if (typeof previous === "string" && DYNAMIC_MAP_FIELDS.has(previous)) {
      sanitized.push("[key]");
    } else {
      sanitized.push(sanitizeSegment(name));
    }
    previous = name;
  }

  return sanitized;
}

/**
 * Kept for API compatibility. Prefer `sanitizeContractPath` when the result
 * may be logged.
 */
export function normalizeIssuePath(
  path: readonly PropertyKey[],
): (string | number)[] {
  return path.map((segment) =>
    typeof segment === "symbol" ? segment.toString() : segment,
  );
}

export function formatContractIssues(issues: readonly ContractIssue[]): string {
  return issues
    .map(
      (issue) =>
        `${formatIssuePath(sanitizeContractPath(issue.path))}: ${issue.message}`,
    )
    .join("; ");
}

/**
 * Converts one Zod issue into safe, serializable contract text. Exported so
 * callers that collect issues before throwing (for example backend-option
 * validation) cannot accidentally keep the raw message/path.
 */
export function toContractIssue(issue: {
  readonly code: string;
  readonly path: readonly PropertyKey[];
}): ContractIssue {
  return {
    path: sanitizeContractPath(issue.path),
    message: controlledIssueMessage(issue.code),
  };
}

/**
 * Wraps a Zod error into a `ContractValidationError` using controlled text and
 * sanitized paths. The raw Zod error is intentionally not attached as `cause`.
 */
export function contractErrorFromZod(
  error: ZodError,
  context?: string,
  code: ContractErrorCode = "INVALID_INPUT",
): ContractValidationError {
  const issues: ContractIssue[] = error.issues.map((issue) =>
    toContractIssue({
      code: String(issue.code),
      path: issue.path,
    }),
  );
  const detail = issues
    .map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`)
    .join("; ");
  const message = context === undefined ? detail : `${context}: ${detail}`;

  return new ContractValidationError(
    code,
    message.length > 0 ? message : (context ?? "Invalid contract input"),
    { issues },
  );
}

function formatIssuePath(path: readonly (string | number)[]): string {
  if (path.length === 0) {
    return "<root>";
  }

  let formatted = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      formatted += `[${segment}]`;
    } else {
      formatted += formatted.length === 0 ? segment : `.${segment}`;
    }
  }

  return formatted;
}
