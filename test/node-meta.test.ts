import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";

import {
  NODE_META_FORMAT,
  NODE_OUTPUT_MAX_BYTES,
  NODE_OUTPUT_TOTAL_MAX_BYTES,
  NodeMetaSchema,
  NodeMetaError,
  parseNodeMeta,
} from "../src/flows/node-meta";
import {
  NODE_META_SCHEMA_PATH,
  generateNodeMetaSchemaText,
} from "../scripts/generate-node-meta-schema";

const repositoryRoot = resolve(import.meta.dir, "..");
const digest = `sha256:${"a".repeat(64)}`;
const timestamp = "2026-12-11T02:00:00.000Z";

function attempt(): Record<string, unknown> {
  return {
    index: 1,
    kind: "initial",
    status: "succeeded",
    startedAt: timestamp,
    finishedAt: timestamp,
    backend: "codex",
    sessionId: null,
    resumeCount: 0,
    durationMs: 1,
    exitCode: 0,
    signal: null,
    errorCode: null,
  };
}

function succeededMeta(): Record<string, unknown> {
  return {
    format: NODE_META_FORMAT,
    workflowRunId: "run-1",
    workflowId: "pr-review",
    workflowVersion: 1,
    nodeId: "router",
    nodeType: "agent",
    revision: 4,
    status: "succeeded",
    dependencies: [],
    activation: {
      evaluated: true,
      result: true,
      evaluatedAt: timestamp,
      reason: "always",
      conditionDigest: null,
    },
    enteredAt: timestamp,
    readyAt: timestamp,
    startedAt: timestamp,
    finishedAt: timestamp,
    updatedAt: timestamp,
    timing: { totalMs: 1, executionMs: 1 },
    outputs: {
      selection: {
        contract: "review-selection@1",
        canonical: true,
        digest,
        bytes: 2,
        producedByAttempt: 1,
      },
    },
    error: null,
    currentAttempt: 1,
    attempts: [attempt()],
  };
}

function skippedMeta(): Record<string, unknown> {
  return {
    ...succeededMeta(),
    revision: 3,
    status: "skipped",
    activation: {
      evaluated: true,
      result: false,
      evaluatedAt: timestamp,
      reason: "when",
      conditionDigest: digest,
    },
    readyAt: null,
    startedAt: null,
    finishedAt: timestamp,
    timing: { totalMs: 1, executionMs: null },
    outputs: {},
    currentAttempt: 0,
    attempts: [],
  };
}

function failedMeta(): Record<string, unknown> {
  return {
    ...succeededMeta(),
    revision: 4,
    status: "failed",
    outputs: {},
    error: {
      code: "NODE_FAILED",
      phase: "execution",
      message: "The node failed.",
      retryable: true,
      issues: [],
    },
    currentAttempt: 1,
    attempts: [{ ...attempt(), status: "failed", errorCode: "NODE_FAILED" }],
  };
}

function clone(value: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(value);
}

function parseError(value: unknown): NodeMetaError {
  try {
    parseNodeMeta(value);
  } catch (error) {
    expect(error).toBeInstanceOf(NodeMetaError);
    return error as NodeMetaError;
  }
  throw new Error("Expected node meta parsing to fail");
}

