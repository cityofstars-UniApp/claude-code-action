/**
 * Backend-neutral execution contracts and their runtime schemas.
 *
 * These schemas are the trust boundary for the standalone action: a raw
 * `agent_config` document is parsed into an `AgentRunRequest`, never cast. A
 * `TrustedHostContext` is the opposite direction — the host entry point builds
 * it with `createTrustedHostContext()` (or the async variant for an async
 * evidence verifier), the module records it in a private `WeakSet`, and it is
 * therefore neither deserializable from user configuration nor forgeable with
 * an object spread.
 *
 * JSON Schema constraint values (for `outputSchemaFile`) are intentionally
 * not validated here. The artifact layer owns the fixed Ajv validator.
 */
import { realpath, stat } from "fs/promises";
import { isAbsolute, relative, sep } from "path";
import { z } from "zod";

import {
  BACKEND_CANDIDATES,
  BACKEND_SUPPORT_MATRIX,
} from "../backends/registry";
import type { BackendId, PolicyProfile } from "../backends/registry";
import {
  ContractValidationError,
  contractErrorFromZod,
  formatContractIssues,
  isZodErrorLike,
  looksLikeSecretLiteral,
  toContractIssue,
} from "./errors";
import type { ContractIssue } from "./errors";

/* --------------------------------------------------------------------------
 * Backend and platform vocabulary, derived from the registry so the runtime
 * enums cannot drift from the pinned candidate registry. Types are re-exported
 * from `./index` rather than redeclared.
 * ------------------------------------------------------------------------ */

const BACKEND_IDS = Object.keys(BACKEND_CANDIDATES) as BackendId[];

const POLICY_PROFILES = Array.from(
  new Set(BACKEND_SUPPORT_MATRIX.map((entry) => entry.profile)),
) as PolicyProfile[];

export const backendIdSchema = z.enum(
  BACKEND_IDS as [BackendId, ...BackendId[]],
);

export const policyProfileSchema = z.enum(
  POLICY_PROFILES as [PolicyProfile, ...PolicyProfile[]],
);

export type InstallPolicy = "auto" | "managed" | "preinstalled";
export const installPolicySchema = z.enum(["auto", "managed", "preinstalled"]);

export type ExecutionFormat = "auto" | "legacy-claude" | "normalized-v1";
export const executionFormatSchema = z.enum([
  "auto",
  "legacy-claude",
  "normalized-v1",
]);

export type RunStatus = "success" | "failure" | "cancelled" | "timed_out";
export const runStatusSchema = z.enum([
  "success",
  "failure",
  "cancelled",
  "timed_out",
]);

export type RunPhase =
  | "preflight"
  | "install"
  | "configure"
  | "execute"
  | "finalize";

export const runPhaseSchema = z.enum([
  "preflight",
  "install",
  "configure",
  "execute",
  "finalize",
]);

/**
 * The architecture's known error codes. Contract validation only raises the
 * first three; the rest are for the runner and adapters.
 */
export const RUN_ERROR_CODES = [
  "INVALID_INPUT",
  "AUTH_ERROR",
  "INSTALL_ERROR",
  "UNSUPPORTED_VERSION",
  "UNSUPPORTED_CAPABILITY",
  "UNSUPPORTED_POLICY",
  "PROTOCOL_ERROR",
  "BACKEND_ERROR",
  "SCHEMA_VALIDATION_ERROR",
  "ARTIFACT_WRITE_ERROR",
  "ADAPTER_ERROR",
  "CLEANUP_ERROR",
  "TIMEOUT",
  "CANCELLED",
] as const;

export type RunErrorCode = (typeof RUN_ERROR_CODES)[number];
export const runErrorCodeSchema = z.enum(RUN_ERROR_CODES);

/* --------------------------------------------------------------------------
 * Shared primitives
 * ------------------------------------------------------------------------ */

const NUL = "\u0000";
const FORBIDDEN_IO_CHARACTERS = /[\u0000\n\r]/;
const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const REF_RECORD_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

/**
 * A sensitive CLI option or inline credential assignment. Credentials must be
 * passed through host-granted env/header references, not argv. This is a
 * best-effort guard: it does not claim to detect every possible secret.
 */
const SENSITIVE_OPTION_PATTERN =
  /^-{1,2}(?:api[-_]?key|apikey|token|access[-_]?token|refresh[-_]?token|auth[-_]?token|bearer|password|passwd|pwd|secret|client[-_]?secret|private[-_]?key)(?:=.*)?$/i;
const INLINE_SECRET_ASSIGNMENT_PATTERN =
  /(?:^|[\s;])(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|token|password|passwd|pwd|secret|client[-_]?secret)\s*=\s*\S+/i;
const AUTHORIZATION_BEARER_PATTERN = /authorization\s*:\s*bearer\s+\S+/i;
const EMBEDDED_URL_PATTERN = /https?:\/\/[^\s"']+/i;

function containsEmbeddedSecret(value: string): boolean {
  if (looksLikeSecretLiteral(value)) {
    return true;
  }
  if (SENSITIVE_OPTION_PATTERN.test(value)) {
    return true;
  }
  if (INLINE_SECRET_ASSIGNMENT_PATTERN.test(value)) {
    return true;
  }
  if (AUTHORIZATION_BEARER_PATTERN.test(value)) {
    return true;
  }

  const embeddedUrl = EMBEDDED_URL_PATTERN.exec(value);
  if (embeddedUrl !== null) {
    try {
      const parsed = new URL(embeddedUrl[0]);
      if (parsed.username.length > 0 || parsed.password.length > 0) {
        return true;
      }
    } catch {
      // Not a parseable URL; the other checks still apply.
    }
  }

  return false;
}

const EMBEDDED_SECRET_MESSAGE =
  "must not embed a credential; reference it through host-granted env/header entries instead";

function hasForbiddenIoCharacter(value: string): boolean {
  return FORBIDDEN_IO_CHARACTERS.test(value);
}

/** A non-empty name/token with no NUL, CR or LF. Spaces are allowed. */
const textTokenSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !hasForbiddenIoCharacter(value),
    "must not contain NUL, CR or LF characters",
  );

/** An argv token: empty strings are valid (`node -e ''`); NUL/CR/LF are not. */
const argumentTokenSchema = z
  .string()
  .refine(
    (value) => !hasForbiddenIoCharacter(value),
    "must not contain NUL, CR or LF characters",
  );

/** An MCP stdio command (non-empty) with no embedded credential. */
const mcpCommandSchema = textTokenSchema.refine(
  (value) => !containsEmbeddedSecret(value),
  EMBEDDED_SECRET_MESSAGE,
);

/** An MCP stdio argv token (empty allowed) with no embedded credential. */
const mcpArgumentTokenSchema = argumentTokenSchema.refine(
  (value) => !containsEmbeddedSecret(value),
  EMBEDDED_SECRET_MESSAGE,
);

/**
 * An environment variable or header name. `toolEnvGrants` authorizes names of
 * this shape; it does not authorize credential reference IDs.
 */
const recordKeySchema = z
  .string()
  .min(1)
  .refine(
    (value) => REF_RECORD_KEY_PATTERN.test(value),
    "must be a valid environment variable or header name",
  );

/** Non-empty diagnostic text. Newlines are allowed; NUL is not. */
const messageTextSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes(NUL), "must not contain NUL characters");

