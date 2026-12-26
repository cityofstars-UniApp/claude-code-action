import { githubRedactor, type FullSession } from "../diagnostics/full-session";
import type { GatewaySummary } from "../codex/responses-gateway";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { NodeMeta, NodeStatus } from "./node-meta";
import { IMPLEMENTATION_RESULT_CONTRACT_ID } from "./implementation-result";
import type { NodeResultStore } from "./node-result-store";
import type { WorkflowRunResult } from "./workflow-runtime";
import {
  canonicalWorkflowPlanJson,
  type WorkflowNodePlan,
  type WorkflowPlan,
} from "./workflow-plan";
import {
  redactDiagnosticText,
  type DiagnosticMode,
} from "../diagnostics/session";
import type { CommandDiagnostic } from "../diagnostics/command-diagnostics";
import type { DelegationEvidence } from "../diagnostics/delegation";

export const WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME =
  "agent-workflow-diagnostics" as const;
export const WORKFLOW_DIAGNOSTICS_RETENTION_DAYS = 7 as const;
export const WORKFLOW_DIAGNOSTICS_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const WORKFLOW_DIAGNOSTICS_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const WORKFLOW_DIAGNOSTICS_REQUIRED_RESERVE_BYTES = 16 * 1024 * 1024;
export const WORKFLOW_DIAGNOSTICS_SUMMARY_COMMAND_TAIL_BYTES = 16 * 1024;
export const WORKFLOW_DIAGNOSTICS_FULL_COMMAND_TAIL_BYTES = 64 * 1024;
export const WORKFLOW_DIAGNOSTICS_OUTPUT_NODE_BYTES = 16 * 1024 * 1024;
export const WORKFLOW_DIAGNOSTICS_OUTPUT_PREVIEW_BYTES = 16 * 1024;
export const WORKFLOW_DIAGNOSTICS_MAX_SUMMARY_BYTES = 256 * 1024;

const TRUNCATED_MARKER = "\n[TRUNCATED: artifact limit reached]\n";
const OMITTED_BODY = "[REDACTED_BODY]";
const FORBIDDEN_KEYS = new Set([
  "authorization",
  "authorizationheader",
  "access_token",
  "accesstoken",
  "apikey",
  "body",
  "content",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "env",
  "finaltext",
  "header",
  "headers",
  "input",
  "item",
  "itembody",
  "message",
  "messages",
  "output",
  "prompt",
  "raw",
  "rawrequest",
  "rawresponse",
  "request",
  "requestbody",
  "requestpayload",
  "response",
  "responsebody",
  "responseheaders",
  "responsepayload",
  "secret",
  "setcookie",
  "stderr",
  "stdout",
  "text",
  "token",
]);

export interface WorkflowDiagnosticsLimits {
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxSummaryBytes: number;
  readonly maxNativeBytes: number;
  readonly commandTailBytes: number;
  readonly outputPreviewBytes: number;
}

export interface WorkflowDiagnosticRuntimeObservation {
  readonly backend?: "codex" | "codebuddy" | "fake";
  readonly modelRole?: "main" | "subagent";
  readonly model?: string;
  readonly route?: "direct" | "gateway";
  readonly cliVersion?: string;
}

export interface WorkflowAttemptDiagnosticSource {
  readonly nodeId: string;
  readonly attempt: number;
  readonly runtime?: WorkflowDiagnosticRuntimeObservation;
  readonly hostLog?: readonly string[];
  readonly commands?: readonly (CommandDiagnostic | unknown)[] | string;
  readonly events?: readonly unknown[] | string;
  readonly result?: unknown;
  readonly gateway?: readonly unknown[] | string;
  readonly delegation?: DelegationEvidence | unknown;
  readonly resultMcp?: readonly unknown[] | string;
  readonly native?: readonly unknown[] | string;
  readonly session?: FullSession;
  readonly turns?: readonly TurnEvidence[];
  readonly resume?: TurnEvidence;
  readonly publication?: unknown;
}

type TurnEvidence = Pick<
  WorkflowAttemptDiagnosticSource,
  "commands" | "events" | "native" | "result" | "hostLog"
>;
export interface WorkflowDiagnosticsManifestContext {
  readonly trigger: {
    readonly kind:
      | "issue-comment"
      | "pull-request-comment"
      | "pull-request-opened"
      | "pull-request-ci-success"
      | "reusable";
    readonly identity: string;
    readonly ci?: {
      readonly workflowRunId: number;
      readonly workflowRunAttempt: number;
      readonly workflowName: string;
      readonly workflowPath: string;
      readonly conclusion: "success";
      readonly testedHeadSha: string;
    };
  };
  readonly repository: {
    readonly id: number;
    readonly fullName: string;
  };
  readonly pullRequestNumber: number | null;
  readonly snapshot: {
    readonly snapshotId: string;
    readonly baseSha: string;
    readonly headSha: string;
    readonly diffDigest: string;
  };
  readonly models: {
    readonly main: string;
    readonly subagent: string | null;
  };
  readonly route: "direct" | "gateway";
}

export interface WorkflowDiagnosticsBuildHooks {
  /** Deterministic failure seam after staging and before atomic replacement. */
  beforePublish?(
    stagingDirectory: string,
    targetDirectory: string,
  ): Promise<void>;
  /** Deterministic mid-publish seam after the immutable directory rename. */
  afterPublish?(targetDirectory: string): Promise<void>;
}

export interface WorkflowDiagnosticsBuildInput {
  readonly diagnosticsRoot: string;
  readonly artifactName?: string;
  readonly artifactBuildId?: string;
  readonly mode: DiagnosticMode;
  readonly plan: WorkflowPlan;
  readonly run: WorkflowRunResult;
  readonly resultReader: Pick<NodeResultStore, "readResult">;
  readonly manifest: WorkflowDiagnosticsManifestContext;
  readonly sources?: readonly WorkflowAttemptDiagnosticSource[];
  readonly gatewaySummary?: GatewaySummary;
  readonly dependencyPreparation?: import("./implementation-dependencies").DependencyPreparationEvidence;
  readonly secrets?: readonly string[];
  readonly limits?: Partial<WorkflowDiagnosticsLimits>;
  readonly clock?: { now(): Date };
  readonly hooks?: WorkflowDiagnosticsBuildHooks;
}

export interface WorkflowDiagnosticsUploadContract {
  readonly condition: "always()";
  readonly name: string;
  readonly path: string;
  readonly ifNoFilesFound: "warn";
  readonly retentionDays: typeof WORKFLOW_DIAGNOSTICS_RETENTION_DAYS;
}

export interface WorkflowDiagnosticsArtifactResult {
  readonly version: 1;
  readonly complete: boolean;
  readonly mode: DiagnosticMode;
  readonly diagnosticDir: string;
  readonly manifestPath: string;
  readonly stagesPath: string;
  readonly summaryPath: string;
  readonly artifactNames: readonly string[];
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly redactionCount: number;
  readonly warnings: readonly string[];
  readonly upload: WorkflowDiagnosticsUploadContract;
}

export interface WorkflowDiagnosticsBestEffortResult {
  readonly artifact: WorkflowDiagnosticsArtifactResult | null;
  readonly warnings: readonly string[];
}

export class WorkflowDiagnosticsArtifactError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkflowDiagnosticsArtifactError";
    this.code = code;
  }
}

interface NodeOutputDescriptor {
  readonly name: string;
  readonly contract: string;
  readonly bytes: number;
  readonly digest: string;
  readonly artifactPath: string;
  readonly truncated: boolean;
}

