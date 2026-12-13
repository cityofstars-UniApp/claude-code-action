import { z } from "zod";

import { deepFreezeWorkflowPlan } from "./workflow-plan";

export const NODE_META_FORMAT = "node-meta@1" as const;
export const NODE_META_FILE_NAME = "meta.json" as const;
export const NODE_META_MAX_BYTES = 256 * 1024;
export const NODE_OUTPUT_MAX_BYTES = 5 * 1024 * 1024;
export const NODE_OUTPUT_TOTAL_MAX_BYTES = 16 * 1024 * 1024;
export const NODE_MAX_OUTPUTS = 16;

export const NODE_STATUSES = [
  "pending",
  "ready",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];
export const NODE_TERMINAL_STATUSES = [
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type NodeTerminalStatus = (typeof NODE_TERMINAL_STATUSES)[number];
export const NODE_ATTEMPT_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type NodeAttemptStatus = (typeof NODE_ATTEMPT_STATUSES)[number];
export const NODE_ATTEMPT_KINDS = ["initial", "retry"] as const;
export type NodeAttemptKind = (typeof NODE_ATTEMPT_KINDS)[number];
export const NODE_TYPES = ["agent", "reduce", "publish"] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const NODE_META_ERROR_CODES = [
  "META_SCHEMA_INVALID",
  "META_CANONICAL_COUNT",
  "META_DERIVED_INVALID",
  "META_STATUS_TIMING_INVALID",
  "META_ATTEMPT_INVALID",
  "META_DIAGNOSTICS_INVALID",
  "META_OUTPUT_MISSING",
  "META_OUTPUT_NOT_REGULAR",
  "META_OUTPUT_SYMLINK_REJECTED",
  "META_OUTPUT_BYTES_MISMATCH",
  "META_OUTPUT_DIGEST_MISMATCH",
  "META_OUTPUT_TOO_LARGE",
  "META_OUTPUT_TOTAL_TOO_LARGE",
  "META_TOO_LARGE",
  "META_OUTPUT_NOT_READ_ONLY",
  "META_NONTERMINAL_RESIDUAL",
  "META_REVISION_INVALID",
  "STORE_PATH_INVALID",
  "STORE_EXISTS",
  "STORE_STATE_INVALID",
  "STORE_TRANSITION_INVALID",
  "STORE_ATTEMPT_INVALID",
  "STORE_OUTPUT_INVALID",
  "STORE_IO",
] as const;
export type NodeMetaErrorCode = (typeof NODE_META_ERROR_CODES)[number];

const outputNamePattern = /^(?!meta$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const workflowIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const nodeIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const contractIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*@[1-9][0-9]*$/;
const errorCodePattern = /^[A-Z][A-Z0-9_]*$/;
const sha256Pattern = /^sha256:[a-f0-9]{64}$/;
const diagnosticDirectoryPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,239}$/;

export const nodeMetaFormatSchema = z.literal(NODE_META_FORMAT);
export const nodeStatusSchema = z.enum(NODE_STATUSES);
export const nodeTerminalStatusSchema = z.enum(NODE_TERMINAL_STATUSES);
export const nodeAttemptStatusSchema = z.enum(NODE_ATTEMPT_STATUSES);
export const nodeAttemptKindSchema = z.enum(NODE_ATTEMPT_KINDS);
export const nodeTypeSchema = z.enum(NODE_TYPES);
export const workflowRunIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const workflowIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(workflowIdPattern);
export const nodeIdSchema = z.string().min(1).max(96).regex(nodeIdPattern);
export const outputNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(outputNamePattern);
export const contractIdSchema = z
  .string()
  .min(3)
  .max(128)
  .regex(contractIdPattern);
export const sha256Schema = z.string().regex(sha256Pattern);
export const dateTimeSchema = z.string().datetime({ offset: true });
const nullableDateTimeSchema = dateTimeSchema.nullable();

function positiveSafeIntegerSchema(maximum?: number) {
  return z
    .number()
    .int()
    .min(1)
    .max(maximum ?? Number.MAX_SAFE_INTEGER);
}

function nonNegativeSafeIntegerSchema() {
  return z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
}

export const activationSchema = z
  .object({
    evaluated: z.boolean(),
    result: z.boolean().nullable(),
    evaluatedAt: nullableDateTimeSchema,
    reason: z
      .enum(["always", "when", "cancelled-before-evaluation"])
      .nullable(),
    conditionDigest: sha256Schema.nullable(),
  })
  .strict();

export const timingSchema = z
  .object({
    totalMs: nonNegativeSafeIntegerSchema().nullable(),
    executionMs: nonNegativeSafeIntegerSchema().nullable(),
  })
  .strict();

export const outputRecordSchema = z
  .object({
    contract: contractIdSchema,
    canonical: z.boolean(),
    derivedFrom: outputNameSchema.optional(),
    digest: sha256Schema,
    bytes: nonNegativeSafeIntegerSchema().max(NODE_OUTPUT_MAX_BYTES),
    producedByAttempt: positiveSafeIntegerSchema(),
  })
  .strict();

export const outputsSchema = z.record(outputNameSchema, outputRecordSchema);

export type NodeActivation = z.infer<typeof activationSchema>;
export type NodeTiming = z.infer<typeof timingSchema>;
export type NodeOutputRecord = z.infer<typeof outputRecordSchema>;
export type NodeErrorIssue = z.infer<typeof errorIssueSchema>;
export type NodeErrorRecord = z.infer<typeof errorRecordSchema>;
export type NodeDiagnostics = z.infer<typeof diagnosticsSchema>;
export type NodeAttemptRecord = z.infer<typeof attemptRecordSchema>;
export const errorIssueSchema = z
  .object({
    code: z.string().min(1).max(96),
    path: z.string().min(1).max(320),
    message: z.string().min(1).max(1024),
  })
  .strict();

export const errorDetailsSchema = z
  .object({
    exitCode: z.number().int().nullable().optional(),
    signal: z.string().max(64).nullable().optional(),
    sessionId: z.string().max(256).nullable().optional(),
  })
  .strict();

export const errorRecordSchema = z
  .object({
    code: z.string().min(1).max(96).regex(errorCodePattern),
    phase: z.enum([
      "activation",
      "context",
      "execution",
      "finalize",
      "publication",
      "host",
    ]),
    message: z.string().min(1).max(4096),
    retryable: z.boolean(),
    issues: z.array(errorIssueSchema).max(20),
    details: errorDetailsSchema.optional(),
  })
  .strict();

export const diagnosticsSchema = z
  .object({
    directory: z.string().regex(diagnosticDirectoryPattern),
    mode: z.enum(["summary", "full"]),
    manifestDigest: sha256Schema,
  })
  .strict();

export const attemptRecordSchema = z
  .object({
    index: positiveSafeIntegerSchema(),
    kind: nodeAttemptKindSchema,
    status: nodeAttemptStatusSchema,
    startedAt: dateTimeSchema,
    finishedAt: nullableDateTimeSchema,
    backend: z.enum(["codex", "claude", "codebuddy", "fake"]).nullable(),
    sessionId: z.string().max(256).nullable(),
    resumeCount: z.number().int().min(0).max(1),
    durationMs: nonNegativeSafeIntegerSchema().nullable(),
    exitCode: z.number().int().nullable(),
    signal: z.string().max(64).nullable(),
    errorCode: z.string().regex(errorCodePattern).nullable(),
    diagnostics: diagnosticsSchema.optional(),
  })
  .strict();

const commonShape = {
  format: nodeMetaFormatSchema,
  workflowRunId: workflowRunIdSchema,
  workflowId: workflowIdSchema,
  workflowVersion: positiveSafeIntegerSchema(),
  nodeId: nodeIdSchema,
  nodeType: nodeTypeSchema,
  revision: positiveSafeIntegerSchema(),
  dependencies: z.array(nodeIdSchema),
  activation: activationSchema,
  enteredAt: dateTimeSchema,
  readyAt: nullableDateTimeSchema,
  startedAt: nullableDateTimeSchema,
  finishedAt: nullableDateTimeSchema,
  updatedAt: dateTimeSchema,
  timing: timingSchema,
  outputs: outputsSchema,
  error: errorRecordSchema.nullable(),
  currentAttempt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  attempts: z.array(attemptRecordSchema),
} as const;

function statusVariant<T extends z.ZodRawShape>(
  status: NodeStatus,
  overrides: T,
) {
  return z
    .object({
      ...commonShape,
      status: z.literal(status),
      ...overrides,
    })
    .strict();
}

export const NodeMetaShape = z.discriminatedUnion("status", [
  statusVariant("pending", {
    readyAt: z.null(),
    startedAt: z.null(),
    finishedAt: z.null(),
    timing: timingSchema.refine(
      (value) => value.totalMs === null && value.executionMs === null,
      "pending timing must be null",
    ),
    currentAttempt: z.literal(0),
    attempts: z.array(attemptRecordSchema).max(0),
  }),
  statusVariant("ready", {
    readyAt: dateTimeSchema,
    startedAt: z.null(),
    finishedAt: z.null(),
    timing: timingSchema.refine(
      (value) => value.totalMs === null && value.executionMs === null,
      "ready timing must be null",
    ),
    currentAttempt: z.literal(0),
    attempts: z.array(attemptRecordSchema).max(0),
  }),
  statusVariant("running", {
    readyAt: dateTimeSchema,
    startedAt: dateTimeSchema,
    finishedAt: z.null(),
    timing: timingSchema.refine(
      (value) => value.totalMs === null && value.executionMs === null,
      "running timing must be null",
    ),
    currentAttempt: positiveSafeIntegerSchema(),
    attempts: z.array(attemptRecordSchema).min(1),
  }),
  statusVariant("succeeded", {
    readyAt: dateTimeSchema,
    startedAt: dateTimeSchema,
    finishedAt: dateTimeSchema,
    timing: timingSchema,
    currentAttempt: positiveSafeIntegerSchema(),
    attempts: z.array(attemptRecordSchema).min(1),
  }),
  statusVariant("failed", {
    readyAt: nullableDateTimeSchema,
    startedAt: nullableDateTimeSchema,
    finishedAt: dateTimeSchema,
    timing: timingSchema,
    error: errorRecordSchema,
  }),
  statusVariant("skipped", {
    readyAt: z.null(),
    startedAt: z.null(),
    finishedAt: dateTimeSchema,
    timing: timingSchema.refine(
      (value) => value.totalMs !== null && value.executionMs === null,
      "skipped timing must have totalMs and null executionMs",
    ),
    currentAttempt: z.literal(0),
    attempts: z.array(attemptRecordSchema).max(0),
  }),
  statusVariant("cancelled", {
    readyAt: nullableDateTimeSchema,
    startedAt: nullableDateTimeSchema,
    finishedAt: dateTimeSchema,
    timing: timingSchema,
    error: errorRecordSchema,
  }),
]);

export type NodeMeta = z.infer<typeof NodeMetaShape>;

export interface NodeMetaIssue {
  readonly code: NodeMetaErrorCode;
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export class NodeMetaError extends Error {
  readonly code: NodeMetaErrorCode;
  readonly issues: readonly NodeMetaIssue[];

  constructor(issues: readonly NodeMetaIssue[]) {
    const frozenIssues = Object.freeze(
      issues.map((issue) =>
        Object.freeze({ ...issue, path: Object.freeze([...issue.path]) }),
      ),
    );
    super(
      frozenIssues.map(({ message }) => message).join("; ") ||
        "Invalid node meta",
    );
    this.name = "NodeMetaError";
    this.code = frozenIssues[0]?.code ?? "META_SCHEMA_INVALID";
    this.issues = frozenIssues;
  }
}

function addMetaIssue(
  context: z.RefinementCtx,
  code: NodeMetaErrorCode,
  path: readonly (string | number)[],
  message: string,
): void {
  context.addIssue({
    code: z.ZodIssueCode.custom,
    path: [...path],
    message,
    params: { metaCode: code },
  });
}

function derivedOutputError(
  outputs: Readonly<
    Record<
      string,
      { readonly canonical: boolean; readonly derivedFrom?: string }
    >
  >,
  name: string,
): string | undefined {
  const seen = new Set<string>();
  let currentName = name;
  let current = outputs[currentName]!;
  while (!current.canonical) {
    if (seen.has(currentName)) return `derived output ${name} contains a cycle`;
    seen.add(currentName);
    const parentName = current.derivedFrom;
    if (parentName === undefined) return `derived output ${name} has no parent`;
    if (!Object.hasOwn(outputs, parentName))
      return `derived output ${name} references unknown output ${parentName}`;
    const parent = outputs[parentName]!;
    currentName = parentName;
    current = parent;
  }
  return undefined;
}

function validateNodeMetaSemantics(
  meta: NodeMeta,
  context: z.RefinementCtx,
): void {
  const active =
    meta.status === "pending" ||
    meta.status === "ready" ||
    meta.status === "running";
  if (
    !active &&
    meta.status !== "succeeded" &&
    Object.keys(meta.outputs).length > 0
  ) {
    addMetaIssue(
      context,
      "META_CANONICAL_COUNT",
      ["outputs"],
      "non-succeeded nodes must not expose outputs",
    );
  }
  if (Object.keys(meta.outputs).length > NODE_MAX_OUTPUTS) {
    addMetaIssue(
      context,
      "META_CANONICAL_COUNT",
      ["outputs"],
      `a node may contain at most ${NODE_MAX_OUTPUTS} outputs`,
    );
  }
  const canonical = Object.entries(meta.outputs).filter(
    ([, output]) => output.canonical,
  );
  if (meta.status === "succeeded" && canonical.length !== 1) {
    addMetaIssue(
      context,
      "META_CANONICAL_COUNT",
      ["outputs"],
      "succeeded nodes must contain exactly one canonical output",
    );
  }
  if (meta.status !== "succeeded" && canonical.length > 0) {
    addMetaIssue(
      context,
      "META_CANONICAL_COUNT",
      ["outputs"],
      "only succeeded nodes may expose canonical outputs",
    );
  }
  let totalBytes = 0;
  for (const [name, output] of Object.entries(meta.outputs)) {
    totalBytes += output.bytes;
    if (output.canonical && output.derivedFrom !== undefined) {
      addMetaIssue(
        context,
        "META_DERIVED_INVALID",
        ["outputs", name],
        "canonical outputs must not declare derivedFrom",
      );
    }
    if (!output.canonical && output.derivedFrom === undefined) {
      addMetaIssue(
        context,
        "META_DERIVED_INVALID",
        ["outputs", name],
        "derived outputs must declare derivedFrom",
      );
    }
    if (!output.canonical && output.derivedFrom !== undefined) {
      const issue = derivedOutputError(meta.outputs, name);
      if (issue !== undefined)
        addMetaIssue(context, "META_DERIVED_INVALID", ["outputs", name], issue);
    }
  }
  if (totalBytes > NODE_OUTPUT_TOTAL_MAX_BYTES) {
    addMetaIssue(
      context,
      "META_OUTPUT_TOTAL_TOO_LARGE",
      ["outputs"],
      "node outputs exceed the 16 MiB limit",
    );
  }

  if (
    meta.status === "pending" &&
    (meta.activation.evaluated ||
      meta.activation.result !== null ||
      meta.activation.evaluatedAt !== null ||
      meta.activation.reason !== null ||
      meta.activation.conditionDigest !== null)
  ) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["activation"],
      "pending nodes must have unevaluated activation",
    );
  }
  if (
    (meta.status === "ready" ||
      meta.status === "running" ||
      meta.status === "succeeded") &&
    (!meta.activation.evaluated || meta.activation.result !== true)
  ) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["activation"],
      "active nodes require activation=true",
    );
  }
  if (
    meta.status === "skipped" &&
    (!meta.activation.evaluated ||
      meta.activation.result !== false ||
      meta.activation.reason !== "when")
  ) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["activation"],
      "skipped nodes require when=false",
    );
  }
  if (meta.status === "cancelled") {
    const cancelledBeforeEvaluation =
      meta.readyAt === null &&
      !meta.activation.evaluated &&
      meta.activation.result === null &&
      meta.activation.evaluatedAt === null &&
      meta.activation.reason === "cancelled-before-evaluation" &&
      meta.activation.conditionDigest === null;
    const cancelledAfterActivation =
      meta.readyAt !== null &&
      meta.activation.evaluated &&
      meta.activation.result === true;
    if (!cancelledBeforeEvaluation && !cancelledAfterActivation) {
      addMetaIssue(
        context,
        "META_STATUS_TIMING_INVALID",
        ["activation"],
        "cancelled nodes require either pending-cancellation activation or an actual activation",
      );
    }
  }
  if (
    meta.status === "succeeded" &&
    canonical.length === 1 &&
    meta.outputs[canonical[0]![0]]?.producedByAttempt !== meta.currentAttempt
  ) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["outputs"],
      "canonical output must be produced by the current attempt",
    );
  }

  const enteredMs = Date.parse(meta.enteredAt);
  const readyMs = meta.readyAt === null ? null : Date.parse(meta.readyAt);
  const startedMs = meta.startedAt === null ? null : Date.parse(meta.startedAt);
  const finishedMs =
    meta.finishedAt === null ? null : Date.parse(meta.finishedAt);
  const activationEvaluatedMs =
    meta.activation.evaluatedAt === null
      ? null
      : Date.parse(meta.activation.evaluatedAt);
  const updatedMs = Date.parse(meta.updatedAt);
  if (readyMs !== null && readyMs < enteredMs) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["readyAt"],
      "readyAt must not precede enteredAt",
    );
  }
  if (startedMs !== null && startedMs < (readyMs ?? enteredMs)) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["startedAt"],
      "startedAt must not precede readyAt or enteredAt",
    );
  }
  if (
    finishedMs !== null &&
    finishedMs <
      Math.max(enteredMs, readyMs ?? enteredMs, startedMs ?? enteredMs)
  ) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["finishedAt"],
      "finishedAt must follow enteredAt, readyAt and startedAt",
    );
  }
  if (activationEvaluatedMs !== null && activationEvaluatedMs < enteredMs) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["activation", "evaluatedAt"],
      "activation evaluatedAt must not precede enteredAt",
    );
  }
  if (
    activationEvaluatedMs !== null &&
    readyMs !== null &&
    activationEvaluatedMs > readyMs
  ) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["activation", "evaluatedAt"],
      "activation evaluatedAt must not follow readyAt",
    );
  }
  for (const [index, attempt] of meta.attempts.entries()) {
    const attemptStartedMs = Date.parse(attempt.startedAt);
    const attemptFinishedMs =
      attempt.finishedAt === null ? null : Date.parse(attempt.finishedAt);
    if (attemptStartedMs < enteredMs) {
      addMetaIssue(
        context,
        "META_ATTEMPT_INVALID",
        ["attempts", index, "startedAt"],
        "attempt startedAt must not precede enteredAt",
      );
    }
    if (attemptFinishedMs !== null && attemptFinishedMs < attemptStartedMs) {
      addMetaIssue(
        context,
        "META_ATTEMPT_INVALID",
        ["attempts", index, "finishedAt"],
        "attempt finishedAt must not precede startedAt",
      );
    }
    const previous = meta.attempts[index - 1];
    if (previous !== undefined) {
      if (previous.finishedAt === null) {
        addMetaIssue(
          context,
          "META_ATTEMPT_INVALID",
          ["attempts", index, "startedAt"],
          "an attempt cannot start before the previous attempt finishes",
        );
      } else if (attemptStartedMs < Date.parse(previous.finishedAt)) {
        addMetaIssue(
          context,
          "META_ATTEMPT_INVALID",
          ["attempts", index, "startedAt"],
          "attempt startedAt must not precede the previous attempt finishedAt",
        );
      }
    }
  }
  if (finishedMs !== null) {
    const latestAttemptFinishedMs = meta.attempts.reduce<number | null>(
      (latest, attempt) => {
        if (attempt.finishedAt === null) return latest;
        const attemptMs = Date.parse(attempt.finishedAt);
        return latest === null ? attemptMs : Math.max(latest, attemptMs);
      },
      null,
    );
    if (
      latestAttemptFinishedMs !== null &&
      finishedMs < latestAttemptFinishedMs
    ) {
      addMetaIssue(
        context,
        "META_STATUS_TIMING_INVALID",
        ["finishedAt"],
        "finishedAt must not precede the latest attempt finishedAt",
      );
    }
  }
  if (
    (meta.status === "succeeded" ||
      meta.status === "failed" ||
      meta.status === "cancelled") &&
    meta.attempts.some((attempt) => attempt.status === "running")
  ) {
    addMetaIssue(
      context,
      "META_ATTEMPT_INVALID",
      ["attempts"],
      "terminal nodes must not retain running attempts",
    );
  }
  const indexes = meta.attempts.map(({ index }) => index);
  if (new Set(indexes).size !== indexes.length) {
    addMetaIssue(
      context,
      "META_ATTEMPT_INVALID",
      ["attempts"],
      "attempt indexes must be unique",
    );
  }
  if (indexes.some((index, offset) => index !== offset + 1)) {
    addMetaIssue(
      context,
      "META_ATTEMPT_INVALID",
      ["attempts"],
      "attempt indexes must be contiguous from 1",
    );
  }
  if (meta.currentAttempt !== (meta.attempts.at(-1)?.index ?? 0)) {
    addMetaIssue(
      context,
      "META_ATTEMPT_INVALID",
      ["currentAttempt"],
      "currentAttempt must match the latest attempt",
    );
  }

  if (
    meta.status === "succeeded" &&
    meta.attempts.at(-1)?.status !== "succeeded"
  ) {
    addMetaIssue(
      context,
      "META_ATTEMPT_INVALID",
      ["attempts"],
      "succeeded nodes require a succeeded current attempt",
    );
  }
  for (const [offset, attempt] of meta.attempts.entries()) {
    const expectedKind = offset === 0 ? "initial" : "retry";
    if (attempt.kind !== expectedKind) {
      addMetaIssue(
        context,
        "META_ATTEMPT_INVALID",
        ["attempts"],
        `attempt ${attempt.index} must use kind ${expectedKind}`,
      );
    }
    if (attempt.status !== "running" && attempt.durationMs === null) {
      addMetaIssue(
        context,
        "META_ATTEMPT_INVALID",
        ["attempts"],
        "terminal attempts require durationMs",
      );
    }
  }
  const terminalAttempts = meta.attempts.filter(
    (attempt) => attempt.status !== "running",
  );
  if (
    (meta.status === "failed" || meta.status === "cancelled") &&
    meta.attempts.length === 0 &&
    meta.timing.executionMs !== null
  ) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["timing", "executionMs"],
      "zero-attempt failed or cancelled nodes require executionMs=null",
    );
  }
  if (
    (meta.status === "succeeded" ||
      meta.status === "failed" ||
      meta.status === "cancelled") &&
    terminalAttempts.length > 0
  ) {
    const expectedExecutionMs = terminalAttempts.reduce(
      (total, attempt) => total + (attempt.durationMs ?? 0),
      0,
    );
    if (meta.timing.executionMs !== expectedExecutionMs) {
      addMetaIssue(
        context,
        "META_STATUS_TIMING_INVALID",
        ["timing", "executionMs"],
        "executionMs must equal the sum of terminal attempt durations",
      );
    }
  }
  for (const attempt of meta.attempts) {
    if (attempt.status === "running" && attempt.finishedAt !== null) {
      addMetaIssue(
        context,
        "META_ATTEMPT_INVALID",
        ["attempts"],
        "running attempts require finishedAt=null",
      );
    }
    if (attempt.status !== "running" && attempt.finishedAt === null) {
      addMetaIssue(
        context,
        "META_ATTEMPT_INVALID",
        ["attempts"],
        "terminal attempts require finishedAt",
      );
    }
  }
  for (const [name, output] of Object.entries(meta.outputs)) {
    const producedBy = meta.attempts.find(
      (attempt) => attempt.index === output.producedByAttempt,
    );
    if (producedBy === undefined) {
      addMetaIssue(
        context,
        "META_ATTEMPT_INVALID",
        ["outputs", name, "producedByAttempt"],
        "output must reference an existing attempt",
      );
    } else if (producedBy.status !== "succeeded") {
      addMetaIssue(
        context,
        "META_ATTEMPT_INVALID",
        ["outputs", name, "producedByAttempt"],
        "output must reference a succeeded attempt",
      );
    }
  }
  const terminal =
    meta.status === "succeeded" ||
    meta.status === "failed" ||
    meta.status === "skipped" ||
    meta.status === "cancelled";
  if (terminal && meta.timing.totalMs === null) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["timing", "totalMs"],
      "terminal nodes require totalMs",
    );
  } else if (terminal && finishedMs !== null) {
    const expectedTotalMs = Math.max(0, finishedMs - enteredMs);
    if (meta.timing.totalMs !== expectedTotalMs) {
      addMetaIssue(
        context,
        "META_STATUS_TIMING_INVALID",
        ["timing", "totalMs"],
        "totalMs must equal finishedAt minus enteredAt",
      );
    }
  }
  if (
    meta.status !== "failed" &&
    meta.status !== "cancelled" &&
    meta.error !== null
  ) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["error"],
      "only failed or cancelled statuses may carry an error",
    );
  }
  const latestLifecycleMs = Math.max(
    enteredMs,
    readyMs ?? enteredMs,
    startedMs ?? enteredMs,
    finishedMs ?? enteredMs,
    activationEvaluatedMs ?? enteredMs,
    ...meta.attempts.flatMap((attempt) => [
      Date.parse(attempt.startedAt),
      attempt.finishedAt === null ? enteredMs : Date.parse(attempt.finishedAt),
    ]),
  );
  if (updatedMs < latestLifecycleMs) {
    addMetaIssue(
      context,
      "META_STATUS_TIMING_INVALID",
      ["updatedAt"],
      "updatedAt must not precede the latest lifecycle or attempt timestamp",
    );
  }
}

export const NodeMetaSchema = NodeMetaShape.superRefine(
  validateNodeMetaSemantics,
);

function issueCode(issue: z.ZodIssue): NodeMetaErrorCode {
  const candidate = (
    issue as z.ZodIssue & {
      readonly params?: Readonly<Record<string, unknown>>;
    }
  ).params?.["metaCode"];
  return typeof candidate === "string" &&
    NODE_META_ERROR_CODES.includes(candidate as NodeMetaErrorCode)
    ? (candidate as NodeMetaErrorCode)
    : "META_SCHEMA_INVALID";
}

export function parseNodeMeta(value: unknown, label = "node meta"): NodeMeta {
  const parsed = NodeMetaSchema.safeParse(value);
  if (!parsed.success) {
    throw new NodeMetaError(
      parsed.error.issues.map((issue) => ({
        code: issueCode(issue),
        path: issue.path,
        message: `${label}: ${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`,
      })),
    );
  }
  return deepFreezeWorkflowPlan(parsed.data);
}

export function nodeMetaBytes(value: NodeMeta): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