/** Event text may be empty (for example an empty assistant block); NUL is not. */
const eventTextSchema = z
  .string()
  .refine((value) => !value.includes(NUL), "must not contain NUL characters");

/** A request-owned path: absolute, non-empty, no NUL/CR/LF. */
export const absolutePathSchema = textTokenSchema.refine(
  (value) => isAbsolute(value),
  "must be an absolute path",
);

export const identifierSchema = z
  .string()
  .min(1)
  .refine(
    (value) => IDENTIFIER_PATTERN.test(value),
    "must be a valid identifier",
  );

/**
 * An internal credential reference ID. It names a value the host resolves at
 * the point of use; it must not be the credential itself.
 */
export const credentialRefIdSchema = z
  .string()
  .min(1)
  .refine(
    (value) => IDENTIFIER_PATTERN.test(value) && !looksLikeSecretLiteral(value),
    "must be an internal credential reference ID, not a secret literal",
  );

const nonNegativeIntegerSchema = z
  .number()
  .refine(
    (value) => Number.isInteger(value) && value >= 0,
    "must be a non-negative integer",
  );

const nonNegativeFiniteNumberSchema = z
  .number()
  .refine(
    (value) => Number.isFinite(value) && value >= 0,
    "must be a finite non-negative number",
  );

const positiveIntegerSchema = z
  .number()
  .refine(
    (value) => Number.isInteger(value) && value > 0,
    "must be a positive integer",
  );

const integerSchema = z
  .number()
  .refine((value) => Number.isInteger(value), "must be an integer");

/* --------------------------------------------------------------------------
 * JSON values (event details / tool input). Recursive and strictly JSON.
 * ------------------------------------------------------------------------ */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().refine(Number.isFinite, "must be a finite number"),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

/* --------------------------------------------------------------------------
 * MCP definitions
 * ------------------------------------------------------------------------ */

export interface StdioMcpTransport {
  readonly type: "stdio";
  readonly command: string;
  readonly argv: readonly string[];
  readonly cwd?: string;
}

export interface HttpMcpTransport {
  readonly type: "http";
  readonly url: string;
}

export type McpTransport = StdioMcpTransport | HttpMcpTransport;

export interface McpServerDefinition {
  readonly id: string;
  readonly required: boolean;
  readonly transport: McpTransport;
  readonly envRefs: Readonly<Record<string, string>>;
  readonly headerRefs?: Readonly<Record<string, string>>;
  readonly toolGrants: readonly string[];
}

const CREDENTIAL_QUERY_KEY_PATTERN =
  /^(?:api[_-]?key|apikey|key|token|access[_-]?token|refresh[_-]?token|auth|authorization|secret|client[_-]?secret|password|passwd|pwd|sig|signature|session|session[_-]?token|credential|credentials|bearer)$/i;

function isValidHttpMcpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return false;
  }

  for (const [key, parameter] of url.searchParams) {
    if (
      CREDENTIAL_QUERY_KEY_PATTERN.test(key) ||
      looksLikeSecretLiteral(parameter)
    ) {
      return false;
    }
  }

  return true;
}

const refRecordSchema = z
  .record(z.string(), credentialRefIdSchema)
  .refine(
    (record) =>
      Object.keys(record).every((key) => REF_RECORD_KEY_PATTERN.test(key)),
    "must use valid environment variable / header reference names",
  );

const stdioMcpTransportSchema = z
  .object({
    type: z.literal("stdio"),
    command: mcpCommandSchema,
    argv: z.array(mcpArgumentTokenSchema),
    cwd: absolutePathSchema.optional(),
  })
  .strict();

const httpMcpTransportSchema = z
  .object({
    type: z.literal("http"),
    url: z
      .string()
      .min(1)
      .refine(
        isValidHttpMcpUrl,
        "must be an http(s) URL without embedded user, password or credential query values",
      ),
  })
  .strict();

export const mcpTransportSchema = z.discriminatedUnion("type", [
  stdioMcpTransportSchema,
  httpMcpTransportSchema,
]);

export const mcpServerDefinitionSchema = z
  .object({
    id: identifierSchema,
    required: z.boolean(),
    transport: mcpTransportSchema,
    envRefs: refRecordSchema,
    headerRefs: refRecordSchema.optional(),
    toolGrants: z.array(textTokenSchema),
  })
  .strict();

export function parseMcpServerDefinition(input: unknown): McpServerDefinition {
  return parseContract(
    mcpServerDefinitionSchema,
    input,
    "Invalid MCP server definition",
  );
}

/* --------------------------------------------------------------------------
 * Execution request
 * ------------------------------------------------------------------------ */

export interface ResumeHandle {
  readonly backend: BackendId;
  readonly id: string;
}

export interface PromptFiles {
  readonly contextFile?: string;
  readonly requestFile: string;
  readonly appendSystemPromptFile?: string;
}

export interface InstallationSpec {
  readonly version?: string;
  readonly executablePath?: string;
  readonly policy: InstallPolicy;
}

export interface RequestPolicy {
  readonly profile: PolicyProfile;
  readonly requiredControls: readonly string[];
}

export interface AgentRunRequest {
  readonly backend: BackendId;
  readonly cwd: string;
  readonly prompt: PromptFiles;
  readonly installation: InstallationSpec;
  readonly model?: string;
  readonly argv: readonly string[];
  readonly timeoutSeconds?: number;
  readonly resume?: ResumeHandle;
  readonly outputSchemaFile?: string;
  readonly executionFormat: ExecutionFormat;
  readonly captureNativeOutput: boolean;
  readonly policy: RequestPolicy;
  readonly mcpServers?: readonly McpServerDefinition[];
  readonly backendOptions: Readonly<Record<string, unknown>>;
}

export const resumeHandleSchema = z
  .object({
    backend: backendIdSchema,
    id: textTokenSchema,
  })
  .strict();

export const claudeBackendOptionsSchema = z.object({}).strict();

/**
 * Smallest verified Codex option set. Unsupported or unknown keys are
 * rejected; future adapter fields are added here explicitly so the extension
 * point stays typed and auditable.
 */
export const codexBackendOptionsSchema = z
  .object({
    sandbox: z
      .enum(["read-only", "workspace-write", "danger-full-access"])
      .optional(),
    approval: z
      .enum(["never", "on-request", "on-failure", "untrusted"])
      .optional(),
  })
  .strict();

/**
 * No CodeBuddy native option is verified for the neutral contract yet, so the
 * minimal supported set is the empty object. Unknown keys are rejected rather
 * than forwarded by guesswork.
 */
export const codebuddyBackendOptionsSchema = z.object({}).strict();

export const agentRunRequestSchema = z
  .object({
    backend: backendIdSchema,
    cwd: absolutePathSchema,
    prompt: z
      .object({
        contextFile: absolutePathSchema.optional(),
        requestFile: absolutePathSchema,
        appendSystemPromptFile: absolutePathSchema.optional(),
      })
      .strict(),
    installation: z
      .object({
        version: textTokenSchema.optional(),
        executablePath: absolutePathSchema.optional(),
        policy: installPolicySchema,
      })
      .strict(),
    model: textTokenSchema.optional(),
    argv: z.array(argumentTokenSchema),
    timeoutSeconds: positiveIntegerSchema.optional(),
    resume: resumeHandleSchema.optional(),
    outputSchemaFile: absolutePathSchema.optional(),
    executionFormat: executionFormatSchema,
    captureNativeOutput: z.boolean(),
    policy: z
      .object({
        profile: policyProfileSchema,
        requiredControls: z.array(identifierSchema),
      })
      .strict(),
    mcpServers: z.array(mcpServerDefinitionSchema).optional(),
    backendOptions: z.record(z.string(), z.unknown()),
  })
  .strict();