interface StageIndexEntry {
  readonly nodeId: string;
  readonly type: WorkflowNodePlan["type"];
  readonly status: NodeStatus;
  readonly activation: "true" | "false" | "error" | "not-evaluated";
  readonly currentAttempt: number | null;
  readonly backend: "codex" | "codebuddy" | "fake" | null;
  readonly modelRole: "main" | "subagent" | null;
  readonly model: string | null;
  readonly route: "direct" | "gateway" | null;
  readonly cliVersion: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly executionMs: number | null;
  readonly outputs: readonly NodeOutputDescriptor[];
  readonly error: { readonly phase: string; readonly code: string } | null;
  readonly diagnosticsPath: string | null;
}

interface StagesIndex {
  readonly version: 1;
  readonly workflowRunId: string;
  readonly status:
    | "succeeded"
    | "failed"
    | "cancelled"
    | "timed_out"
    | "incomplete";
  readonly nodes: readonly StageIndexEntry[];
}

interface SanitizedBuild {
  readonly value: unknown;
  readonly redactions: number;
}

const DEFAULT_LIMITS: Readonly<WorkflowDiagnosticsLimits> = Object.freeze({
  maxFileBytes: WORKFLOW_DIAGNOSTICS_MAX_FILE_BYTES,
  maxTotalBytes: WORKFLOW_DIAGNOSTICS_MAX_TOTAL_BYTES,
  maxSummaryBytes: WORKFLOW_DIAGNOSTICS_MAX_SUMMARY_BYTES,
  maxNativeBytes: WORKFLOW_DIAGNOSTICS_MAX_FILE_BYTES,
  commandTailBytes: WORKFLOW_DIAGNOSTICS_SUMMARY_COMMAND_TAIL_BYTES,
  outputPreviewBytes: WORKFLOW_DIAGNOSTICS_OUTPUT_PREVIEW_BYTES,
});

const SAFE_NODE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SAFE_RELATIVE_FILE = /^[A-Za-z0-9._/-]+$/;

function artifactError(code: string, message: string): never {
  throw new WorkflowDiagnosticsArtifactError(code, message);
}

function normalizeLimits(
  input: Partial<WorkflowDiagnosticsLimits> | undefined,
): Readonly<WorkflowDiagnosticsLimits> {
  const limits = { ...DEFAULT_LIMITS, ...(input ?? {}) };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      artifactError(
        "DIAGNOSTIC_LIMIT_INVALID",
        `Diagnostic limit ${name} must be a positive integer.`,
      );
    }
  }
  return Object.freeze(limits);
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function replacementCount(before: string, after: string): number {
  if (before === after) return 0;
  return 1;
}

function sanitizeString(
  value: string,
  secrets: readonly string[],
): { readonly value: string; readonly redactions: number } {
  let sanitized = value;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length === 0) continue;
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  let generic = redactDiagnosticText(sanitized)
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(/\b(?:set-)?cookie\s*:\s*[^\r\n]+/gi, "[REDACTED_COOKIE]")
    .replace(
      /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g,
      "[REDACTED_PROVIDER_KEY]",
    )
    .replace(
      /\b(?:bearer|basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi,
      "[REDACTED_AUTH]",
    )
    .replace(
      /\b(?:proxy-)?authorization\s*:\s*(?:bearer|basic|token)?\s*(?:\[REDACTED\]|[^\s,;]+)/gi,
      "[REDACTED_HEADER]",
    );
  generic = generic.replace(
    /\b(?:proxy-)?authorization\s*:\s*(?:bearer|basic|token)?\s*\[REDACTED\]/gi,
    "[REDACTED_HEADER]",
  );
  return {
    value: generic,
    redactions: replacementCount(value, generic),
  };
}

function sanitizeValue(
  value: unknown,
  secrets: readonly string[],
  depth = 0,
  arrayLimit: number | null = 1_000,
): SanitizedBuild {
  if (depth > 10) {
    return Object.freeze({ value: "[TRUNCATED_DEPTH]", redactions: 1 });
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return Object.freeze({ value, redactions: 0 });
  }
  if (typeof value === "string") {
    const result = sanitizeString(value, secrets);
    return Object.freeze(result);
  }
  if (Array.isArray(value)) {
    let redactions = 0;
    const values = (
      arrayLimit === null ? value : value.slice(0, arrayLimit)
    ).map((entry) => {
      const sanitized = sanitizeValue(entry, secrets, depth + 1, arrayLimit);
      redactions += sanitized.redactions;
      return sanitized.value;
    });
    return Object.freeze({ value: Object.freeze(values), redactions });
  }
  if (typeof value === "object") {
    let redactions = 0;
    const source = value as Record<string, unknown>;
    const output: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (const key of Object.keys(source).sort()) {
      const keyResult = sanitizeString(key, secrets);
      redactions += keyResult.redactions;
      const normalizedKey = keyResult.value
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");
      if (FORBIDDEN_KEYS.has(normalizedKey)) {
        output[keyResult.value] = OMITTED_BODY;
        redactions += 1;
        continue;
      }
      const sanitized = sanitizeValue(
        source[key],
        secrets,
        depth + 1,
        arrayLimit,
      );
      output[keyResult.value] = sanitized.value;
      redactions += sanitized.redactions;
    }
    return Object.freeze({ value: Object.freeze(output), redactions });
  }
  return Object.freeze({ value: "[UNSERIALIZABLE]", redactions: 1 });
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      result[key] = stableValue((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

function stableJson(value: unknown, pretty = true): string {
  return (
    JSON.stringify(stableValue(value), null, pretty ? 2 : undefined) + "\n"
  );
}

function sanitizeJson(
  value: unknown,
  secrets: readonly string[],
  arrayLimit: number | null = 1_000,
): { readonly text: string; readonly redactions: number } {
  const sanitized = sanitizeValue(value, secrets, 0, arrayLimit);
  return Object.freeze({
    text: stableJson(sanitized.value),
    redactions: sanitized.redactions,
  });
}

function utf8Slice(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) return value;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return decoder.decode(bytes.subarray(0, maxBytes));
}

function boundedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const markerBytes = Buffer.byteLength(TRUNCATED_MARKER, "utf8");
  const take = Math.max(0, maxBytes - markerBytes);
  return utf8Slice(value, take) + TRUNCATED_MARKER;
}

function boundedTail(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const marker = "[TRUNCATED: showing tail]\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const bytes = Buffer.from(value, "utf8");
  return (
    marker +
    new TextDecoder("utf-8", { fatal: false }).decode(
      bytes.subarray(
        Math.max(0, bytes.byteLength - Math.max(0, maxBytes - markerBytes)),
      ),
    )
  );
}

function parseJsonLines(
  input: readonly unknown[] | string | undefined,
  options: {
    readonly secrets: readonly string[];
    readonly limitBytes: number;
    readonly redact?: (value: string) => string;
    readonly commandTailBytes?: number;
    readonly nativeMetadataOnly?: boolean;
  },
): {
  readonly text: string;
  readonly redactions: number;
  readonly malformedLines: number;
  readonly truncated: boolean;
} {
  if (input === undefined) {
    return Object.freeze({
      text: "",
      redactions: 0,
      malformedLines: 0,
      truncated: false,
    });
  }
  const records: unknown[] = [];
  let malformedLines = 0;
  let redactions = 0;
  if (typeof input === "string") {
    for (const line of input.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        malformedLines += 1;
      }
    }
  } else {
    records.push(...input);
  }
  const lines: string[] =
    malformedLines > 0
      ? [JSON.stringify({ diagnostic: "malformed-native-line" })]
      : [];
  for (const record of records) {
    const normalized = normalizeCommandRecord(
      record,
      options.commandTailBytes,
      options.secrets,
      options.redact,
    );
    if (options.redact) {
      lines.push(options.redact(JSON.stringify(normalized.value)));
      continue;
    }
    const sanitized = sanitizeValue(normalized.value, options.secrets);
    redactions += normalized.redactions + sanitized.redactions;
    lines.push(JSON.stringify(stableValue(sanitized.value)));
  }
  const raw = lines.length === 0 ? "" : lines.join("\n") + "\n";
  const text = boundedText(raw, options.limitBytes);
  return Object.freeze({
    text,
    redactions,
    malformedLines,
    truncated: text !== raw,
  });
}