describe("NodeMeta shape and semantics", () => {
  test("accepts succeeded, skipped, failed, pending, ready, running and cancelled states", () => {
    const succeeded = succeededMeta();
    expect(NodeMetaSchema.safeParse(succeeded).success).toBe(true);
    const skipped = skippedMeta();
    expect(NodeMetaSchema.safeParse(skipped).success).toBe(true);
    const failed = failedMeta();
    expect(NodeMetaSchema.safeParse(failed).success).toBe(true);

    const pending = {
      ...succeeded,
      revision: 1,
      status: "pending",
      activation: {
        evaluated: false,
        result: null,
        evaluatedAt: null,
        reason: null,
        conditionDigest: null,
      },
      readyAt: null,
      startedAt: null,
      finishedAt: null,
      timing: { totalMs: null, executionMs: null },
      outputs: {},
      currentAttempt: 0,
      attempts: [],
    };
    expect(NodeMetaSchema.safeParse(pending).success).toBe(true);

    const ready = {
      ...pending,
      revision: 2,
      status: "ready",
      activation: {
        evaluated: true,
        result: true,
        evaluatedAt: timestamp,
        reason: "always",
        conditionDigest: null,
      },
      readyAt: timestamp,
    };
    expect(NodeMetaSchema.safeParse(ready).success).toBe(true);

    const running = {
      ...ready,
      revision: 3,
      status: "running",
      startedAt: timestamp,
      currentAttempt: 1,
      attempts: [attempt()],
    };
    expect(NodeMetaSchema.safeParse(running).success).toBe(true);

    const cancelled = {
      ...failed,
      status: "cancelled",
      error: {
        ...(failed.error as Record<string, unknown>),
        code: "NODE_CANCELLED",
        retryable: false,
      },
      attempts: [
        { ...attempt(), status: "cancelled", errorCode: "NODE_CANCELLED" },
      ],
    };
    expect(NodeMetaSchema.safeParse(cancelled).success).toBe(true);
  });

  test("generated node-meta schema is deterministic and strict-Ajv compatible", async () => {
    const checkedIn = readFileSync(
      resolve(repositoryRoot, NODE_META_SCHEMA_PATH),
      "utf8",
    );
    expect(await generateNodeMetaSchemaText()).toBe(checkedIn);
    const schema = JSON.parse(checkedIn) as Record<string, unknown>;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$ref).toBe("#/$defs/AgentWorkflowNodeMeta");
    expect(() =>
      new Ajv2020({
        strict: true,
        strictRequired: false,
        formats: {
          "date-time": (value: string) => !Number.isNaN(Date.parse(value)),
        },
      }).compile(schema),
    ).not.toThrow();
  });

  test("enforces exactly one canonical output and an acyclic derived graph", () => {
    const noCanonical = clone(succeededMeta());
    (noCanonical.outputs as Record<string, unknown>).selection = {
      ...(noCanonical.outputs as Record<string, Record<string, unknown>>)
        .selection,
      canonical: false,
      derivedFrom: "other",
    };
    expect(parseError(noCanonical).issues.map(({ code }) => code)).toContain(
      "META_CANONICAL_COUNT",
    );

    const derived = clone(succeededMeta());
    (derived.outputs as Record<string, unknown>).derived = {
      contract: "review-selection@1",
      canonical: false,
      derivedFrom: "selection",
      digest,
      bytes: 1,
      producedByAttempt: 1,
    };
    expect(NodeMetaSchema.safeParse(derived).success).toBe(true);

    const cycle = clone(derived);
    (cycle.outputs as Record<string, Record<string, unknown>>).derived = {
      ...(cycle.outputs as Record<string, Record<string, unknown>>).derived,
      derivedFrom: "derived",
    };
    expect(parseError(cycle).issues.map(({ code }) => code)).toContain(
      "META_DERIVED_INVALID",
    );
  });

  test("enforces output limits, status/timing rules and attempt invariants", () => {
    const tooLarge = clone(succeededMeta());
    (
      tooLarge.outputs as Record<string, Record<string, unknown>>
    ).selection!.bytes = NODE_OUTPUT_MAX_BYTES + 1;
    expect(parseError(tooLarge).issues.map(({ code }) => code)).toContain(
      "META_SCHEMA_INVALID",
    );

    const totalTooLarge = clone(succeededMeta());
    for (let index = 0; index < 4; index += 1) {
      (totalTooLarge.outputs as Record<string, unknown>)[`derived-${index}`] = {
        contract: "review-selection@1",
        canonical: false,
        derivedFrom: "selection",
        digest,
        bytes: Math.ceil(NODE_OUTPUT_TOTAL_MAX_BYTES / 4),
        producedByAttempt: 1,
      };
    }
    expect(parseError(totalTooLarge).issues.map(({ code }) => code)).toContain(
      "META_OUTPUT_TOTAL_TOO_LARGE",
    );

    const activeOutput = skippedMeta();
    activeOutput.outputs = clone(succeededMeta()).outputs;
    expect(parseError(activeOutput).issues.map(({ code }) => code)).toContain(
      "META_CANONICAL_COUNT",
    );

    const badAttempt = clone(succeededMeta());
    (badAttempt.attempts as Record<string, unknown>[])[0]!.index = 2;
    expect(parseError(badAttempt).issues.map(({ code }) => code)).toContain(
      "META_ATTEMPT_INVALID",
    );
  });

  test("enforces timestamp chronology and no running attempts on terminal nodes", () => {
    const badReady = clone(succeededMeta());
    badReady.readyAt = "2026-12-11T01:59:00.000Z";
    expect(parseError(badReady).issues.map(({ code }) => code)).toContain(
      "META_STATUS_TIMING_INVALID",
    );

    const badStarted = clone(succeededMeta());
    badStarted.startedAt = "2026-12-11T01:59:00.000Z";
    expect(parseError(badStarted).issues.map(({ code }) => code)).toContain(
      "META_STATUS_TIMING_INVALID",
    );

    const badFinished = clone(succeededMeta());
    badFinished.finishedAt = "2026-12-11T01:59:00.000Z";
    expect(parseError(badFinished).issues.map(({ code }) => code)).toContain(
      "META_STATUS_TIMING_INVALID",
    );

    const badAttemptFinished = clone(succeededMeta());
    (badAttemptFinished.attempts as Record<string, unknown>[])[0]!.finishedAt =
      "2026-12-11T01:59:00.000Z";
    expect(
      parseError(badAttemptFinished).issues.map(({ code }) => code),
    ).toContain("META_ATTEMPT_INVALID");

    const runningInSucceeded = clone(succeededMeta());
    (runningInSucceeded.attempts as Record<string, unknown>[])[0]!.status =
      "running";
    (runningInSucceeded.attempts as Record<string, unknown>[])[0]!.finishedAt =
      null;
    expect(
      parseError(runningInSucceeded).issues.map(({ code }) => code),
    ).toContain("META_ATTEMPT_INVALID");

    const runningInFailed = clone(failedMeta());
    (runningInFailed.attempts as Record<string, unknown>[])[0]!.status =
      "running";
    (runningInFailed.attempts as Record<string, unknown>[])[0]!.finishedAt =
      null;
    expect(
      parseError(runningInFailed).issues.map(({ code }) => code),
    ).toContain("META_ATTEMPT_INVALID");
  });
  test("parseNodeMeta freezes successful metadata", () => {
    const parsed = parseNodeMeta(succeededMeta());
    expect(parsed.status).toBe("succeeded");
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.outputs)).toBe(true);
    expect(Object.isFrozen(parsed.outputs.selection)).toBe(true);
    expect(() => {
      (parsed.outputs.selection as { bytes: number }).bytes = 3;
    }).toThrow();
  });
});