/**
 * Parses a raw request document into an `AgentRunRequest` and enforces the
 * cross-field rules the structural schema cannot express: resume backend
 * match, unique MCP server IDs, and per-backend `backendOptions` support.
 */
export function parseAgentRunRequest(input: unknown): AgentRunRequest {
  const request = parseContract(
    agentRunRequestSchema,
    input,
    "Invalid agent run request",
  );

  assertResumeMatchesBackend(request);
  assertUniqueMcpServerIds(request);
  assertBackendOptions(request.backend, request.backendOptions);

  return request;
}

/**
 * Validates and returns a single backend's options. Unknown backends and
 * unsupported option keys are rejected; there is deliberately no passthrough.
 */
export function parseBackendOptions(
  backend: BackendId,
  input: unknown,
): Readonly<Record<string, unknown>> {
  const options = parseContract(
    z.record(z.string(), z.unknown()),
    input,
    "Invalid backendOptions",
  );
  assertBackendOptions(backend, options);
  return options;
}

function assertResumeMatchesBackend(request: {
  readonly backend: BackendId;
  readonly resume?: ResumeHandle;
}): void {
  if (
    request.resume !== undefined &&
    request.resume.backend !== request.backend
  ) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "resume.backend must match request.backend",
    );
  }
}

function assertUniqueMcpServerIds(request: {
  readonly mcpServers?: readonly McpServerDefinition[];
}): void {
  const seen = new Set<string>();
  for (const [index, server] of (request.mcpServers ?? []).entries()) {
    if (seen.has(server.id)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        `mcpServers[${index}] duplicates an earlier MCP server id`,
      );
    }
    seen.add(server.id);
  }
}

function assertBackendOptions(
  backend: BackendId,
  options: Readonly<Record<string, unknown>>,
): void {
  const issues = backendOptionsIssues(backend, options);
  if (issues.length > 0) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      `Invalid backendOptions: ${formatContractIssues(issues)}`,
      { issues },
    );
  }
}

function backendOptionsIssues(
  backend: BackendId,
  input: unknown,
): ContractIssue[] {
  switch (backend) {
    case "claude":
      return zodIssues(claudeBackendOptionsSchema.safeParse(input));
    case "codex":
      return zodIssues(codexBackendOptionsSchema.safeParse(input));
    case "codebuddy":
      return zodIssues(codebuddyBackendOptionsSchema.safeParse(input));
    case "fake":
      return [];
    default:
      throw new ContractValidationError("INVALID_INPUT", "Unknown backend");
  }
}

/* --------------------------------------------------------------------------
 * Backend execution result and runner outcome
 * ------------------------------------------------------------------------ */

export interface RunError {
  readonly code: RunErrorCode;
  readonly message: string;
}

export interface CleanupError {
  readonly code: "CLEANUP_ERROR";
  readonly message: string;
  readonly critical: boolean;
}

export interface BackendExecutionResult {
  readonly status: RunStatus;
  readonly session?: ResumeHandle;
  readonly finalText?: string;
  readonly structuredOutput?: unknown;
  readonly exitCode?: number;
  readonly error?: RunError;
}

export interface RunArtifacts {
  readonly resultFile?: string;
  readonly eventsFile?: string;
  readonly legacyExecutionFile?: string;
  readonly nativeFile?: string;
}

export interface AgentRunOutcome {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly backend: BackendId;
  readonly backendVersion?: string;
  readonly sdkPackage?: string;
  readonly sdkVersion?: string;
  readonly status: RunStatus;
  readonly conclusion: "success" | "failure";
  readonly phase: RunPhase;
  readonly session?: ResumeHandle;
  readonly finalText?: string;
  readonly structuredOutput?: unknown;
  readonly durationMs: number;
  readonly exitCode?: number;
  readonly error?: RunError;
  readonly cleanupErrors?: readonly CleanupError[];
  readonly warnings?: readonly string[];
  readonly artifacts: RunArtifacts;
}

export const runErrorSchema = z
  .object({
    code: runErrorCodeSchema,
    message: messageTextSchema,
  })
  .strict();

export const cleanupErrorSchema = z
  .object({
    code: z.literal("CLEANUP_ERROR"),
    message: messageTextSchema,
    critical: z.boolean(),
  })
  .strict();

export const runArtifactsSchema = z
  .object({
    resultFile: absolutePathSchema.optional(),
    eventsFile: absolutePathSchema.optional(),
    legacyExecutionFile: absolutePathSchema.optional(),
    nativeFile: absolutePathSchema.optional(),
  })
  .strict();

export const backendExecutionResultSchema = z
  .object({
    status: runStatusSchema,
    session: resumeHandleSchema.optional(),
    finalText: eventTextSchema.optional(),
    structuredOutput: z.unknown().optional(),
    exitCode: integerSchema.optional(),
    error: runErrorSchema.optional(),
  })
  .strict();

export const agentRunOutcomeSchema = z
  .object({
    schemaVersion: z.literal(1),
    runId: textTokenSchema,
    backend: backendIdSchema,
    backendVersion: textTokenSchema.optional(),
    sdkPackage: textTokenSchema.optional(),
    sdkVersion: textTokenSchema.optional(),
    status: runStatusSchema,
    conclusion: z.enum(["success", "failure"]),
    phase: runPhaseSchema,
    session: resumeHandleSchema.optional(),
    finalText: eventTextSchema.optional(),
    // `unknown` preserves `false`, `0` and `null` by presence. Do not replace
    // this with a truthiness check anywhere downstream.
    structuredOutput: z.unknown().optional(),
    durationMs: nonNegativeIntegerSchema,
    exitCode: integerSchema.optional(),
    error: runErrorSchema.optional(),
    cleanupErrors: z.array(cleanupErrorSchema).optional(),
    warnings: z.array(messageTextSchema).optional(),
    artifacts: runArtifactsSchema,
  })
  .strict();

export function parseAgentRunOutcome(input: unknown): AgentRunOutcome {
  const outcome = parseContract(
    agentRunOutcomeSchema,
    input,
    "Invalid agent run outcome",
  );

  const expectedConclusion =
    outcome.status === "success" ? "success" : "failure";
  if (outcome.conclusion !== expectedConclusion) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      `outcome.conclusion must be ${expectedConclusion} for status ${outcome.status}`,
    );
  }
  if (
    outcome.session !== undefined &&
    outcome.session.backend !== outcome.backend
  ) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "outcome.session.backend must match outcome.backend",
    );
  }

  return outcome;
}

/**
 * Presence check for `structuredOutput`. `false`, `0` and `null` are real
 * values and must not be treated as missing.
 */
export function hasStructuredOutput(outcome: AgentRunOutcome): boolean {
  return Object.prototype.hasOwnProperty.call(outcome, "structuredOutput");
}

/* --------------------------------------------------------------------------
 * Backend adapter interfaces
 * ------------------------------------------------------------------------ */

export interface BackendDescriptor {
  readonly id: BackendId;
  readonly version: string;
  readonly sdkPackage?: string;
  readonly sdkVersion?: string;
  readonly platform: "linux" | "win32";
  readonly architecture: string;
  readonly capabilities: ReadonlySet<string>;
}