function normalizeCommandRecord(
  value: unknown,
  tailBytes: number | undefined,
  secrets: readonly string[],
  redact?: (value: string) => string,
): { readonly value: unknown; readonly redactions: number } {
  if (tailBytes === undefined || typeof value !== "object" || value === null) {
    return Object.freeze({ value, redactions: 0 });
  }
  const record = value as Record<string, unknown>;
  let redactions = 0;
  const output: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  for (const [key, entry] of Object.entries(record)) {
    if (
      (key === "stdoutTail" || key === "stderrTail") &&
      typeof entry === "string"
    ) {
      const sanitized = redact
        ? { value: redact(entry), redactions: 0 }
        : sanitizeString(entry, secrets);
      const bounded = boundedTail(sanitized.value, tailBytes);
      if (bounded !== entry) redactions += 1;
      output[key] = bounded;
    } else {
      output[key] = entry;
    }
  }
  return Object.freeze({ value: output, redactions });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeString(value: unknown, max = 512): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length === 0 ? null : normalized.slice(0, max);
}

class ArtifactWriter {
  readonly #staging: string;
  readonly #fullRedact?: (text: string) => string;
  #sanitize(text: string) {
    if (!this.#fullRedact) return sanitizeString(text, this.#secrets);
    const value = this.#fullRedact(text);
    return { value, redactions: replacementCount(text, value) };
  }
  readonly #limits: WorkflowDiagnosticsLimits;
  readonly #secrets: readonly string[];
  readonly #files: Array<{
    readonly name: string;
    readonly bytes: number;
    readonly digest: string;
  }> = [];
  #usedBytes = 0;
  #sessionBytes = 0;
  incomplete = false;

  async sessionFile(path: string, read: () => string) {
    if (!SAFE_RELATIVE_FILE.test(path) || path.includes(".."))
      artifactError("DIAGNOSTIC_PATH_INVALID", "Artifact path is invalid.");
    try {
      const raw = read();
      const text = this.#fullRedact!(raw);
      this.#redactions += replacementCount(raw, text);
      const bytes = Buffer.byteLength(text);
      await this.#writePrepared(path, text, bytes);
      this.#usedBytes -= bytes;
      this.#sessionBytes += bytes;
      return true;
    } catch {
      this.incomplete = true;
      this.warn(path + ": incomplete session.");
      return false;
    }
  }

  async sessionLines(path: string, records: string | readonly unknown[]) {
    await this.sessionFile(path, () => {
      const lines =
        typeof records === "string"
          ? records
              .split(/\r?\n/)
              .filter((line) => line.trim())
              .map((line) => {
                try {
                  return JSON.parse(line);
                } catch {
                  this.warn(path + ": malformed JSONL line.");
                  this.incomplete = true;
                  return { diagnostic: "malformed-native-line" };
                }
              })
          : records;
      return lines.map((record) => JSON.stringify(record) + "\n").join("");
    });
  }
  #optionalUsedBytes = 0;
  #redactions = 0;
  #warnings: string[] = [];

  constructor(input: {
    readonly staging: string;
    readonly mode: DiagnosticMode;
    readonly limits: WorkflowDiagnosticsLimits;
    readonly secrets: readonly string[];
  }) {
    this.#staging = input.staging;
    this.#limits = input.limits;
    this.#secrets = input.secrets;
    if (input.mode === "full") this.#fullRedact = githubRedactor(input.secrets);
  }

  get usedBytes(): number {
    return this.#usedBytes + this.#sessionBytes;
  }

  get redactionCount(): number {
    return this.#redactions;
  }

  get remainingBytes(): number {
    return this.#limits.maxTotalBytes - this.#usedBytes;
  }

  get warnings(): readonly string[] {
    return Object.freeze([...this.#warnings]);
  }

  get artifactNames(): readonly string[] {
    return Object.freeze(this.#files.map(({ name }) => name));
  }

  warn(message: string): void {
    this.#warnings.push(
      (safeString(message, 500) ?? "diagnostic warning").replace(/\s+/g, " "),
    );
  }

  serializeJson(value: unknown): {
    readonly text: string;
    readonly bytes: number;
  } {
    if (this.#fullRedact) {
      const text = this.#fullRedact(JSON.stringify(value, null, 2) + "\n");
      return { text, bytes: Buffer.byteLength(text) };
    }
    const sanitized = sanitizeJson(value, this.#secrets, null);
    this.#redactions += sanitized.redactions;
    return Object.freeze({
      text: sanitized.text,
      bytes: Buffer.byteLength(sanitized.text, "utf8"),
    });
  }

  #optionalRemainingBytes(): number {
    const reserve = Math.min(
      WORKFLOW_DIAGNOSTICS_REQUIRED_RESERVE_BYTES,
      Math.floor(this.#limits.maxTotalBytes / 2),
    );
    return Math.max(
      0,
      this.#limits.maxTotalBytes - reserve - this.#optionalUsedBytes,
    );
  }

  async writeRequiredText(
    relativePath: string,
    value: string,
    maxBytes = this.#limits.maxFileBytes,
  ): Promise<void> {
    if (!SAFE_RELATIVE_FILE.test(relativePath) || relativePath.includes("..")) {
      artifactError("DIAGNOSTIC_PATH_INVALID", "Artifact path is invalid.");
    }
    const sanitized = this.#sanitize(value);
    this.#redactions += sanitized.redactions;
    const bytes = Buffer.byteLength(sanitized.value, "utf8");
    if (
      bytes > Math.min(maxBytes, this.#limits.maxFileBytes) ||
      this.#usedBytes + bytes > this.#limits.maxTotalBytes
    ) {
      artifactError(
        "DIAGNOSTIC_REQUIRED_EVIDENCE_INCOMPLETE",
        `Required artifact evidence ${relativePath} does not fit the configured limits.`,
      );
    }
    await this.#writePrepared(relativePath, sanitized.value, bytes);
  }

  async writeRequiredJson(
    relativePath: string,
    value: unknown,
    maxBytes = this.#limits.maxFileBytes,
  ): Promise<void> {
    const serialized = this.serializeJson(value);
    await this.writeRequiredText(relativePath, serialized.text, maxBytes);
  }

  async writeExactText(
    relativePath: string,
    value: string,
    maxBytes = this.#limits.maxFileBytes,
  ): Promise<boolean> {
    if (!SAFE_RELATIVE_FILE.test(relativePath) || relativePath.includes("..")) {
      artifactError("DIAGNOSTIC_PATH_INVALID", "Artifact path is invalid.");
    }
    const sanitized = this.#sanitize(value);
    this.#redactions += sanitized.redactions;
    const bytes = Buffer.byteLength(sanitized.value, "utf8");
    if (
      bytes > Math.min(maxBytes, this.#limits.maxFileBytes) ||
      bytes > this.#optionalRemainingBytes()
    ) {
      return false;
    }
    await this.#writePrepared(relativePath, sanitized.value, bytes);
    this.#optionalUsedBytes += bytes;
    return true;
  }

  async writeText(
    relativePath: string,
    value: string,
    maxBytes = this.#limits.maxFileBytes,
  ): Promise<boolean> {
    if (!SAFE_RELATIVE_FILE.test(relativePath) || relativePath.includes("..")) {
      artifactError("DIAGNOSTIC_PATH_INVALID", "Artifact path is invalid.");
    }
    const sanitized = this.#sanitize(value);
    this.#redactions += sanitized.redactions;
    let text = boundedText(
      sanitized.value,
      Math.min(maxBytes, this.#limits.maxFileBytes),
    );
    const remaining = this.#optionalRemainingBytes();
    if (remaining <= Buffer.byteLength(TRUNCATED_MARKER, "utf8")) {
      this.#warnings.push("Artifact total byte budget reached.");
      return false;
    }
    text = boundedText(text, remaining);
    const bytes = Buffer.byteLength(text, "utf8");
    await this.#writePrepared(relativePath, text, bytes);
    this.#optionalUsedBytes += bytes;
    return true;
  }

  async #writePrepared(
    relativePath: string,
    text: string,
    bytes: number,
  ): Promise<void> {
    const target = join(this.#staging, ...relativePath.split("/"));
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, text, { encoding: "utf8", mode: 0o600 });
    this.#usedBytes += bytes;
    this.#files.push(
      Object.freeze({ name: relativePath, bytes, digest: sha256(text) }),
    );
  }

  async writeJson(
    relativePath: string,
    value: unknown,
    maxBytes = this.#limits.maxFileBytes,
  ): Promise<boolean> {
    if (this.#fullRedact)
      return this.writeText(
        relativePath,
        this.serializeJson(value).text,
        maxBytes,
      );
    const sanitized = sanitizeJson(value, this.#secrets);
    this.#redactions += sanitized.redactions;
    return await this.writeText(relativePath, sanitized.text, maxBytes);
  }

  async writeJsonLines(
    relativePath: string,
    input: readonly unknown[] | string | undefined,
    options: {
      readonly limitBytes?: number;
      readonly commandTailBytes?: number;
    } = {},
  ): Promise<{ readonly written: boolean; readonly malformedLines: number }> {
    if (input === undefined) return { written: false, malformedLines: 0 };
    const parsed = parseJsonLines(input, {
      redact: this.#fullRedact,
      secrets: this.#secrets,
      limitBytes:
        options.limitBytes ??
        Math.min(this.#limits.maxNativeBytes, this.#limits.maxFileBytes),
      ...(options.commandTailBytes === undefined
        ? {}
        : { commandTailBytes: options.commandTailBytes }),
    });
    this.#redactions += parsed.redactions;
    if (parsed.malformedLines > 0) {
      this.#warnings.push(
        `${relativePath}: ${parsed.malformedLines} malformed JSONL line(s).`,
      );
    }
    if (parsed.truncated) {
      this.#warnings.push(`${relativePath}: truncated to artifact limit.`);
    }
    return {
      written: await this.writeText(
        relativePath,
        parsed.text,
        options.limitBytes ?? this.#limits.maxNativeBytes,
      ),
      malformedLines: parsed.malformedLines,
    };
  }
}

function artifactNodeOrder(
  plan: WorkflowPlan,
  run: WorkflowRunResult,
): string[] {
  const planIds = plan.evaluationOrder;
  const runIds = new Set(run.nodes.map(({ nodeId }) => nodeId));
  if (
    planIds.length !== plan.nodes.length ||
    new Set(planIds).size !== planIds.length
  ) {
    artifactError("DIAGNOSTIC_PLAN_INVALID", "Workflow plan order is invalid.");
  }
  if (planIds.some((nodeId) => !runIds.has(nodeId))) {
    artifactError(
      "DIAGNOSTIC_RUN_INCOMPLETE",
      "The run ledger does not contain every planned node.",
    );
  }
  return [...planIds];
}

function nodeMap(run: WorkflowRunResult): ReadonlyMap<string, NodeMeta> {
  return new Map(run.nodes.map((node) => [node.nodeId, node]));
}

function attemptSources(
  sources: readonly WorkflowAttemptDiagnosticSource[] | undefined,
): ReadonlyMap<string, WorkflowAttemptDiagnosticSource> {
  const result = new Map<string, WorkflowAttemptDiagnosticSource>();
  for (const source of sources ?? []) {
    if (
      !SAFE_NODE_ID.test(source.nodeId) ||
      !Number.isSafeInteger(source.attempt) ||
      source.attempt <= 0
    ) {
      artifactError(
        "DIAGNOSTIC_SOURCE_INVALID",
        "Attempt diagnostic source identity is invalid.",
      );
    }
    const key = `${source.nodeId}\0${source.attempt}`;
    if (result.has(key)) {
      artifactError(
        "DIAGNOSTIC_SOURCE_INVALID",
        "Attempt diagnostic sources must be unique.",
      );
    }
    result.set(key, source);
  }
  return result;
}

function validateSourceAuthority(
  sources: ReadonlyMap<string, WorkflowAttemptDiagnosticSource>,
  plan: WorkflowPlan,
  run: WorkflowRunResult,
  writer: ArtifactWriter,
): ReadonlyMap<string, WorkflowAttemptDiagnosticSource> {
  const planIds = new Set(plan.evaluationOrder);
  const metas = nodeMap(run);
  const accepted = new Map<string, WorkflowAttemptDiagnosticSource>();
  for (const [key, source] of sources) {
    const meta = metas.get(source.nodeId);
    if (!planIds.has(source.nodeId) || meta === undefined) {
      writer.warn(
        `Ignored diagnostic source for unknown node ${source.nodeId}.`,
      );
      continue;
    }
    if (!meta.attempts.some(({ index }) => index === source.attempt)) {
      writer.warn(
        `Ignored phantom diagnostic source ${source.nodeId}/attempt-${source.attempt}.`,
      );
      continue;
    }
    accepted.set(key, source);
  }
  return accepted;
}

function runtimeForAttempt(
  meta: NodeMeta,
  sources: ReadonlyMap<string, WorkflowAttemptDiagnosticSource>,
): ReadonlyMap<number, WorkflowDiagnosticRuntimeObservation> {
  const result = new Map<number, WorkflowDiagnosticRuntimeObservation>();
  for (const attempt of meta.attempts) {
    const source = sources.get(`${meta.nodeId}\0${attempt.index}`);
    if (source?.runtime !== undefined)
      result.set(attempt.index, source.runtime);
  }
  return result;
}

function activationLabel(meta: NodeMeta): StageIndexEntry["activation"] {
  if (!meta.activation.evaluated) return "not-evaluated";
  if (meta.activation.result === false) return "false";
  if (meta.activation.result === true) return "true";
  return "error";
}

function nodeType(planNode: WorkflowNodePlan): WorkflowNodePlan["type"] {
  return planNode.type;
}

function stageStatus(
  run: WorkflowRunResult,
  nodes: readonly NodeMeta[],
): StagesIndex["status"] {
  if (run.status === "cancelled") return "cancelled";
  if (run.failure?.code === "WORKFLOW_TIMEOUT") return "timed_out";
  if (
    nodes.some(
      ({ status }) =>
        status === "pending" || status === "ready" || status === "running",
    )
  ) {
    return "incomplete";
  }
  return run.status;
}

function artifactPathForOutput(
  nodeId: string,
  name: string,
  truncated: boolean,
): string {
  return truncated
    ? `nodes/${nodeId}/${name}.preview.txt`
    : `nodes/${nodeId}/${name}.json`;
}

function sourceRecords(
  value: readonly unknown[] | string | undefined,
): unknown[] {
  if (value === undefined) return [];
  if (typeof value !== "string") return [...value];
  const records: unknown[] = [];
  for (const line of value.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Malformed lines are reported in the per-attempt artifact.
    }
  }
  return records;
}

function gatewayCounts(sources: readonly WorkflowAttemptDiagnosticSource[]): {
  readonly main: number;
  readonly subagent: number;
} {
  let main = 0;
  let subagent = 0;
  for (const source of sources) {
    for (const record of sourceRecords(source.gateway)) {
      if (!isRecord(record)) continue;
      if (record.role === "main") main += 1;
      if (record.role === "subagent") subagent += 1;
    }
  }
  return Object.freeze({ main, subagent });
}

function delegationCounts(
  sources: readonly WorkflowAttemptDiagnosticSource[],
): {
  readonly spawns: number;
  readonly completions: number;
} {
  let spawns = 0;
  let completions = 0;
  for (const source of sources) {
    if (!isRecord(source.delegation)) continue;
    if (Array.isArray(source.delegation.spawnCalls)) {
      spawns += source.delegation.spawnCalls.length;
    }
    if (Array.isArray(source.delegation.childCompletions)) {
      completions += source.delegation.childCompletions.length;
    }
  }
  return Object.freeze({ spawns, completions });
}

function resultMcpCounts(sources: readonly WorkflowAttemptDiagnosticSource[]): {
  readonly finalize: number;
  readonly resume: number;
} {
  let finalize = 0;
  let resume = 0;
  for (const source of sources) {
    for (const record of sourceRecords(source.resultMcp)) {
      if (!isRecord(record)) continue;
      const event = (
        safeString(record.type, 80) ??
        safeString(record.event, 80) ??
        ""
      ).toLowerCase();
      if (event === "finalize") finalize += 1;
      if (event === "resume") resume += 1;
    }
  }
  return Object.freeze({ finalize, resume });
}

function publicationSummaries(
  sources: readonly WorkflowAttemptDiagnosticSource[],
): readonly string[] {
  const summaries: string[] = [];
  for (const source of sources) {
    if (!isRecord(source.publication)) continue;
    const status = safeString(source.publication.status, 80) ?? "unknown";
    const key = safeString(source.publication.publicationKey, 100) ?? "unknown";
    const head = safeString(source.publication.commitId, 100) ?? "unknown";
    summaries.push(
      `${status} key=${key} head=${head}`.replace(/\s+/g, " ").slice(0, 300),
    );
  }
  return Object.freeze(summaries);
}

function recentTestCommands(
  sources: readonly WorkflowAttemptDiagnosticSource[],
  redact: (value: string) => string,
): readonly string[] {
  const commands: Array<{
    readonly command: string;
    readonly status: string;
    readonly exitCode: number | null;
    readonly tail: string;
  }> = [];
  for (const source of sources) {
    for (const raw of [
      ...sourceRecords(source.commands),
      ...sourceRecords(source.resume?.commands),
    ]) {
      if (!isRecord(raw)) continue;
      const safe = (value: unknown, max: number) =>
        safeString(typeof value === "string" ? redact(value) : value, max);
      const command = safe(raw.command, 240);
      if (command === null) continue;
      if (
        !/(?:^|[\s;&|])(?:test|tests|pytest|vitest|jest|playwright|cypress)(?=$|[\s:;&|])/i.test(
          command,
        )
      ) {
        continue;
      }
      const stdoutTail = safe(raw.stdoutTail, 4_000) ?? "";
      const stderrTail = safe(raw.stderrTail, 4_000) ?? "";
      const tail = boundedTail(
        [stdoutTail, stderrTail].filter((value) => value.length > 0).join("\n"),
        400,
      );
      commands.push({
        command,
        status: safe(raw.status, 40) ?? "unknown",
        exitCode: Number.isSafeInteger(raw.exitCode)
          ? (raw.exitCode as number)
          : null,
        tail,
      });
    }
  }
  return Object.freeze(
    commands
      .slice(-5)
      .map(
        ({ command, status, exitCode, tail }) =>
          `${command} | status=${status} | exit=${exitCode ?? "unknown"}${tail.length === 0 ? "" : ` | tail=${tail.replace(/\s+/g, " ").slice(-400)}`}`,
      ),
  );
}

function renderSummary(input: {
  readonly redact: (value: string) => string;
  readonly mode: DiagnosticMode;
  readonly plan: WorkflowPlan;
  readonly run: WorkflowRunResult;
  readonly manifest: WorkflowDiagnosticsManifestContext;
  readonly stages: StagesIndex;
  readonly artifactNames: readonly string[];
  readonly sources: readonly WorkflowAttemptDiagnosticSource[];
  readonly complete: boolean;
  readonly warnings: readonly string[];
  readonly redactions: number;
}): string {
  const gateways = gatewayCounts(input.sources);
  const delegation = delegationCounts(input.sources);
  const resultMcp = resultMcpCounts(input.sources);
  const publications = publicationSummaries(input.sources);
  const lines = [
    "# Workflow diagnostics",
    "",
    `- Workflow: ${input.run.workflowId} v${input.run.workflowVersion}`,
    `- Run: ${input.run.workflowRunId}`,
    `- Plan digest: ${input.run.planDigest}`,
    `- Mode: ${input.mode}`,
    `- Status: ${input.run.status}`,
    `- Backend: ${input.run.route.backend}`,
    `- Model route: ${input.manifest.route}`,
    `- Models: main=${input.manifest.models.main} subagent=${input.manifest.models.subagent ?? "none"}`,
    `- Trigger: ${input.manifest.trigger.kind}`,
    ...(input.manifest.trigger.ci === undefined
      ? []
      : [
          `- CI completion: run=${input.manifest.trigger.ci.workflowRunId} attempt=${input.manifest.trigger.ci.workflowRunAttempt} conclusion=${input.manifest.trigger.ci.conclusion} tested_head=${input.manifest.trigger.ci.testedHeadSha}`,
        ]),
    `- Snapshot: base=${input.manifest.snapshot.baseSha} head=${input.manifest.snapshot.headSha} diff=${input.manifest.snapshot.diffDigest}`,
    `- Node concurrency: max=${input.run.maxParallelNodes} serial=${input.run.serial ? "yes" : "no"}`,
    `- Gateway requests: main=${gateways.main} subagent=${gateways.subagent}`,
    `- Delegation: spawns=${delegation.spawns} completions=${delegation.completions}`,
    `- Result MCP: finalize=${resultMcp.finalize} resume=${resultMcp.resume}`,
    `- Redactions: ${input.redactions}`,
    `- Artifact: ${input.complete ? "complete" : "incomplete"}`,
    "",
    "## Nodes",
    "",
  ];
  for (const entry of input.stages.nodes) {
    const status =
      entry.status === "succeeded"
        ? "OK"
        : entry.status === "skipped"
          ? "--"
          : "!!";
    const timing = entry.executionMs === null ? "-" : `${entry.executionMs}ms`;
    const attempts = entry.currentAttempt === null ? 0 : entry.currentAttempt;
    const nodeMeta = input.run.nodes.find(
      ({ nodeId }) => nodeId === entry.nodeId,
    )!;
    const resumes = nodeMeta.attempts.reduce(
      (total, attempt) => total + attempt.resumeCount,
      0,
    );
    const activationReason = nodeMeta.activation.reason ?? "none";
    const conditionDigest = nodeMeta.activation.conditionDigest ?? "none";
    lines.push(
      `- ${status} ${entry.nodeId} (${entry.type}) status=${entry.status} timing=${timing} attempts=${attempts} resumes=${resumes} activation=${entry.activation} reason=${activationReason} digest=${conditionDigest}`,
    );
    if (entry.outputs.length > 0) {
      for (const output of entry.outputs) {
        lines.push(
          `  - output ${output.name}: ${output.bytes} bytes ${output.digest}${output.truncated ? " truncated" : ""}`,
        );
      }
    }
    if (entry.error !== null) {
      lines.push(
        `  - error: phase=${entry.error.phase} code=${entry.error.code}`,
      );
    }
  }
  if (input.run.failure !== null) {
    lines.push(
      "",
      "## Failure",
      "",
      `- Phase: ${input.run.failure.phase}`,
      `- Code: ${input.run.failure.code}`,
      `- Retryable: ${input.run.failure.retryable ? "yes" : "no"}`,
    );
  }
  if (publications.length > 0) {
    lines.push("", "## Publication", "");
    for (const publication of publications) lines.push(`- ${publication}`);
  }
  const testCommands = recentTestCommands(input.sources, input.redact);
  if (testCommands.length > 0) {
    lines.push("", "## Recent test commands", "");
    for (const command of testCommands) lines.push(`- ${command}`);
  }
  if (input.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const warning of input.warnings.slice(0, 50)) {
      lines.push(`- ${safeString(warning, 500) ?? "diagnostic warning"}`);
    }
  }
  lines.push("", "## Artifacts", "");
  for (const name of input.artifactNames) lines.push(`- \`${name}\``);
  return lines.join("\n") + "\n";
}

async function writeNodeMeta(
  writer: ArtifactWriter,
  meta: NodeMeta,
): Promise<void> {
  await writer.writeRequiredJson(
    `nodes/${meta.nodeId}/meta.json`,
    meta,
    256 * 1024,
  );
}

async function writeAttemptArtifacts(input: {
  readonly writer: ArtifactWriter;
  readonly mode: DiagnosticMode;
  readonly run: WorkflowRunResult;
  readonly meta: NodeMeta;
  readonly attemptIndex: number;
  readonly source: WorkflowAttemptDiagnosticSource | undefined;
  readonly limits: WorkflowDiagnosticsLimits;
}): Promise<string> {
  const path = `nodes/${input.meta.nodeId}/diagnostics/attempt-${input.attemptIndex}`;
  const source = input.source;
  const attempt = input.meta.attempts.find(
    ({ index }) => index === input.attemptIndex,
  );
  const isAgent = input.meta.nodeType === "agent";
  const agent = {
    schemaVersion: 1,
    nodeId: input.meta.nodeId,
    attempt: input.attemptIndex,
    status: attempt?.status ?? "unknown",
    runId: input.run.workflowRunId,
    backend:
      source?.runtime?.backend ?? (isAgent ? input.run.route.backend : null),
    modelRole: source?.runtime?.modelRole ?? null,
    model: source?.runtime?.model ?? null,
    route: source?.runtime?.route ?? null,
    cliVersion: source?.runtime?.cliVersion ?? null,
  };
  if (isAgent) {
    await input.writer.writeJson(`${path}/agent.json`, agent, 64 * 1024);
  }
  const session = source?.session;
  const turns = source?.turns ?? [source, source?.resume];
  const index: unknown[] = [];
  for (let i = 0; i < Math.max(turns.length, session?.turns.length ?? 0); i++) {
    const turn = turns[i];
    const dir = i === 0 ? "." : i === 1 ? "resume" : "resume-" + i;
    const turnPath = i === 0 ? path : path + "/" + dir;
    if (turn?.hostLog !== undefined)
      await input.writer.writeText(
        turnPath + "/host.log",
        turn.hostLog.join("\n") + "\n",
      );
    if (turn?.commands !== undefined)
      await input.writer.writeJsonLines(
        turnPath + "/commands.jsonl",
        turn.commands,
        { commandTailBytes: input.limits.commandTailBytes },
      );
    if (input.mode === "summary") {
      if (turn?.events !== undefined)
        await input.writer.writeJsonLines(
          turnPath + "/events.jsonl",
          turn.events,
        );
      if (turn?.result !== undefined)
        await input.writer.writeJson(turnPath + "/result.json", turn.result);
      continue;
    }
    if (turn?.events !== undefined)
      await input.writer.sessionLines(turnPath + "/events.jsonl", turn.events);
    if (turn?.result !== undefined)
      await input.writer.sessionFile(
        turnPath + "/result.json",
        () => JSON.stringify(turn.result, null, 2) + "\n",
      );
    if (turn?.native !== undefined)
      await input.writer.sessionLines(turnPath + "/native.jsonl", turn.native);
    const capture = session?.turns[i];
    if (session && capture) {
      const { parts, ...meta } = capture;
      const files = [];
      for (let j = 0; j < parts.length; j++) {
        const name =
          j === 0 ? "session.jsonl" : "session-" + (j + 1) + ".jsonl";
        if (
          await input.writer.sessionFile(turnPath + "/" + name, () =>
            session.read(i, j),
          )
        )
          files.push(name);
        else meta.incomplete = true;
      }
      if (meta.incomplete) input.writer.incomplete = true;
      index.push({ ...meta, dir, files });
    }
  }
  if (index.length)
    await input.writer.sessionFile(
      path + "/turns.json",
      () =>
        JSON.stringify(
          { version: 1, attemptKind: attempt?.kind, turns: index },
          null,
          2,
        ) + "\n",
    );
  if (source?.gateway !== undefined) {
    await input.writer.writeJsonLines(`${path}/gateway.jsonl`, source.gateway);
  }
  if (source?.delegation !== undefined) {
    await input.writer.writeJson(`${path}/delegation.json`, source.delegation);
  }
  if (source?.resultMcp !== undefined) {
    await input.writer.writeJsonLines(
      `${path}/result-mcp.jsonl`,
      source.resultMcp,
    );
  }
  if (source?.publication !== undefined) {
    await input.writer.writeJson(
      `${path}/publication.json`,
      source.publication,
    );
  }
  const attemptSummary = [
    "# Attempt diagnostics",
    "",
    `- Node: ${input.meta.nodeId}`,
    `- Attempt: ${input.attemptIndex}`,
    `- Status: ${attempt?.status ?? "unknown"}`,
    `- Kind: ${attempt?.kind ?? "unknown"}`,
    `- Backend: ${agent.backend ?? "none"}`,
    `- Model role: ${agent.modelRole ?? "none"}`,
    `- Model: ${agent.model ?? "none"}`,
    `- Route: ${agent.route ?? "none"}`,
    `- CLI version: ${agent.cliVersion ?? "none"}`,
    `- Resume count: ${attempt?.resumeCount ?? 0}`,
  ];
  if (attempt?.errorCode !== null && attempt?.errorCode !== undefined) {
    attemptSummary.push(`- Error: ${attempt.errorCode}`);
  }
  await input.writer.writeText(
    `${path}/summary.md`,
    attemptSummary.join("\n") + "\n",
    input.limits.maxSummaryBytes,
  );
  return path;
}

async function writeNodeOutputs(input: {
  readonly writer: ArtifactWriter;
  readonly meta: NodeMeta;
  readonly resultReader: Pick<NodeResultStore, "readResult">;
  readonly limits: WorkflowDiagnosticsLimits;
}): Promise<readonly NodeOutputDescriptor[]> {
  if (input.meta.status !== "succeeded") return Object.freeze([]);
  let result: Awaited<
    ReturnType<Pick<NodeResultStore, "readResult">["readResult"]>
  > | null = null;
  try {
    result = await input.resultReader.readResult(input.meta.nodeId);
  } catch {
    result = null;
  }
  if (result !== null && result.status !== "succeeded") result = null;
  const descriptors: NodeOutputDescriptor[] = [];
  let nodeBytes = 0;
  for (const [name, output] of Object.entries(input.meta.outputs)) {
    if (output.contract === IMPLEMENTATION_RESULT_CONTRACT_ID) continue;
    let serialized: { readonly text: string; readonly bytes: number } | null =
      null;
    let failure:
      | "OUTPUT_READ_FAILED"
      | "OUTPUT_SERIALIZATION_FAILED"
      | "OUTPUT_DIGEST_MISMATCH"
      | null = null;
    if (result === null) {
      failure = "OUTPUT_READ_FAILED";
    } else {
      try {
        const value = await result.readOutput(name);
        if (value === undefined) {
          failure = "OUTPUT_SERIALIZATION_FAILED";
        } else {
          const canonical = canonicalWorkflowPlanJson(value);
          if (
            typeof canonical !== "string" ||
            sha256(canonical) !== output.digest
          ) {
            failure = "OUTPUT_DIGEST_MISMATCH";
          } else {
            serialized = input.writer.serializeJson(value);
          }
        }
      } catch {
        failure = "OUTPUT_READ_FAILED";
      }
    }
    const actualBytes = serialized?.bytes ?? 0;
    const truncated =
      failure !== null ||
      actualBytes > input.limits.maxFileBytes ||
      nodeBytes + actualBytes > WORKFLOW_DIAGNOSTICS_OUTPUT_NODE_BYTES ||
      actualBytes > input.writer.remainingBytes;
    const artifactPath = artifactPathForOutput(
      input.meta.nodeId,
      name,
      truncated,
    );
    if (truncated) {
      const preview = serialized?.text ?? "";
      const marker = {
        truncated: true,
        reason:
          failure ??
          (actualBytes > input.limits.maxFileBytes
            ? "OUTPUT_ARTIFACT_LIMIT"
            : "OUTPUT_NODE_BUDGET_EXCEEDED"),
        outputName: name,
        hostBytes: output.bytes,
        hostDigest: output.digest,
        artifactBytes: actualBytes,
        preview: boundedTail(preview, input.limits.outputPreviewBytes),
      };
      const written = await input.writer.writeJson(
        artifactPath,
        marker,
        input.limits.maxFileBytes,
      );
      if (!written) {
        input.writer.warn(
          `${input.meta.nodeId}/${name}: output preview could not be retained.`,
        );
        continue;
      }
    } else {
      const written = await input.writer.writeExactText(
        artifactPath,
        serialized!.text,
      );
      if (!written) {
        input.writer.warn(
          `${input.meta.nodeId}/${name}: output could not be retained.`,
        );
        continue;
      }
      nodeBytes += actualBytes;
    }
    descriptors.push(
      Object.freeze({
        name,
        contract: output.contract,
        bytes: output.bytes,
        digest: output.digest,
        artifactPath,
        truncated,
      }),
    );
  }
  return Object.freeze(descriptors);
}

async function writeAttemptDiagnostics(input: {
  readonly writer: ArtifactWriter;
  readonly mode: DiagnosticMode;
  readonly run: WorkflowRunResult;
  readonly meta: NodeMeta;
  readonly sources: ReadonlyMap<string, WorkflowAttemptDiagnosticSource>;
  readonly limits: WorkflowDiagnosticsLimits;
}): Promise<string | null> {
  if (input.meta.nodeType !== "agent") {
    const hasSource = input.meta.attempts.some((attempt) =>
      input.sources.has(`${input.meta.nodeId}\0${attempt.index}`),
    );
    if (!hasSource) return null;
  }
  let latest: string | null = null;
  for (const attempt of input.meta.attempts) {
    latest = await writeAttemptArtifacts({
      writer: input.writer,
      mode: input.mode,
      run: input.run,
      meta: input.meta,
      attemptIndex: attempt.index,
      source: input.sources.get(`${input.meta.nodeId}\0${attempt.index}`),
      limits: input.limits,
    });
  }
  return latest;
}

async function buildNodeEntries(input: {
  readonly writer: ArtifactWriter;
  readonly plan: WorkflowPlan;
  readonly run: WorkflowRunResult;
  readonly resultReader: Pick<NodeResultStore, "readResult">;
  readonly sources: ReadonlyMap<string, WorkflowAttemptDiagnosticSource>;
  readonly mode: DiagnosticMode;
  readonly limits: WorkflowDiagnosticsLimits;
}): Promise<readonly StageIndexEntry[]> {
  const nodes = nodeMap(input.run);
  const planNodes = new Map(input.plan.nodes.map((node) => [node.id, node]));
  const entries: StageIndexEntry[] = [];
  for (const nodeId of artifactNodeOrder(input.plan, input.run)) {
    const meta = nodes.get(nodeId)!;
    const planNode = planNodes.get(nodeId);
    if (planNode === undefined) {
      artifactError("DIAGNOSTIC_PLAN_INVALID", `Missing plan node ${nodeId}.`);
    }
    await writeNodeMeta(input.writer, meta);
    const outputs = await writeNodeOutputs({
      writer: input.writer,
      meta,
      resultReader: input.resultReader,
      limits: input.limits,
    });
    const diagnosticsPath = await writeAttemptDiagnostics({
      writer: input.writer,
      mode: input.mode,
      run: input.run,
      meta,
      sources: input.sources,
      limits: input.limits,
    });
    const runtime = runtimeForAttempt(meta, input.sources);
    const currentRuntime =
      meta.currentAttempt > 0 ? runtime.get(meta.currentAttempt) : undefined;
    entries.push(
      Object.freeze({
        nodeId,
        type: nodeType(planNode),
        status: meta.status,
        activation: activationLabel(meta),
        currentAttempt: meta.currentAttempt > 0 ? meta.currentAttempt : null,
        backend: currentRuntime?.backend ?? null,
        modelRole: currentRuntime?.modelRole ?? null,
        model: currentRuntime?.model ?? null,
        route: currentRuntime?.route ?? null,
        cliVersion: currentRuntime?.cliVersion ?? null,
        startedAt: meta.startedAt,
        finishedAt: meta.finishedAt,
        executionMs: meta.timing.executionMs,
        outputs,
        error:
          meta.error === null
            ? null
            : Object.freeze({ phase: meta.error.phase, code: meta.error.code }),
        diagnosticsPath,
      }),
    );
  }
  return Object.freeze(entries);
}

function safeArtifactName(value: string): string {
  if (
    value.length === 0 ||
    value.length > 100 ||
    value === "." ||
    value === ".." ||
    value.includes("..") ||
    !/^[A-Za-z0-9._-]+$/.test(value)
  ) {
    artifactError("DIAGNOSTIC_TARGET_INVALID", "Artifact name is invalid.");
  }
  return value;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function assertSafeTarget(root: string, target: string): Promise<void> {
  const relativePath = relative(root, target);
  if (
    relativePath.length === 0 ||
    relativePath.startsWith("..") ||
    isAbsolute(relativePath)
  ) {
    artifactError(
      "DIAGNOSTIC_TARGET_INVALID",
      "Artifact target escaped its diagnostics root.",
    );
  }
  if (!(await pathExists(target))) return;
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    artifactError(
      "DIAGNOSTIC_TARGET_INVALID",
      "Artifact target must be a real directory.",
    );
  }
}

async function publishStagingDirectory(input: {
  readonly staging: string;
  readonly target: string;
}): Promise<void> {
  if (await pathExists(input.target)) {
    artifactError(
      "DIAGNOSTIC_TARGET_INVALID",
      "The immutable artifact target already exists.",
    );
  }
  await rename(input.staging, input.target);
}

function workflowManifest(
  input: WorkflowDiagnosticsBuildInput,
  createdAt: string,
) {
  return Object.freeze({
    version: 1,
    workflowRunId: input.run.workflowRunId,
    workflowId: input.run.workflowId,
    workflowVersion: input.run.workflowVersion,
    planDigest: input.run.planDigest,
    schemaVersion: 2,
    diagnosticMode: input.mode,
    runtime: input.plan.runtime,
    trigger: input.manifest.trigger,
    repository: input.manifest.repository,
    pullRequestNumber: input.manifest.pullRequestNumber,
    snapshot: input.manifest.snapshot,
    backend: input.run.route.backend,
    models: input.manifest.models,
    maxParallelNodes: input.run.maxParallelNodes,
    serial: input.run.serial,
    plannedNodeIds: input.plan.evaluationOrder,
    createdAt,
  });
}

export async function writeWorkflowDiagnosticsArtifact(
  input: WorkflowDiagnosticsBuildInput,
): Promise<WorkflowDiagnosticsArtifactResult> {
  if (!isAbsolute(input.diagnosticsRoot)) {
    artifactError(
      "DIAGNOSTIC_TARGET_INVALID",
      "The diagnostics root must be absolute.",
    );
  }
  const root = resolve(input.diagnosticsRoot);
  const normalizedLimits = normalizeLimits(input.limits);
  const limits =
    input.mode === "full" && input.limits?.commandTailBytes === undefined
      ? Object.freeze({
          ...normalizedLimits,
          commandTailBytes: WORKFLOW_DIAGNOSTICS_FULL_COMMAND_TAIL_BYTES,
        })
      : normalizedLimits;
  const artifactName = safeArtifactName(
    input.artifactName ?? WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME,
  );
  const id = safeArtifactName(input.artifactBuildId ?? randomUUID());
  const target = join(root, `${artifactName}-${id}`);
  const clock = input.clock ?? { now: () => new Date() };
  const now = clock.now();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    artifactError("DIAGNOSTIC_CLOCK_INVALID", "Diagnostic clock is invalid.");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    artifactError(
      "DIAGNOSTIC_TARGET_INVALID",
      "The diagnostics root must be a real directory.",
    );
  }
  await assertSafeTarget(root, target);
  const rawSources = attemptSources(input.sources);

  const staging = await mkdtemp(join(root, `.${artifactName}.tmp-`));
  const writer = new ArtifactWriter({
    mode: input.mode,
    staging,
    limits,
    secrets: input.secrets ?? [],
  });
  const sources = validateSourceAuthority(
    rawSources,
    input.plan,
    input.run,
    writer,
  );
  try {
    await writer.writeRequiredJson(
      "workflow.json",
      workflowManifest(input, now.toISOString()),
    );
    if (input.gatewaySummary !== undefined) {
      await writer.writeJson("gateway-summary.json", input.gatewaySummary);
    }
    if (input.dependencyPreparation !== undefined) {
      await writer.writeRequiredJson(
        "dependency-preparation.json",
        input.dependencyPreparation,
        limits.maxFileBytes,
      );
    }
    const entries = await buildNodeEntries({
      writer,
      plan: input.plan,
      run: input.run,
      resultReader: input.resultReader,
      sources,
      mode: input.mode,
      limits,
    });
    const stages: StagesIndex = Object.freeze({
      version: 1,
      workflowRunId: input.run.workflowRunId,
      status: stageStatus(input.run, input.run.nodes),
      nodes: Object.freeze(entries),
    });
    await writer.writeRequiredJson("stages.json", stages, limits.maxFileBytes);
    const plannedNames = Object.freeze(
      [...new Set([...writer.artifactNames, "summary.md"])].sort(),
    );
    const orderedSources = input.plan.evaluationOrder.flatMap((nodeId) =>
      [...sources.values()]
        .filter((source) => source.nodeId === nodeId)
        .sort((left, right) => left.attempt - right.attempt),
    );
    const summary = renderSummary({
      redact: githubRedactor(input.secrets ?? []),
      mode: input.mode,
      plan: input.plan,
      run: input.run,
      manifest: input.manifest,
      stages,
      artifactNames: plannedNames,
      sources: orderedSources,
      complete: !writer.incomplete,
      warnings: writer.warnings,
      redactions: writer.redactionCount,
    });
    await writer.writeRequiredText(
      "summary.md",
      summary,
      limits.maxSummaryBytes,
    );
    await input.hooks?.beforePublish?.(staging, target);
    await publishStagingDirectory({ staging, target });
    await input.hooks?.afterPublish?.(target);
    const artifactNames = Object.freeze([...writer.artifactNames].sort());
    const warnings = Object.freeze([...writer.warnings]);
    return Object.freeze({
      version: 1,
      complete: !writer.incomplete,
      mode: input.mode,
      diagnosticDir: target,
      manifestPath: join(target, "workflow.json"),
      stagesPath: join(target, "stages.json"),
      summaryPath: join(target, "summary.md"),
      artifactNames,
      fileCount: artifactNames.length,
      totalBytes: writer.usedBytes,
      redactionCount: writer.redactionCount,
      warnings,
      upload: Object.freeze({
        condition: "always()",
        name: `agent-diagnostics-${input.run.workflowRunId}`.replace(
          /[^A-Za-z0-9._-]/g,
          "-",
        ),
        path: target,
        ifNoFilesFound: "warn",
        retentionDays: WORKFLOW_DIAGNOSTICS_RETENTION_DAYS,
      }),
    });
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof WorkflowDiagnosticsArtifactError) throw error;
    throw new WorkflowDiagnosticsArtifactError(
      "DIAGNOSTIC_BUILD_FAILED",
      "Workflow diagnostics could not be built.",
    );
  }
}

export async function writeWorkflowDiagnosticsBestEffort(
  input: WorkflowDiagnosticsBuildInput,
): Promise<WorkflowDiagnosticsBestEffortResult> {
  try {
    const artifact = await writeWorkflowDiagnosticsArtifact(input);
    return Object.freeze({
      artifact,
      warnings: artifact.complete ? Object.freeze([]) : artifact.warnings,
    });
  } catch (error) {
    const code =
      error instanceof WorkflowDiagnosticsArtifactError
        ? error.code
        : "DIAGNOSTIC_BUILD_FAILED";
    return Object.freeze({
      artifact: null,
      warnings: Object.freeze([code]),
    });
  }
}