export interface BackendCleanupOptions {
  readonly critical: boolean;
  readonly timeoutMs: number;
}

export interface BackendContext {
  readonly runId: string;
  readonly runDir: string;
  readonly signal: AbortSignal;
  readonly host: TrustedHostContext;
  readonly registerCleanup: (
    cleanup: () => void | Promise<void>,
    options: BackendCleanupOptions,
  ) => void;
}

export interface PreparedBackend {
  readonly descriptor: BackendDescriptor;
  readonly execute: (
    emit: (event: BackendEvent) => Promise<void>,
  ) => Promise<BackendExecutionResult>;
}

export interface AgentBackend {
  readonly id: BackendId;
  readonly prepare: (
    request: AgentRunRequest,
    context: BackendContext,
  ) => Promise<PreparedBackend>;
}

export type RunAgent = (
  request: AgentRunRequest,
  options: RunAgentOptions,
) => Promise<AgentRunOutcome>;

/* --------------------------------------------------------------------------
 * Normalized events emitted by adapters
 *
 * `run.started` and `run.finished` are runner-owned (see
 * `RUNNER_OWNED_EVENT_KINDS`); they are deliberately absent from this union so
 * an adapter cannot type-check a call that emits them.
 * ------------------------------------------------------------------------ */

export interface SessionStartedEventData {
  readonly session: ResumeHandle;
}

export interface MessageEventData {
  readonly role: "assistant" | "user";
  readonly text: string;
  readonly nativeId?: string;
}

export interface ToolStartedEventData {
  readonly tool: string;
  readonly nativeId?: string;
  readonly serverId?: string;
  readonly input?: JsonValue;
}

export interface ToolFinishedEventData {
  readonly tool: string;
  readonly nativeId?: string;
  readonly serverId?: string;
  readonly status: "success" | "failure" | "unknown";
  readonly exitCode?: number;
  readonly error?: string;
}

export interface FileChangedEventData {
  readonly path: string;
  readonly change: "created" | "modified" | "deleted" | "unknown";
}

export interface UsageUpdatedEventData {
  readonly scope: "turn" | "session" | "task";
  readonly mode: "snapshot" | "delta";
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly totalTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly costUsd?: number | null;
  readonly credits?: number | null;
  readonly nativeRef?: string;
}

export interface DiagnosticEventData {
  readonly severity: "info" | "warning" | "error";
  readonly code: string;
  readonly message: string;
  readonly nativeKind?: string;
  readonly details?: JsonValue;
}

export type BackendEvent =
  | { readonly kind: "session.started"; readonly data: SessionStartedEventData }
  | { readonly kind: "message"; readonly data: MessageEventData }
  | { readonly kind: "tool.started"; readonly data: ToolStartedEventData }
  | { readonly kind: "tool.finished"; readonly data: ToolFinishedEventData }
  | { readonly kind: "file.changed"; readonly data: FileChangedEventData }
  | { readonly kind: "usage.updated"; readonly data: UsageUpdatedEventData }
  | { readonly kind: "diagnostic"; readonly data: DiagnosticEventData };

export const RUNNER_OWNED_EVENT_KINDS = [
  "run.started",
  "run.finished",
] as const;

export type RunnerOwnedEventKind = (typeof RUNNER_OWNED_EVENT_KINDS)[number];

export function isRunnerOwnedEventKind(
  kind: string,
): kind is RunnerOwnedEventKind {
  return (RUNNER_OWNED_EVENT_KINDS as readonly string[]).includes(kind);
}

const USAGE_METRIC_KEYS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
  "credits",
] as const;

export const usageUpdatedDataSchema = z
  .object({
    scope: z.enum(["turn", "session", "task"]),
    mode: z.enum(["snapshot", "delta"]),
    inputTokens: nonNegativeIntegerSchema.nullable().optional(),
    outputTokens: nonNegativeIntegerSchema.nullable().optional(),
    totalTokens: nonNegativeIntegerSchema.nullable().optional(),
    cacheReadTokens: nonNegativeIntegerSchema.nullable().optional(),
    cacheWriteTokens: nonNegativeIntegerSchema.nullable().optional(),
    costUsd: nonNegativeFiniteNumberSchema.nullable().optional(),
    credits: nonNegativeFiniteNumberSchema.nullable().optional(),
    nativeRef: textTokenSchema.optional(),
  })
  .strict()
  .refine(
    (usage) => USAGE_METRIC_KEYS.some((key) => usage[key] !== undefined),
    "must report at least one usage metric (a null value counts as present)",
  );

const sessionStartedEventSchema = z
  .object({
    kind: z.literal("session.started"),
    data: z.object({ session: resumeHandleSchema }).strict(),
  })
  .strict();

const messageEventSchema = z
  .object({
    kind: z.literal("message"),
    data: z
      .object({
        role: z.enum(["assistant", "user"]),
        text: eventTextSchema,
        nativeId: textTokenSchema.optional(),
      })
      .strict(),
  })
  .strict();

const toolStartedEventSchema = z
  .object({
    kind: z.literal("tool.started"),
    data: z
      .object({
        tool: textTokenSchema,
        nativeId: textTokenSchema.optional(),
        serverId: identifierSchema.optional(),
        input: jsonValueSchema.optional(),
      })
      .strict(),
  })
  .strict();

const toolFinishedEventSchema = z
  .object({
    kind: z.literal("tool.finished"),
    data: z
      .object({
        tool: textTokenSchema,
        nativeId: textTokenSchema.optional(),
        serverId: identifierSchema.optional(),
        status: z.enum(["success", "failure", "unknown"]),
        exitCode: integerSchema.optional(),
        error: messageTextSchema.optional(),
      })
      .strict(),
  })
  .strict();

const fileChangedEventSchema = z
  .object({
    kind: z.literal("file.changed"),
    data: z
      .object({
        path: textTokenSchema,
        change: z.enum(["created", "modified", "deleted", "unknown"]),
      })
      .strict(),
  })
  .strict();

const usageUpdatedEventSchema = z
  .object({
    kind: z.literal("usage.updated"),
    data: usageUpdatedDataSchema,
  })
  .strict();

const diagnosticEventSchema = z
  .object({
    kind: z.literal("diagnostic"),
    data: z
      .object({
        severity: z.enum(["info", "warning", "error"]),
        code: identifierSchema,
        message: messageTextSchema,
        nativeKind: textTokenSchema.optional(),
        details: jsonValueSchema.optional(),
      })
      .strict(),
  })
  .strict();

export const backendEventSchema = z.discriminatedUnion("kind", [
  sessionStartedEventSchema,
  messageEventSchema,
  toolStartedEventSchema,
  toolFinishedEventSchema,
  fileChangedEventSchema,
  usageUpdatedEventSchema,
  diagnosticEventSchema,
]);

export function parseBackendEvent(input: unknown): BackendEvent {
  return parseContract(backendEventSchema, input, "Invalid backend event");
}

/* --------------------------------------------------------------------------
 * Trusted host policy
 * ------------------------------------------------------------------------ */

export interface VerifiedExternalControl {
  readonly id: string;
  readonly controls: readonly string[];
  readonly verifier: string;
  readonly evidenceRef: string;
  readonly expiresAt: string;
}

export interface TrustedHostPolicy {
  readonly target: "linux-remote" | "windows-local";
  readonly approvedWorkspaceRoots: readonly string[];
  readonly approvedTempRoots: readonly string[];
  readonly stateJournalRoot?: string;
  readonly requiredControls: readonly string[];
  readonly enforcedNativeDenyRules: Partial<
    Record<BackendId, readonly string[]>
  >;
  readonly protectedMcpServerIds: readonly string[];
  readonly trustedConfigPaths: readonly string[];
  readonly toolEnvGrants: readonly string[];
  readonly verifiedExternalControls: readonly VerifiedExternalControl[];
}

/**
 * Host-build-only authorization for internal credential reference IDs.
 *
 * DELTA from docs/history/2026-12-01-multi-cli-architecture/MULTI_CLI_ARCHITECTURE.md §4: `TrustedHostPolicy.toolEnvGrants`
 * authorizes environment variable *names*, and the architecture defines no
 * serializable field for internal credential ref IDs. This contract adds
 * `credentialGrants` as a host-build option (and a non-serializable Map on the
 * trusted context) so env and header references are authorized independently:
 * - env refs need both the env name in `toolEnvGrants` and a grant whose
 *   `envNames` includes that name;
 * - header refs need a grant whose `headerNames` includes the header name;
 *   they never inherit env authorization.
 */
export interface CredentialGrant {
  readonly ref: string;
  readonly envNames?: readonly string[];
  readonly headerNames?: readonly string[];
}

export interface CredentialGrantEntry {
  readonly envNames: ReadonlySet<string>;
  readonly headerNames: ReadonlySet<string>;
}

/** Private, immutable authorization data used by validation. */
interface StoredCredentialGrant {
  readonly ref: string;
  readonly envNames: readonly string[];
  readonly headerNames: readonly string[];
}

/** Private record of the external evidence the verifier actually approved. */
interface VerifiedExternalControlState {
  readonly records: readonly VerifiedExternalControl[];
  readonly controls: readonly string[];
}

/**
 * Authenticates one external-control evidence record. Returning a promise is
 * supported only by `createTrustedHostContextAsync()`.
 */
export type ExternalControlVerifier = (
  control: VerifiedExternalControl,
) => boolean | Promise<boolean>;

export interface CreateTrustedHostContextOptions {
  /**
   * Required when the policy carries `verifiedExternalControls`. A record is
   * trusted only after this callback returns true; the `verifier` and
   * `evidenceRef` strings alone are not evidence.
   */
  readonly verifyExternalControl?: ExternalControlVerifier;
  /** Host-authorized ref -> env/header names. Defaults to no grants. */
  readonly credentialGrants?: readonly CredentialGrant[];
}

/**
 * A host context authorized by the host entry point. Membership in a
 * module-private `WeakSet` is the trust check, so an object spread or a
 * deserialized copy is not trusted even when its fields look right.
 */
export interface TrustedHostContext {
  readonly policy: TrustedHostPolicy;
  readonly mcpServers: readonly McpServerDefinition[];
  /**
   * Read-only, non-serializable view of the credential-ref authorization.
   * The authoritative copy lives in a module-private WeakMap; the view has no
   * mutators, so a caller cannot widen its own env/header authorization.
   */
  readonly credentialGrants: ReadonlyMap<string, CredentialGrantEntry>;
}

const TRUSTED_HOST_CONTEXTS = new WeakSet<object>();
const HOST_CREDENTIAL_GRANTS = new WeakMap<
  object,
  ReadonlyMap<string, StoredCredentialGrant>
>();
const HOST_VERIFIED_EXTERNAL_CONTROLS = new WeakMap<
  object,
  VerifiedExternalControlState
>();

export interface RunAgentOptions {
  readonly signal?: AbortSignal;
  readonly host: TrustedHostContext;
  /**
   * Host-only inline prompt text. It stays in memory: the runner writes it to a
   * private file inside the run's own artifact directory and replaces
   * `request.prompt.requestFile` with that path before validation. The text is
   * never recorded in an artifact, event or the final outcome.
   */
  readonly inlinePrompt?: string;
}

export const verifiedExternalControlSchema = z
  .object({
    id: identifierSchema,
    controls: z.array(identifierSchema).min(1),
    verifier: textTokenSchema,
    evidenceRef: textTokenSchema,
    expiresAt: z
      .string()
      .min(1)
      .refine(
        (value) => Number.isFinite(Date.parse(value)),
        "must be an ISO-8601 timestamp",
      ),
  })
  .strict();

const denyRuleSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => !hasForbiddenIoCharacter(value),
    "must not contain NUL, CR or LF characters",
  );

const trustedHostPolicyShape = {
  target: z.enum(["linux-remote", "windows-local"]),
  approvedWorkspaceRoots: z.array(absolutePathSchema).min(1),
  approvedTempRoots: z.array(absolutePathSchema).min(1),
  stateJournalRoot: absolutePathSchema.optional(),
  requiredControls: z.array(identifierSchema),
  enforcedNativeDenyRules: z.record(z.string(), z.array(denyRuleSchema)),
  protectedMcpServerIds: z.array(identifierSchema),
  trustedConfigPaths: z.array(absolutePathSchema),
  toolEnvGrants: z.array(recordKeySchema),
  verifiedExternalControls: z.array(verifiedExternalControlSchema),
};

export const trustedHostPolicySchema = z
  .object(trustedHostPolicyShape)
  .strict();

/**
 * Shape of the operator-managed `AGENT_HOST_POLICY_FILE`. `schemaVersion` is a
 * file-format concern and is stripped before the trusted policy is built.
 */
export const hostPolicyFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    ...trustedHostPolicyShape,
  })
  .strict();

/**
 * Validates a trusted host policy object. This is not how untrusted user
 * configuration is read: the host entry point reads the operator file,
 * validates `schemaVersion` with `parseHostPolicyFile()`, and then builds the
 * context with `createTrustedHostContext()`.
 */
export function parseTrustedHostPolicy(input: unknown): TrustedHostPolicy {
  const parsed = parseContract(
    trustedHostPolicySchema,
    input,
    "Invalid trusted host policy",
  );

  const enforcedNativeDenyRules: Partial<Record<BackendId, readonly string[]>> =
    {};
  for (const [backend, denyRules] of Object.entries(
    parsed.enforcedNativeDenyRules,
  )) {
    if (!isBackendId(backend)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "enforcedNativeDenyRules contains an unknown backend",
      );
    }
    enforcedNativeDenyRules[backend] = denyRules;
  }

  assertUnique(parsed.approvedWorkspaceRoots, "approvedWorkspaceRoots");
  assertUnique(parsed.approvedTempRoots, "approvedTempRoots");
  assertUnique(parsed.protectedMcpServerIds, "protectedMcpServerIds");
  assertUnique(
    parsed.verifiedExternalControls.map((control) => control.id),
    "verifiedExternalControls ids",
  );

  return {
    target: parsed.target,
    approvedWorkspaceRoots: parsed.approvedWorkspaceRoots,
    approvedTempRoots: parsed.approvedTempRoots,
    stateJournalRoot: parsed.stateJournalRoot,
    requiredControls: parsed.requiredControls,
    enforcedNativeDenyRules,
    protectedMcpServerIds: parsed.protectedMcpServerIds,
    trustedConfigPaths: parsed.trustedConfigPaths,
    toolEnvGrants: parsed.toolEnvGrants,
    verifiedExternalControls: parsed.verifiedExternalControls,
  };
}

export function parseHostPolicyFile(input: unknown): TrustedHostPolicy {
  const parsed = parseContract(
    hostPolicyFileSchema,
    input,
    "Invalid host policy file",
  );

  return parseTrustedHostPolicy({
    target: parsed.target,
    approvedWorkspaceRoots: parsed.approvedWorkspaceRoots,
    approvedTempRoots: parsed.approvedTempRoots,
    stateJournalRoot: parsed.stateJournalRoot,
    requiredControls: parsed.requiredControls,
    enforcedNativeDenyRules: parsed.enforcedNativeDenyRules,
    protectedMcpServerIds: parsed.protectedMcpServerIds,
    trustedConfigPaths: parsed.trustedConfigPaths,
    toolEnvGrants: parsed.toolEnvGrants,
    verifiedExternalControls: parsed.verifiedExternalControls,
  });
}

/**
 * Builds a trusted host context and verifies any external-control evidence
 * synchronously. A policy that carries evidence but no
 * `verifyExternalControl` callback is rejected: the `verifier` and
 * `evidenceRef` strings alone are not proof.
 *
 * The policy and MCP servers are deep-cloned and deep-frozen, so mutating the
 * caller's input afterwards cannot change the context. Use
 * `createTrustedHostContextAsync()` for an async verifier.
 */
export function createTrustedHostContext(
  policy: TrustedHostPolicy,
  mcpServers: readonly McpServerDefinition[] = [],
  options: CreateTrustedHostContextOptions = {},
): TrustedHostContext {
  const data = prepareHostContextData(policy, mcpServers);
  const credentialGrants = buildCredentialGrants(options.credentialGrants);
  verifyExternalControlsSync(
    data.policy.verifiedExternalControls,
    options.verifyExternalControl,
  );
  return registerTrustedHostContext(
    data,
    credentialGrants,
    verifiedExternalControlState(data.policy),
  );
}

/**
 * Async variant that accepts a sync or async `verifyExternalControl`
 * callback. Everything else is identical to `createTrustedHostContext()`.
 */
export async function createTrustedHostContextAsync(
  policy: TrustedHostPolicy,
  mcpServers: readonly McpServerDefinition[] = [],
  options: CreateTrustedHostContextOptions = {},
): Promise<TrustedHostContext> {
  const data = prepareHostContextData(policy, mcpServers);
  const credentialGrants = buildCredentialGrants(options.credentialGrants);
  await verifyExternalControlsAsync(
    data.policy.verifiedExternalControls,
    options.verifyExternalControl,
  );
  return registerTrustedHostContext(
    data,
    credentialGrants,
    verifiedExternalControlState(data.policy),
  );
}

export function isTrustedHostContext(
  value: unknown,
): value is TrustedHostContext {
  return (
    typeof value === "object" &&
    value !== null &&
    TRUSTED_HOST_CONTEXTS.has(value)
  );
}

interface HostContextData {
  readonly policy: TrustedHostPolicy;
  readonly mcpServers: readonly McpServerDefinition[];
}

function prepareHostContextData(
  policy: TrustedHostPolicy,
  mcpServers: readonly McpServerDefinition[],
): HostContextData {
  const validatedPolicy = parseTrustedHostPolicy(policy);
  const validatedServers = mcpServers.map((server, index) =>
    parseContract(
      mcpServerDefinitionSchema,
      server,
      `Invalid host MCP server at index ${index}`,
    ),
  );
  assertUnique(
    validatedServers.map((server) => server.id),
    "host.mcpServers",
  );

  return {
    policy: deepFreezeClone(validatedPolicy),
    mcpServers: deepFreezeClone(validatedServers),
  };
}

function registerTrustedHostContext(
  data: HostContextData,
  credentialGrants: BuiltCredentialGrants,
  verifiedExternalControls: VerifiedExternalControlState,
): TrustedHostContext {
  const context: TrustedHostContext = Object.freeze({
    policy: data.policy,
    mcpServers: data.mcpServers,
    credentialGrants: credentialGrants.view,
  });
  // The authoritative copies never leave this module; validation reads them
  // through the private WeakMaps rather than the public read-only view.
  HOST_CREDENTIAL_GRANTS.set(context, credentialGrants.stored);
  HOST_VERIFIED_EXTERNAL_CONTROLS.set(context, verifiedExternalControls);
  TRUSTED_HOST_CONTEXTS.add(context);
  return context;
}

function verifiedExternalControlState(
  policy: TrustedHostPolicy,
): VerifiedExternalControlState {
  return Object.freeze({
    records: policy.verifiedExternalControls,
    controls: Object.freeze(
      policy.verifiedExternalControls.flatMap((control) => control.controls),
    ),
  });
}

function getHostCredentialGrants(
  host: TrustedHostContext,
): ReadonlyMap<string, StoredCredentialGrant> {
  const grants = HOST_CREDENTIAL_GRANTS.get(host);
  if (grants === undefined) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "host credential grants are not registered",
    );
  }
  return grants;
}

function getHostVerifiedExternalControls(
  host: TrustedHostContext,
): VerifiedExternalControlState {
  const state = HOST_VERIFIED_EXTERNAL_CONTROLS.get(host);
  if (state === undefined) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "host external control state is not registered",
    );
  }
  return state;
}

function verifyExternalControlsSync(
  controls: readonly VerifiedExternalControl[],
  verifier: ExternalControlVerifier | undefined,
): void {
  for (const control of controls) {
    if (verifier === undefined) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "external control evidence requires a verifier callback",
      );
    }
    let result;
    let asynchronous = false;
    try {
      result = verifier(control);
      asynchronous = isThenable(result);
      if (asynchronous) {
        // The callback has already started. Observe rejection even though the
        // synchronous factory cannot accept its eventual verification result.
        void Promise.resolve(result).catch(() => {});
      }
    } catch {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "external control evidence verification failed",
      );
    }
    if (asynchronous) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "verifyExternalControl returned a promise; use createTrustedHostContextAsync()",
      );
    }
    if (result !== true) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "external control evidence was not verified",
      );
    }
  }
}

async function verifyExternalControlsAsync(
  controls: readonly VerifiedExternalControl[],
  verifier: ExternalControlVerifier | undefined,
): Promise<void> {
  for (const control of controls) {
    if (verifier === undefined) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "external control evidence requires a verifier callback",
      );
    }
    let result;
    try {
      result = await verifier(control);
    } catch {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "external control evidence verification failed",
      );
    }
    if (result !== true) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "external control evidence was not verified",
      );
    }
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/* --------------------------------------------------------------------------
 * Host-dependent request validation (filesystem + policy)
 * ------------------------------------------------------------------------ */

export interface ResolvedRequestPaths {
  readonly cwd: string;
  readonly requestFile: string;
  readonly contextFile?: string;
  readonly appendSystemPromptFile?: string;
  readonly outputSchemaFile?: string;
  readonly executablePath?: string;
}

export interface ValidatedRunRequest {
  readonly request: AgentRunRequest;
  readonly paths: ResolvedRequestPaths;
}

export interface ValidateRunRequestOptions {
  /** Override "now" (epoch ms) for deterministic external-evidence tests. */
  readonly now?: number;
}

/**
 * Resolves every request-owned path to its real path and checks it against the
 * host-approved roots. Exported separately so an adapter can re-check a
 * resolved request without re-running policy validation.
 */
export async function resolveRequestPaths(
  request: AgentRunRequest,
  policy: TrustedHostPolicy,
): Promise<ResolvedRequestPaths> {
  const workspaceRoots = await canonicalRoots(
    policy.approvedWorkspaceRoots,
    "approvedWorkspaceRoots",
  );
  const tempRoots = await canonicalRoots(
    policy.approvedTempRoots,
    "approvedTempRoots",
  );
  const fileRoots = [...workspaceRoots, ...tempRoots];

  const cwd = await canonicalDirectory(request.cwd, "cwd");
  assertWithin(cwd, workspaceRoots, "cwd");

  const requestFile = await canonicalFile(
    request.prompt.requestFile,
    "prompt.requestFile",
  );
  assertWithin(requestFile, fileRoots, "prompt.requestFile");

  const contextFile = await resolveOptionalFile(
    request.prompt.contextFile,
    "prompt.contextFile",
    fileRoots,
  );
  const appendSystemPromptFile = await resolveOptionalFile(
    request.prompt.appendSystemPromptFile,
    "prompt.appendSystemPromptFile",
    fileRoots,
  );
  const outputSchemaFile = await resolveOptionalFile(
    request.outputSchemaFile,
    "outputSchemaFile",
    fileRoots,
  );
  const executablePath = await resolveOptionalFile(
    request.installation.executablePath,
    "installation.executablePath",
    undefined,
  );

  for (const [index, server] of (request.mcpServers ?? []).entries()) {
    if (
      server.transport.type === "stdio" &&
      server.transport.cwd !== undefined
    ) {
      const serverCwd = await canonicalDirectory(
        server.transport.cwd,
        `mcpServers[${index}].transport.cwd`,
      );
      assertWithin(serverCwd, fileRoots, `mcpServers[${index}].transport.cwd`);
    }
  }

  return {
    cwd,
    requestFile,
    contextFile,
    appendSystemPromptFile,
    outputSchemaFile,
    executablePath,
  };
}

/**
 * The dedicated host-aware validation step. It must be called before a backend
 * runs because it checks things the request cannot attest to itself:
 * - the host context is a registered, trusted context, not a copy;
 * - prompt/schema files exist, resolve, and stay inside approved roots;
 * - user MCP definitions do not override protected or host-provided servers and
 *   only reference host-granted credentials;
 * - verified external control evidence is unexpired and, for `external-sandbox`,
 *   actually covers the union of host and request required controls.
 */
export async function validateRunRequest(
  request: AgentRunRequest,
  host: TrustedHostContext,
  options: ValidateRunRequestOptions = {},
): Promise<ValidatedRunRequest> {
  if (!isTrustedHostContext(host)) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "host must be a TrustedHostContext built by createTrustedHostContext()",
    );
  }

  const validatedRequest = parseAgentRunRequest(request);
  const policy = parseTrustedHostPolicy(host.policy);
  const credentialGrants = getHostCredentialGrants(host);
  const verifiedExternalControls = getHostVerifiedExternalControls(host);
  const hostServers = host.mcpServers.map((server, index) =>
    parseContract(
      mcpServerDefinitionSchema,
      server,
      `Invalid host MCP server at index ${index}`,
    ),
  );
  assertUnique(
    hostServers.map((server) => server.id),
    "host.mcpServers",
  );

  const paths = await resolveRequestPaths(validatedRequest, policy);
  validateMcpServers(validatedRequest, policy, hostServers, credentialGrants);
  validateExternalControls(
    validatedRequest,
    policy,
    verifiedExternalControls,
    options.now ?? Date.now(),
  );

  return { request: validatedRequest, paths };
}

function validateMcpServers(
  request: AgentRunRequest,
  policy: TrustedHostPolicy,
  hostServers: readonly McpServerDefinition[],
  credentialGrants: ReadonlyMap<string, StoredCredentialGrant>,
): void {
  const hostIds = new Set(hostServers.map((server) => server.id));
  const protectedIds = new Set(policy.protectedMcpServerIds);
  const grantedEnvNames = new Set(policy.toolEnvGrants);

  for (const [index, server] of (request.mcpServers ?? []).entries()) {
    if (protectedIds.has(server.id)) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        `mcpServers[${index}] targets a host-protected MCP server`,
      );
    }
    if (hostIds.has(server.id)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        `mcpServers[${index}] conflicts with a host-provided MCP server`,
      );
    }

    // Env authorization needs two independent grants: the env variable name
    // must be in `toolEnvGrants`, and the ref must be granted for that name.
    for (const [envName, ref] of Object.entries(server.envRefs)) {
      if (!grantedEnvNames.has(envName)) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          `mcpServers[${index}].envRefs targets an environment variable the host has not granted`,
        );
      }
      const grant = credentialGrants.get(ref);
      if (grant === undefined || !grant.envNames.includes(envName)) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          `mcpServers[${index}].envRefs references a credential not granted for that environment variable`,
        );
      }
    }

    // Headers are granted explicitly; they do not inherit env authorization.
    for (const [headerName, ref] of Object.entries(server.headerRefs ?? {})) {
      const grant = credentialGrants.get(ref);
      if (grant === undefined || !grant.headerNames.includes(headerName)) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          `mcpServers[${index}].headerRefs references a credential not granted for that header`,
        );
      }
    }
  }
}

function validateExternalControls(
  request: AgentRunRequest,
  policy: TrustedHostPolicy,
  verified: VerifiedExternalControlState,
  now: number,
): void {
  // Uses the verifier-approved state recorded at host creation, not the
  // mutable-looking policy array.
  for (const control of verified.records) {
    const expiresAt = Date.parse(control.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "verified external control evidence is expired or has an invalid expiry",
      );
    }
  }

  if (request.policy.profile !== "external-sandbox") {
    return;
  }
  if (verified.records.length === 0) {
    throw new ContractValidationError(
      "UNSUPPORTED_POLICY",
      "external-sandbox requires verified external control evidence",
    );
  }

  // A host declaration does not exempt a control: both the host's required
  // controls and the request's additional controls must be covered by valid
  // external evidence.
  const requiredControls = new Set([
    ...policy.requiredControls,
    ...request.policy.requiredControls,
  ]);
  const coveredControls = new Set(verified.controls);
  for (const required of requiredControls) {
    if (!coveredControls.has(required)) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        `required control ${required} is not covered by verified external control evidence`,
      );
    }
  }
}

/* --------------------------------------------------------------------------
 * Internal helpers
 * ------------------------------------------------------------------------ */

interface Parseable<T> {
  parse(input: unknown): T;
}

function parseContract<T>(
  schema: Parseable<T>,
  input: unknown,
  context: string,
): T {
  try {
    return schema.parse(input);
  } catch (error) {
    if (isZodErrorLike(error)) {
      throw contractErrorFromZod(error, context);
    }
    // Unexpected parser failures can also carry raw input (for example an
    // input accessor throwing an error). Never expose that exception or cause.
    throw new ContractValidationError("INVALID_INPUT", context);
  }
}

interface ZodIssuesResult {
  readonly success: boolean;
  readonly error?: {
    readonly issues: readonly {
      readonly code: string;
      readonly path: readonly PropertyKey[];
    }[];
  };
}

function zodIssues(result: ZodIssuesResult): ContractIssue[] {
  if (result.success || result.error === undefined) {
    return [];
  }
  return result.error.issues.map((issue) =>
    toContractIssue({ code: String(issue.code), path: issue.path }),
  );
}

function isBackendId(value: string): value is BackendId {
  return (BACKEND_IDS as readonly string[]).includes(value);
}

function assertUnique(values: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        `${label} contains a duplicate entry`,
      );
    }
    seen.add(value);
  }
}

interface BuiltCredentialGrants {
  readonly view: ReadonlyMap<string, CredentialGrantEntry>;
  readonly stored: ReadonlyMap<string, StoredCredentialGrant>;
}

/**
 * Views are closures over a private `Set`/`Map`, not instances of them. A
 * frozen real `Set` still exposes its internal slot to
 * `Set.prototype.add.call(view, ...)`, so a caller could widen a real view;
 * a plain object has no internal slot, so both `view.add(...)` (absent) and
 * `Set.prototype.add.call(view, ...)` (incompatible receiver) fail. Callers
 * only ever get reading methods. Authorization never reads these views.
 */
type ReadonlySetView<T> = Pick<
  ReadonlySet<T>,
  | "size"
  | "has"
  | "forEach"
  | "entries"
  | "keys"
  | "values"
  | typeof Symbol.iterator
>;

type ReadonlyMapView<K, V> = Pick<
  ReadonlyMap<K, V>,
  | "size"
  | "get"
  | "has"
  | "forEach"
  | "entries"
  | "keys"
  | "values"
  | typeof Symbol.iterator
>;

function readonlyGrantSet(values: readonly string[]): ReadonlySet<string> {
  const store = new Set(values);
  const view: ReadonlySetView<string> = {
    get size(): number {
      return store.size;
    },
    has: (value) => store.has(value),
    forEach: (callbackfn, thisArg) => {
      store.forEach((value) => {
        callbackfn.call(thisArg, value, value, view as ReadonlySet<string>);
      });
    },
    entries: () => store.entries(),
    keys: () => store.keys(),
    values: () => store.values(),
    [Symbol.iterator]: () => store.values(),
  };
  return Object.freeze(view) as ReadonlySet<string>;
}

/** Same hardening for the grant map view. */
function readonlyGrantMap(
  entries: readonly [string, CredentialGrantEntry][],
): ReadonlyMap<string, CredentialGrantEntry> {
  const store = new Map(entries);
  const view: ReadonlyMapView<string, CredentialGrantEntry> = {
    get size(): number {
      return store.size;
    },
    get: (key) => store.get(key),
    has: (key) => store.has(key),
    forEach: (callbackfn, thisArg) => {
      store.forEach((value, key) => {
        callbackfn.call(
          thisArg,
          value,
          key,
          view as ReadonlyMap<string, CredentialGrantEntry>,
        );
      });
    },
    entries: () => store.entries(),
    keys: () => store.keys(),
    values: () => store.values(),
    [Symbol.iterator]: () => store.entries(),
  };
  return Object.freeze(view) as ReadonlyMap<string, CredentialGrantEntry>;
}

function buildCredentialGrants(
  grants: readonly CredentialGrant[] = [],
): BuiltCredentialGrants {
  const storedEntries: [string, StoredCredentialGrant][] = [];
  const viewEntries: [string, CredentialGrantEntry][] = [];
  const seen = new Set<string>();

  for (const [index, grant] of grants.entries()) {
    const ref = parseContract(
      credentialRefIdSchema,
      grant.ref,
      `Invalid credentialGrants[${index}].ref`,
    );
    if (seen.has(ref)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        `credentialGrants[${index}] duplicates an earlier credential ref`,
      );
    }
    seen.add(ref);

    const envNames = Object.freeze(
      validateGrantNames(grant.envNames, index, "envNames"),
    );
    const headerNames = Object.freeze(
      validateGrantNames(grant.headerNames, index, "headerNames"),
    );

    storedEntries.push([ref, Object.freeze({ ref, envNames, headerNames })]);
    viewEntries.push([
      ref,
      Object.freeze({
        envNames: readonlyGrantSet(envNames),
        headerNames: readonlyGrantSet(headerNames),
      }),
    ]);
  }

  return {
    view: readonlyGrantMap(viewEntries),
    stored: new Map(storedEntries),
  };
}

function validateGrantNames(
  names: readonly string[] | undefined,
  index: number,
  field: "envNames" | "headerNames",
): string[] {
  const validated: string[] = [];
  for (const name of names ?? []) {
    if (!REF_RECORD_KEY_PATTERN.test(name)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        `credentialGrants[${index}].${field} contains an invalid name`,
      );
    }
    if (validated.includes(name)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        `credentialGrants[${index}].${field} contains a duplicate name`,
      );
    }
    validated.push(name);
  }
  return validated;
}

/**
 * Deep-clones and deep-freezes host-owned data so later mutation of the
 * caller's input cannot change a built context.
 */
function deepFreezeClone<T>(value: T): T {
  return deepFreezeValue(structuredClone(value), new WeakSet<object>());
}

function deepFreezeValue<T>(value: T, seen: WeakSet<object>): T {
  if (value === null || typeof value !== "object") {
    return value;
  }

  const objectValue = value as object;
  if (seen.has(objectValue)) {
    return value;
  }
  seen.add(objectValue);

  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreezeValue(item, seen);
    }
  } else if (value instanceof Map) {
    for (const [key, entry] of value) {
      deepFreezeValue(key, seen);
      deepFreezeValue(entry, seen);
    }
  } else if (value instanceof Set) {
    for (const item of value) {
      deepFreezeValue(item, seen);
    }
  } else {
    for (const item of Object.values(value as Record<string, unknown>)) {
      deepFreezeValue(item, seen);
    }
  }

  return Object.freeze(value);
}

async function resolveOptionalFile(
  target: string | undefined,
  label: string,
  roots: readonly string[] | undefined,
): Promise<string | undefined> {
  if (target === undefined) {
    return undefined;
  }
  const resolved = await canonicalFile(target, label);
  if (roots !== undefined) {
    assertWithin(resolved, roots, label);
  }
  return resolved;
}

async function canonicalRoots(
  roots: readonly string[],
  label: string,
): Promise<string[]> {
  const canonical: string[] = [];
  for (const root of roots) {
    canonical.push(await canonicalDirectory(root, `${label} entry`));
  }
  return canonical;
}

async function canonicalDirectory(
  target: string,
  label: string,
): Promise<string> {
  return canonicalExisting(target, "directory", label);
}

async function canonicalFile(target: string, label: string): Promise<string> {
  return canonicalExisting(target, "file", label);
}

async function canonicalExisting(
  target: string,
  kind: "file" | "directory",
  label: string,
): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(target);
  } catch {
    throw new ContractValidationError(
      "INVALID_INPUT",
      `${label} does not exist or cannot be resolved`,
    );
  }

  let info;
  try {
    info = await stat(canonical);
  } catch {
    throw new ContractValidationError(
      "INVALID_INPUT",
      `${label} is not accessible`,
    );
  }

  if (kind === "file" ? !info.isFile() : !info.isDirectory()) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      `${label} must be a ${kind}`,
    );
  }

  return canonical;
}

function assertWithin(
  target: string,
  roots: readonly string[],
  label: string,
): void {
  if (!roots.some((root) => isWithin(root, target))) {
    throw new ContractValidationError(
      "UNSUPPORTED_POLICY",
      `${label} is outside the host-approved roots`,
    );
  }
}

function isWithin(root: string, target: string): boolean {
  const child = relative(root, target);
  return (
    child === "" ||
    (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))
  );
}
