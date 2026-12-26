/**
 * Per-run artifact store for the backend-neutral agent runner.
 *
 * A writer owns exactly one unique run directory and is the only component
 * that writes normalized events, the final result manifest, the safe
 * effective-config summary and (optionally) filtered native capture.
 *
 * Boundary with the runner:
 * - adapters emit only `BackendEvent` values through `appendBackendEvent`;
 * - the runner owns the `run.started` / `run.finished` events, emitted by
 *   `start()` and `finalize()` respectively;
 * - reading is scoped to the writer's own run id/directory, so it can never
 *   pick up a stale run or a legacy fixed file name.
 *
 * Durability rules:
 * - `start()` creates the run directory *exclusively* and writes a
 *   `run.meta.json` marker, so two writers can never share (or symlink into)
 *   one directory and interleave their streams. Recovery (`recovery: true`)
 *   opens an existing directory only after verifying the marker identity;
 * - `events.jsonl` is append-only and each line carries a monotonic `seq` and
 *   a host timestamp, so a crash still leaves useful, ordered records;
 * - `finalize()` seals the writer immediately: later event/native/config
 *   writes are rejected, in-flight writes are drained and `run.finished` is
 *   the final event of the stream;
 * - `result.json` and `effective-config.json` are written with tmp + rename
 *   and the writer removes its own temporary files on failure;
 * - every write is bounded by `writeTimeoutMs`; a timeout (like any other
 *   write failure) is sticky and stops the stream instead of pretending the
 *   artifact was stored;
 * - a failed append is sticky: once a stream cannot be written it stops
 *   buffering and every later append fails with the same error.
 */
import { randomUUID } from "crypto";
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "fs/promises";
import { dirname, join } from "path";
import { z } from "zod";

import {
  ContractValidationError,
  backendIdSchema,
  contractErrorFromZod,
  identifierSchema,
  isRunnerOwnedEventKind,
  jsonValueSchema,
  parseAgentRunOutcome,
  parseBackendEvent,
} from "../contracts";
import type { AgentRunOutcome, BackendEvent, BackendId } from "../contracts";

export const ARTIFACT_SCHEMA_VERSION = 1;

const RUN_DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const EVENTS_FILE_NAME = "events.jsonl";
const RESULT_FILE_NAME = "result.json";
const EFFECTIVE_CONFIG_FILE_NAME = "effective-config.json";
const RUN_META_FILE_NAME = "run.meta.json";
const PRIVATE_DIR_NAME = "private";
const NATIVE_FILE_NAME = "native.jsonl";

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FORBIDDEN_IO_CHARACTERS = /[\u0000\n\r]/;
const REDACTED = "[REDACTED]";

const EVENTS_WRITE_WARNING = "events artifact write failed";
const NATIVE_WRITE_WARNING = "native artifact write failed (non-critical)";

/** Bound applied to each filesystem write when no override is supplied. */
export const DEFAULT_WRITE_TIMEOUT_MS = 30_000;

/* --------------------------------------------------------------------------
 * Small injectable filesystem surface (no framework)
 * ------------------------------------------------------------------------ */

export interface ArtifactFileSystem {
  mkdir(
    path: string,
    options: { recursive: boolean; mode: number },
  ): Promise<void>;
  appendFile(
    path: string,
    data: string,
    options: { mode: number },
  ): Promise<void>;
  writeFile(
    path: string,
    data: string,
    options: { mode: number },
  ): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(
    path: string,
    options: { force: true; recursive?: boolean },
  ): Promise<void>;
  readFile(path: string, options: { encoding: "utf8" }): Promise<string>;
}

export function createNodeArtifactFileSystem(): ArtifactFileSystem {
  return {
    async mkdir(path, options) {
      await mkdir(path, options);
    },
    appendFile: (path, data, options) => appendFile(path, data, options),
    writeFile: (path, data, options) => writeFile(path, data, options),
    rename: (oldPath, newPath) => rename(oldPath, newPath),
    rm: (path, options) => rm(path, options),
    readFile: (path, options) => readFile(path, options),
  };
}

/* --------------------------------------------------------------------------
 * Errors
 * ------------------------------------------------------------------------ */

export type ArtifactWriterErrorCode =
  | "ARTIFACT_WRITE_ERROR"
  | "INVALID_INPUT"
  | "UNSUPPORTED_POLICY";

export interface ArtifactWriterErrorOptions {
  readonly cause?: unknown;
  /**
   * A sticky error permanently stops the stream (mirroring a real write
   * failure). A non-sticky error rejects a single record but leaves the
   * stream usable.
   */
  readonly sticky?: boolean;
}

export class ArtifactWriterError extends Error {
  readonly code: ArtifactWriterErrorCode;
  readonly sticky: boolean;

  constructor(
    code: ArtifactWriterErrorCode,
    message: string,
    options?: ArtifactWriterErrorOptions,
  ) {
    // Never expose filesystem/redactor errors: they may embed secret values.
    super(message);
    this.name = "ArtifactWriterError";
    this.code = code;
    this.sticky = options?.sticky ?? false;
  }
}

/* --------------------------------------------------------------------------
 * Limits, redaction and effective-config summary
 * ------------------------------------------------------------------------ */

export interface ArtifactLimits {
  /** Maximum size of one serialized events.jsonl line. */
  readonly maxEventBytes: number;
  /** Maximum total size of events.jsonl. */
  readonly maxEventTotalBytes: number;
  /** Maximum size of one serialized native.jsonl line. */
  readonly maxNativeBytes: number;
  /** Maximum total size of native.jsonl. */
  readonly maxNativeTotalBytes: number;
  /** Maximum size of effective-config.json. */
  readonly maxEffectiveConfigBytes: number;
}

export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = {
  maxEventBytes: 64 * 1024,
  maxEventTotalBytes: 8 * 1024 * 1024,
  maxNativeBytes: 64 * 1024,
  maxNativeTotalBytes: 8 * 1024 * 1024,
  maxEffectiveConfigBytes: 256 * 1024,
};

const LIMIT_KEYS: readonly (keyof ArtifactLimits)[] = [
  "maxEventBytes",
  "maxEventTotalBytes",
  "maxNativeBytes",
  "maxNativeTotalBytes",
  "maxEffectiveConfigBytes",
];

/**
 * Scrubs known credentials from JSON-compatible values on top of the default
 * structural filter. Also called with each object key as a string: return the
 * key unchanged to retain it; any other return value drops that entry (keys
 * are never renamed, avoiding collisions). Implementations must therefore
 * support string inputs, including known credentials embedded in dynamic keys.
 * This is not a general-purpose secret scanner.
 */
export type ArtifactRedactor = (value: unknown) => unknown;

export type EffectiveConfigSource =
  | "managed-install"
  | "preinstalled"
  | "explicit-path"
  | "sdk-runtime";

const versionTextSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !FORBIDDEN_IO_CHARACTERS.test(value),
    "must not contain NUL, CR or LF characters",
  );

/**
 * The only accepted shape for the effective-config summary. It records the
 * backend, non-secret source category, versions and capabilities. It cannot
 * carry a prompt, argv, or secret configuration because the object is strict.
 */
export const effectiveConfigSummarySchema = z
  .object({
    schemaVersion: z.literal(1),
    backend: backendIdSchema,
    versions: z
      .object({
        backendVersion: versionTextSchema.optional(),
        sdkPackage: versionTextSchema.optional(),
        sdkVersion: versionTextSchema.optional(),
      })
      .strict(),
    sources: z
      .array(
        z.enum([
          "managed-install",
          "preinstalled",
          "explicit-path",
          "sdk-runtime",
        ]),
      )
      .min(1),
    capabilities: z.array(identifierSchema),
  })
  .strict();

export type EffectiveConfigSummary = z.infer<
  typeof effectiveConfigSummarySchema
>;

const runStartInfoSchema = z
  .object({
    backendVersion: versionTextSchema.optional(),
    sdkPackage: versionTextSchema.optional(),
    sdkVersion: versionTextSchema.optional(),
  })
  .strict();

export interface RunStartInfo {
  readonly backendVersion?: string;
  readonly sdkPackage?: string;
  readonly sdkVersion?: string;
}

/* --------------------------------------------------------------------------
 * Persisted event and run-marker shapes
 * ------------------------------------------------------------------------ */

const persistedEventSchema = z
  .object({
    schemaVersion: z.literal(ARTIFACT_SCHEMA_VERSION),
    runId: z.string().min(1),
    seq: z.number().int().nonnegative(),
    timestamp: z.string().min(1),
    backend: backendIdSchema,
    kind: z.string().min(1),
    data: z.unknown(),
  })
  .strict();

export type PersistedArtifactEvent = z.infer<typeof persistedEventSchema>;

/**
 * Identity marker written once into a freshly created run directory. It binds
 * the directory to one run id and backend so recovery can never adopt a stale
 * or foreign directory.
 */
const runMetaSchema = z
  .object({
    schemaVersion: z.literal(ARTIFACT_SCHEMA_VERSION),
    runId: z.string().min(1),
    backend: backendIdSchema,
  })
  .strict();

/* --------------------------------------------------------------------------
 * Writer options and public interface
 * ------------------------------------------------------------------------ */

export type ArtifactPlatform = "linux" | "win32" | string;

/**
 * Native capture writes into a restricted `private/` directory. POSIX file
 * modes are a real permission boundary; Windows has no equivalent via
 * `chmod`, so capture stays unsupported there unless the caller attests that
 * the storage location was verified by the host (`host-verified`).
 */
export type PrivateStoragePolicy = "host-verified" | "unsupported";

export interface CreateArtifactWriterOptions {
  /** Parent directory; the unique run directory is created beneath it. */
  readonly root: string;
  readonly backend: BackendId;
  /** Override the generated run id (must be filesystem-safe). */
  readonly runId?: string;
  readonly redactor?: ArtifactRedactor;
  /** Host policy for managed full-mode events and outcomes only. */
  readonly sessionRedactor?: ArtifactRedactor;
  readonly limits?: Partial<ArtifactLimits>;
  /** Native capture is off by default. */
  readonly captureNative?: boolean;
  /** Reasoning/thinking fields are dropped by default. */
  readonly includeReasoning?: boolean;
  readonly platform?: ArtifactPlatform;
  readonly privateStorage?: PrivateStoragePolicy;
  readonly fileSystem?: ArtifactFileSystem;
  /** Injectable clock for deterministic tests. */
  readonly now?: () => Date;
  /**
   * Open an existing run directory instead of exclusively creating one. The
   * writer verifies the `run.meta.json` marker (run id + backend) before use
   * and never re-creates or truncates the directory.
   */
  readonly recovery?: boolean;
  /** Upper bound for a single filesystem write. Defaults to 30s. */
  readonly writeTimeoutMs?: number;
}

export interface ArtifactWriter {
  readonly runId: string;
  readonly runDir: string;
  readonly eventsFile: string;
  readonly resultFile: string;
  readonly nativeFile: string;
  readonly effectiveConfigFile: string;
  readonly runMetaFile: string;

  /**
   * Creates (or, with `recovery: true`, verifies) the run directory and writes
   * the runner-owned `run.started` event for a fresh run.
   */
  start(info?: RunStartInfo): Promise<void>;
  /** Appends one adapter event. Rejects runner-owned event kinds. */
  appendBackendEvent(event: BackendEvent): Promise<void>;
  /** Appends a filtered native record. No-op returning `false` when disabled. */
  appendNative(record: unknown): Promise<boolean>;
  /** Writes the safe effective-config summary atomically. */
  writeEffectiveConfig(config: EffectiveConfigSummary): Promise<void>;
  /**
   * Unique finalization: seals the writer, drains in-flight writes, appends
   * `run.finished` once as the final event, writes `result.json` atomically
   * and returns the persisted outcome. Repeated calls return the committed
   * outcome; after a `result.json` failure the same validated outcome can be
   * retried, but a different outcome is rejected so `run.finished` and
   * `result.json` can never disagree.
   */
  finalize(outcome: AgentRunOutcome): Promise<AgentRunOutcome>;

  /** Reads this run's own `result.json` (never an arbitrary older run). */
  readResult(): Promise<AgentRunOutcome | null>;
  /** Reads this run's own `events.jsonl` (never an arbitrary older run). */
  readEvents(): Promise<PersistedArtifactEvent[]>;
}

/* --------------------------------------------------------------------------
 * Factory
 * ------------------------------------------------------------------------ */

export function createArtifactWriter(
  options: CreateArtifactWriterOptions,
): ArtifactWriter {
  return new RunArtifactWriter(options);
}

type WriterState = "new" | "started" | "finalizing" | "finalized";

class RunArtifactWriter implements ArtifactWriter {
  readonly runId: string;
  readonly runDir: string;
  readonly eventsFile: string;
  readonly resultFile: string;
  readonly nativeFile: string;
  readonly effectiveConfigFile: string;
  readonly runMetaFile: string;

  private readonly root: string;
  private readonly backend: BackendId;
  private readonly limits: ArtifactLimits;
  private readonly sessionRedactor?: ArtifactRedactor;
  private readonly redactor?: ArtifactRedactor;
  private readonly fileSystem: ArtifactFileSystem;
  private readonly now: () => Date;
  private readonly captureNative: boolean;
  private readonly includeReasoning: boolean;
  private readonly recovery: boolean;
  private readonly writeTimeoutMs: number;
  private readonly privateDir: string;

  private state: WriterState = "new";
  private finalOutcome: AgentRunOutcome | null = null;
  private finalizePromise: Promise<AgentRunOutcome> | null = null;
  /** The final outcome computed after the point of no return (run.finished). */
  private pendingFinal: AgentRunOutcome | null = null;
  /** The first validated input outcome, so retries cannot switch outcomes. */
  private firstValidatedOutcome: AgentRunOutcome | null = null;
  private finishedEventWritten = false;

  private eventSeq = 0;
  private eventBytes = 0;
  private eventPendingBytes = 0;
  private eventsTail: Promise<void> = Promise.resolve();
  private eventsFailure: ArtifactWriterError | null = null;

  private nativeSeq = 0;
  private nativeBytes = 0;
  private nativePendingBytes = 0;
  private nativeRecords = 0;
  private nativeTail: Promise<void> = Promise.resolve();
  private nativeFailure: ArtifactWriterError | null = null;
  private configTail: Promise<void> = Promise.resolve();
  private configFailure: ArtifactWriterError | null = null;

  constructor(options: CreateArtifactWriterOptions) {
    assertNonEmptyString(options.root, "artifact root");

    const backendResult = backendIdSchema.safeParse(options.backend);
    if (!backendResult.success) {
      throw contractErrorFromZod(
        backendResult.error,
        "invalid artifact backend",
      );
    }
    this.backend = backendResult.data;

    const now = options.now ?? (() => new Date());
    this.now = now;

    const runId = options.runId ?? createRunId(now());
    if (!RUN_ID_PATTERN.test(runId)) {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        "run id must be a filesystem-safe identifier",
      );
    }
    this.runId = runId;
    this.root = options.root;
    this.runDir = join(options.root, runId);
    this.eventsFile = join(this.runDir, EVENTS_FILE_NAME);
    this.resultFile = join(this.runDir, RESULT_FILE_NAME);
    this.effectiveConfigFile = join(this.runDir, EFFECTIVE_CONFIG_FILE_NAME);
    this.runMetaFile = join(this.runDir, RUN_META_FILE_NAME);
    this.privateDir = join(this.runDir, PRIVATE_DIR_NAME);
    this.nativeFile = join(this.privateDir, NATIVE_FILE_NAME);

    this.limits = { ...DEFAULT_ARTIFACT_LIMITS, ...options.limits };
    validateLimits(this.limits);
    this.sessionRedactor = options.sessionRedactor;
    this.redactor = options.redactor;
    this.fileSystem = options.fileSystem ?? createNodeArtifactFileSystem();
    this.recovery = options.recovery === true;

    const writeTimeoutMs = options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
    if (
      !Number.isFinite(writeTimeoutMs) ||
      !Number.isInteger(writeTimeoutMs) ||
      writeTimeoutMs <= 0
    ) {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        "writeTimeoutMs must be a positive integer",
      );
    }
    this.writeTimeoutMs = writeTimeoutMs;

    const platform = options.platform ?? process.platform;
    this.captureNative = options.captureNative === true;
    this.includeReasoning = options.includeReasoning === true;
    if (
      this.captureNative &&
      platform === "win32" &&
      options.privateStorage !== "host-verified"
    ) {
      throw new ArtifactWriterError(
        "UNSUPPORTED_POLICY",
        "native capture on Windows requires host-verified private storage",
      );
    }
  }

  async start(info: RunStartInfo = {}): Promise<void> {
    if (this.state !== "new") {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        "artifact writer has already been started",
      );
    }

    const started = parseRunStartInfo(this.redact(parseRunStartInfo(info)));

    if (this.recovery) {
      await this.verifyRecovery();
      this.state = this.finalOutcome === null ? "started" : "finalized";
      return;
    }

    // Exclusively create the directory (and the identity marker) before the
    // writer is considered started, so a pre-existing directory or symlink is
    // a clean rejection rather than a half-started writer.
    await this.createRunDirectory();
    this.state = "started";

    // Reserve seq 1 before yielding so a concurrently queued adapter event can
    // never be written before run.started.
    const seq = this.eventSeq + 1;
    const line = buildEventLine(
      this.runId,
      this.backend,
      seq,
      this.now(),
      "run.started",
      started,
    );
    const bytes = utf8Bytes(line);
    this.reserveEventBytes(bytes, seq);

    await this.enqueueEvents(() => this.writeEventsLine(line, bytes));
  }

  async appendBackendEvent(event: BackendEvent): Promise<void> {
    this.assertStarted("appendBackendEvent");
    if (this.eventsFailure) {
      throw this.eventsFailure;
    }

    const parsed = this.parseAdapterEvent(event);
    const data = this.redactSession(parsed.data);
    const seq = this.eventSeq + 1;
    const line = buildEventLine(
      this.runId,
      this.backend,
      seq,
      this.now(),
      parsed.kind,
      data,
    );
    const bytes = utf8Bytes(line);
    this.reserveEventBytes(bytes, seq);

    await this.enqueueEvents(() => this.writeEventsLine(line, bytes));
  }

  async appendNative(record: unknown): Promise<boolean> {
    this.assertStarted("appendNative");
    if (!this.captureNative) {
      return false;
    }
    if (this.nativeFailure) {
      throw this.nativeFailure;
    }

    const data = this.redact(record);
    const seq = this.nativeSeq + 1;
    const payload = {
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      runId: this.runId,
      seq,
      timestamp: this.now().toISOString(),
      backend: this.backend,
      data,
    };
    const line = serializeNdjsonLine(payload);
    const bytes = utf8Bytes(line);
    this.reserveNativeBytes(bytes, seq);

    await this.enqueueNative(() => this.writeNativeLine(line, bytes));
    this.nativeRecords += 1;
    return true;
  }

  async writeEffectiveConfig(config: EffectiveConfigSummary): Promise<void> {
    this.assertStarted("writeEffectiveConfig");

    const validated = parseEffectiveConfig(config);
    this.assertBackend(validated.backend);
    const redacted = parseEffectiveConfig(this.redact(validated));
    this.assertBackend(redacted.backend);
    assertNoSecretValues(redacted, "effective config");
    const content = `${JSON.stringify(redacted, null, 2)}\n`;
    if (utf8Bytes(content) > this.limits.maxEffectiveConfigBytes) {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        "effective config exceeds the size limit",
      );
    }
    // Register synchronously, before yielding, so finalize drains every
    // accepted config write. A failed write permanently fails this queue.
    const run = this.configTail.then(async () => {
      if (this.configFailure) throw this.configFailure;
      await this.writeAtomic(this.effectiveConfigFile, content);
    });
    const settled = run.catch((error: unknown) => {
      this.configFailure ??= this.normalizeWriteError(error);
      throw this.configFailure;
    });
    this.configTail = settled.catch(() => undefined);
    await settled;
  }

  async finalize(outcome: AgentRunOutcome): Promise<AgentRunOutcome> {
    if (this.state === "finalized") {
      // Unique finalization: never append a second run.finished or rewrite.
      return this.finalOutcome as AgentRunOutcome;
    }

    const validated = this.validateFinalOutcome(outcome);

    if (this.state === "finalizing") {
      if (
        this.firstValidatedOutcome === null ||
        !outcomesEqual(validated, this.firstValidatedOutcome)
      ) {
        throw new ArtifactWriterError(
          "INVALID_INPUT",
          "cannot finalize with a different outcome once finalization has begun",
          { sticky: true },
        );
      }
      if (this.finalizePromise) {
        // A concurrent finalize with the same outcome shares the commit.
        return this.finalizePromise;
      }
      return this.retryResultCommit();
    }

    this.assertStarted("finalize");
    // Seal immediately: no new events/native/config writes may slip in after
    // run.finished, even while the result commit is still in flight.
    this.state = "finalizing";
    this.firstValidatedOutcome = validated;
    const promise = this.doFinalize(validated);
    this.finalizePromise = promise;
    try {
      return await promise;
    } catch (error) {
      this.finalizePromise = null;
      if (this.pendingFinal === null && !this.finishedEventWritten) {
        // Nothing irreversible was committed; allow a clean retry.
        this.state = "started";
        this.firstValidatedOutcome = null;
      }
      throw error;
    }
  }

  private async doFinalize(
    validated: AgentRunOutcome,
  ): Promise<AgentRunOutcome> {
    // Redact everything that is caller-controlled *before* the irreversible
    // run.finished append, so a redactor failure cannot strand the writer.
    let redacted = this.redactOutcome(validated);

    // Drain all accepted writes before committing the final status.
    await this.eventsTail;
    await this.nativeTail;
    await this.configTail;
    if (this.configFailure) {
      redacted = downgradeForArtifactFailure(
        redacted,
        "effective config artifact write failed",
        "the effective config artifact could not be persisted",
      );
    }

    let eventsOk = this.eventsFailure === null;
    if (eventsOk && !this.finishedEventWritten) {
      try {
        await this.enqueueEvents(() => this.writeRunFinished(redacted));
        this.finishedEventWritten = true;
      } catch {
        // `enqueueEvents` records the sticky failure; the run failed to
        // persist a required artifact.
        eventsOk = false;
      }
      await this.eventsTail;
    }

    let final: AgentRunOutcome = {
      ...redacted,
      artifacts: this.buildArtifacts(eventsOk),
    };

    if (!eventsOk) {
      final = downgradeForEventsFailure(final);
    }
    if (this.captureNative && this.nativeFailure) {
      final = {
        ...final,
        warnings: appendWarning(final.warnings, NATIVE_WRITE_WARNING),
      };
    }

    this.pendingFinal = final;
    return this.commitResult(final);
  }

  private async retryResultCommit(): Promise<AgentRunOutcome> {
    const final = this.pendingFinal;
    if (final === null) {
      throw new ArtifactWriterError(
        "ARTIFACT_WRITE_ERROR",
        "finalization is not in a recoverable state",
        { sticky: true },
      );
    }
    const promise = this.commitResult(final);
    this.finalizePromise = promise;
    try {
      return await promise;
    } catch (error) {
      this.finalizePromise = null;
      throw error;
    }
  }

  private async commitResult(final: AgentRunOutcome): Promise<AgentRunOutcome> {
    await this.writeResult(final);
    this.state = "finalized";
    this.finalOutcome = final;
    this.pendingFinal = null;
    this.finalizePromise = null;
    return final;
  }

  async readResult(): Promise<AgentRunOutcome | null> {
    let text: string;
    try {
      text = await this.fileSystem.readFile(this.resultFile, {
        encoding: "utf8",
      });
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw this.normalizeWriteError(error);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "result file is not valid JSON",
      );
    }

    const outcome = this.validateFinalOutcome(parseAgentRunOutcome(parsed));
    for (const [key, value] of Object.entries(outcome.artifacts)) {
      const expected = {
        resultFile: this.resultFile,
        eventsFile: this.eventsFile,
        nativeFile: this.nativeFile,
      }[key];
      if (value !== undefined && value !== expected) {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "result artifact path does not match the current run",
        );
      }
    }
    return outcome;
  }

  async readEvents(): Promise<PersistedArtifactEvent[]> {
    let text: string;
    try {
      text = await this.fileSystem.readFile(this.eventsFile, {
        encoding: "utf8",
      });
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw this.normalizeWriteError(error);
    }
    return parseEventLines(text, this.runId, this.backend);
  }

  /* ------------------------------------------------------------------------
   * Run directory lifecycle
   * ---------------------------------------------------------------------- */

  private async createRunDirectory(): Promise<void> {
    await this.withTimeout(
      this.fileSystem.mkdir(this.root, {
        recursive: true,
        mode: RUN_DIR_MODE,
      }),
      "prepare artifact root",
    );
    try {
      // `recursive: false` is the exclusivity boundary: it fails if the run
      // directory already exists, including when the path is a (possibly
      // dangling) symlink.
      await this.withTimeout(
        this.fileSystem.mkdir(this.runDir, {
          recursive: false,
          mode: RUN_DIR_MODE,
        }),
        "create run directory",
      );
    } catch (error) {
      if (isAlreadyExists(error)) {
        throw new ArtifactWriterError(
          "INVALID_INPUT",
          "run directory already exists or is not an exclusive directory",
          { cause: error },
        );
      }
      throw this.normalizeWriteError(error);
    }

    const marker = `${JSON.stringify(
      {
        schemaVersion: ARTIFACT_SCHEMA_VERSION,
        runId: this.runId,
        backend: this.backend,
      },
      null,
      2,
    )}\n`;
    await this.writeAtomic(this.runMetaFile, marker);
  }

  private async verifyRecovery(): Promise<void> {
    let text: string;
    try {
      text = await this.fileSystem.readFile(this.runMetaFile, {
        encoding: "utf8",
      });
    } catch (error) {
      if (isNotFound(error)) {
        throw new ArtifactWriterError(
          "INVALID_INPUT",
          "cannot recover: run marker is missing",
          { cause: error },
        );
      }
      throw this.normalizeWriteError(error);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        "cannot recover: run marker is not valid JSON",
      );
    }

    const result = runMetaSchema.safeParse(parsed);
    if (!result.success) {
      throw contractErrorFromZod(result.error, "invalid run marker");
    }
    if (result.data.runId !== this.runId) {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        "cannot recover: run marker run id does not match",
      );
    }
    if (result.data.backend !== this.backend) {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        "cannot recover: run marker backend does not match",
      );
    }

    await this.hydrateFromExisting();
  }

  private async readStored(path: string): Promise<string | null> {
    try {
      return await this.fileSystem.readFile(path, { encoding: "utf8" });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw this.normalizeWriteError(error);
    }
  }

  private async hydrateFromExisting(): Promise<void> {
    const text = await this.readStored(this.eventsFile);
    const events = parseEventLines(text ?? "", this.runId, this.backend);
    this.eventSeq = events.at(-1)?.seq ?? 0;
    this.eventBytes = utf8Bytes(text ?? "");
    const finished = events.find((event) => event.kind === "run.finished");

    // Validate every existing artifact, even when native capture is disabled.
    const configText = await this.readStored(this.effectiveConfigFile);
    if (configText !== null) {
      const config = parseEffectiveConfig(parseStoredJson(configText));
      this.assertBackend(config.backend);
    }
    const nativeText = await this.readStored(this.nativeFile);
    if (nativeText !== null) {
      const records = parseNativeLines(nativeText, this.runId, this.backend);
      this.nativeRecords = records.length;
      this.nativeSeq = records.at(-1)?.seq ?? 0;
      this.nativeBytes = utf8Bytes(nativeText);
    }

    const result = await this.readResult();
    if (finished) {
      const expected = result && {
        status: result.status,
        conclusion: result.conclusion,
        phase: result.phase,
        durationMs: result.durationMs,
      };
      if (
        result === null ||
        stableStringify(finished.data) !== stableStringify(expected)
      ) {
        throw new ArtifactWriterError(
          "INVALID_INPUT",
          "cannot recover: run.finished has no matching committed result",
        );
      }
    }
    if (result !== null) {
      if (result.artifacts.eventsFile !== undefined && !finished) {
        throw new ArtifactWriterError(
          "INVALID_INPUT",
          "cannot recover: committed result has no matching run.finished",
        );
      }
      if (
        result.artifacts.nativeFile !== undefined &&
        this.nativeRecords === 0
      ) {
        throw new ArtifactWriterError(
          "INVALID_INPUT",
          "cannot recover: committed native artifact is missing",
        );
      }
      this.finalOutcome = result;
    } else if (events.length === 0) {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        "cannot recover: run.started is missing",
      );
    }
    this.finishedEventWritten = finished !== undefined;
  }

  /* ------------------------------------------------------------------------
   * Internal helpers
   * ---------------------------------------------------------------------- */

  private assertStarted(operation: string): void {
    if (this.state !== "started") {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        `${operation} requires a started artifact writer`,
      );
    }
  }

  private validateFinalOutcome(outcome: AgentRunOutcome): AgentRunOutcome {
    const validated = parseAgentRunOutcome(outcome);
    if (validated.runId !== this.runId) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "outcome.runId does not match the artifact writer run",
      );
    }
    this.assertBackend(validated.backend);
    return validated;
  }

  private assertBackend(backend: BackendId): void {
    if (backend !== this.backend) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "artifact backend does not match the writer",
      );
    }
  }

  private parseAdapterEvent(event: BackendEvent): BackendEvent {
    const kind = (event as { kind?: unknown } | null | undefined)?.kind;
    if (typeof kind === "string" && isRunnerOwnedEventKind(kind)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        `the runner owns event kind ${kind}; adapters must not append it`,
      );
    }
    const parsed = parseBackendEvent(event);
    if (parsed.kind === "session.started")
      this.assertBackend(parsed.data.session.backend);
    return parsed;
  }

  /**
   * Unified redaction applied to every persisted artifact: the default
   * structural filter (sensitive keys -> `[REDACTED]`, secret-looking values
   * -> `[REDACTED]`, reasoning fields dropped) followed by the caller's
   * credential redactor.
   */
  private redact(value: unknown): unknown {
    const filtered = filterSensitiveValue(value, this.includeReasoning);
    if (!this.redactor) {
      return filtered;
    }
    try {
      return filterSensitiveValue(
        this.redactDynamicKeys(this.redactor(filtered)),
        this.includeReasoning,
      );
    } catch (error) {
      throw new ArtifactWriterError(
        "ARTIFACT_WRITE_ERROR",
        "artifact redactor failed",
        { cause: error, sticky: false },
      );
    }
  }

  private redactDynamicKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((child) => this.redactDynamicKeys(child));
    }
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => this.redactor!(key) === key)
        .map(([key, child]) => [key, this.redactDynamicKeys(child)]),
    );
  }

  private redactSession(value: unknown): unknown {
    if (!this.sessionRedactor) return this.redact(value);
    try {
      return this.sessionRedactor(value);
    } catch (cause) {
      throw new ArtifactWriterError(
        "ARTIFACT_WRITE_ERROR",
        "Session redaction failed",
        { cause, sticky: false },
      );
    }
  }

  private redactOutcome(outcome: AgentRunOutcome): AgentRunOutcome {
    // Paths are writer-owned and replaced at commit. All caller-controlled
    // fields, including metadata, session and cleanup errors, pass the filter.
    return this.validateFinalOutcome(
      parseAgentRunOutcome(this.redactSession({ ...outcome, artifacts: {} })),
    );
  }

  private reserveEventBytes(bytes: number, seq: number): void {
    if (bytes > this.limits.maxEventBytes) {
      throw new ArtifactWriterError(
        "ARTIFACT_WRITE_ERROR",
        "event exceeds the per-event size limit",
        { sticky: false },
      );
    }
    if (
      this.eventBytes + this.eventPendingBytes + bytes >
      this.limits.maxEventTotalBytes
    ) {
      const error = new ArtifactWriterError(
        "ARTIFACT_WRITE_ERROR",
        "events artifact exceeds the total size limit",
        { sticky: true },
      );
      this.eventsFailure = error;
      throw error;
    }
    this.eventSeq = seq;
    this.eventPendingBytes += bytes;
  }

  private reserveNativeBytes(bytes: number, seq: number): void {
    if (bytes > this.limits.maxNativeBytes) {
      throw new ArtifactWriterError(
        "ARTIFACT_WRITE_ERROR",
        "native record exceeds the per-record size limit",
        { sticky: false },
      );
    }
    if (
      this.nativeBytes + this.nativePendingBytes + bytes >
      this.limits.maxNativeTotalBytes
    ) {
      const error = new ArtifactWriterError(
        "ARTIFACT_WRITE_ERROR",
        "native artifact exceeds the total size limit",
        { sticky: true },
      );
      this.nativeFailure = error;
      throw error;
    }
    this.nativeSeq = seq;
    this.nativePendingBytes += bytes;
  }

  private async writeEventsLine(line: string, bytes: number): Promise<void> {
    if (this.eventsFailure) {
      throw this.eventsFailure;
    }
    await this.withTimeout(
      this.fileSystem.appendFile(this.eventsFile, line, {
        mode: FILE_MODE,
      }),
      "append event",
    );
    this.eventBytes += bytes;
    this.eventPendingBytes -= bytes;
  }

  private async writeNativeLine(line: string, bytes: number): Promise<void> {
    if (this.nativeFailure) {
      throw this.nativeFailure;
    }
    await this.withTimeout(
      this.fileSystem.mkdir(this.privateDir, {
        recursive: true,
        mode: RUN_DIR_MODE,
      }),
      "prepare native directory",
    );
    await this.withTimeout(
      this.fileSystem.appendFile(this.nativeFile, line, {
        mode: FILE_MODE,
      }),
      "append native record",
    );
    this.nativeBytes += bytes;
    this.nativePendingBytes -= bytes;
  }

  private async writeRunFinished(outcome: AgentRunOutcome): Promise<void> {
    const seq = this.eventSeq + 1;
    const line = buildEventLine(
      this.runId,
      this.backend,
      seq,
      this.now(),
      "run.finished",
      {
        status: outcome.status,
        conclusion: outcome.conclusion,
        phase: outcome.phase,
        durationMs: outcome.durationMs,
      },
    );
    const bytes = utf8Bytes(line);
    this.reserveEventBytes(bytes, seq);
    await this.writeEventsLine(line, bytes);
  }

  private enqueueEvents(operation: () => Promise<void>): Promise<void> {
    if (this.eventsFailure) {
      return Promise.reject(this.eventsFailure);
    }
    const run = this.eventsTail.then(operation);
    const settled = run.then(
      () => undefined,
      (error: unknown) => {
        const normalized = this.normalizeWriteError(error);
        if (normalized.sticky && this.eventsFailure === null) {
          this.eventsFailure = normalized;
        }
        throw normalized;
      },
    );
    this.eventsTail = settled.then(
      () => undefined,
      () => undefined,
    );
    return settled;
  }

  private enqueueNative(operation: () => Promise<void>): Promise<void> {
    if (this.nativeFailure) {
      return Promise.reject(this.nativeFailure);
    }
    const run = this.nativeTail.then(operation);
    const settled = run.then(
      () => undefined,
      (error: unknown) => {
        const normalized = this.normalizeWriteError(error);
        if (normalized.sticky && this.nativeFailure === null) {
          this.nativeFailure = normalized;
        }
        throw normalized;
      },
    );
    this.nativeTail = settled.then(
      () => undefined,
      () => undefined,
    );
    return settled;
  }

  private normalizeWriteError(error: unknown): ArtifactWriterError {
    if (error instanceof ArtifactWriterError) {
      return error;
    }
    return new ArtifactWriterError(
      "ARTIFACT_WRITE_ERROR",
      "artifact write failed",
      { cause: error, sticky: true },
    );
  }

  private buildArtifacts(eventsOk: boolean): AgentRunOutcome["artifacts"] {
    const artifacts: {
      resultFile?: string;
      eventsFile?: string;
      nativeFile?: string;
    } = { resultFile: this.resultFile };
    if (eventsOk) {
      artifacts.eventsFile = this.eventsFile;
    }
    if (
      this.captureNative &&
      this.nativeFailure === null &&
      this.nativeRecords > 0
    ) {
      artifacts.nativeFile = this.nativeFile;
    }
    return artifacts;
  }

  private async writeResult(outcome: AgentRunOutcome): Promise<void> {
    const content = `${JSON.stringify(outcome, null, 2)}\n`;
    await this.writeAtomic(this.resultFile, content);
  }

  private async writeAtomic(target: string, content: string): Promise<void> {
    const directory = dirname(target);
    const temporary = `${target}.tmp-${randomUUID()}`;
    let pendingWrite: Promise<void> | undefined;
    try {
      await this.withTimeout(
        this.fileSystem.mkdir(directory, {
          recursive: true,
          mode: RUN_DIR_MODE,
        }),
        "prepare artifact directory",
      );
      pendingWrite = this.fileSystem.writeFile(temporary, content, {
        mode: FILE_MODE,
      });
      await this.withTimeout(pendingWrite, "write artifact");
      await this.withTimeout(
        this.fileSystem.rename(temporary, target),
        "commit artifact",
      );
    } catch (error) {
      // Best-effort, bounded removal of our own temporary file; a cleanup
      // failure must not mask the original write error.
      // A timed-out write is not cancelled by Promise.race. Remove only this
      // exact generated temp again when the underlying operation settles.
      if (pendingWrite) {
        void pendingWrite.then(
          () => this.safeRemove(temporary),
          () => this.safeRemove(temporary),
        );
      }
      await this.safeRemove(temporary);
      if (error instanceof ArtifactWriterError) {
        throw error;
      }
      throw new ArtifactWriterError(
        "ARTIFACT_WRITE_ERROR",
        "failed to persist artifact atomically",
        { cause: error, sticky: true },
      );
    }
  }

  private async safeRemove(target: string): Promise<void> {
    try {
      await this.withTimeout(
        this.fileSystem.rm(target, { force: true }),
        "remove temporary artifact",
      );
    } catch {
      /* ignore: the temporary file is ours and removal is best effort */
    }
  }

  /**
   * Bounds a filesystem operation with `writeTimeoutMs`. A timeout is sticky
   * so a hung filesystem can never leave the writer buffering forever or
   * silently report a success it did not observe.
   */
  private withTimeout<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new ArtifactWriterError(
            "ARTIFACT_WRITE_ERROR",
            `${label} timed out`,
            { sticky: true },
          ),
        );
      }, this.writeTimeoutMs);
    });
    return Promise.race([operation, timeout])
      .catch((error: unknown) => {
        throw this.normalizeWriteError(error);
      })
      .finally(() => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      });
  }
}

/* --------------------------------------------------------------------------
 * Effective-config validation
 * ------------------------------------------------------------------------ */

function parseEffectiveConfig(input: unknown): EffectiveConfigSummary {
  const result = effectiveConfigSummarySchema.safeParse(input);
  if (!result.success) {
    throw contractErrorFromZod(result.error, "invalid effective config");
  }
  return result.data;
}

/* --------------------------------------------------------------------------
 * Unified redaction (default structural filter)
 * ------------------------------------------------------------------------ */

const SENSITIVE_KEYS = new Set([
  "apikey",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "authtoken",
  "token",
  "secret",
  "clientsecret",
  "password",
  "passwd",
  "pwd",
  "authorization",
  "cookie",
  "setcookie",
  "credential",
  "credentials",
  "privatekey",
  "bearer",
  "auth",
]);

const REASONING_KEYS = new Set([
  "reasoning",
  "reasoningcontent",
  "reasoningtext",
  "reasoningtype",
  "thinking",
  "chainofthought",
  "thought",
  "thoughts",
  "thoughtprocess",
]);

const SECRET_PREFIX_PATTERN =
  /^(?:sk-|pk-|pk_|rk_|ghp_|gho_|ghu_|ghs_|github_pat_|xox[abp]-|AKIA|ASIA)/i;
const JWT_PATTERN = /^eyJ[A-Za-z0-9_-]+\./;
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/**
 * Default structural redaction: known sensitive fields retain a redacted
 * value, but credential-shaped dynamic keys are dropped rather than renamed
 * (no collisions). Reasoning is omitted unless requested. Secret-looking
 * string values are replaced; this is not a general-purpose secret scanner.
 */
function filterSensitiveValue(
  value: unknown,
  includeReasoning: boolean,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => filterSensitiveValue(item, includeReasoning));
  }
  if (isPlainObject(value)) {
    const entries: [string, unknown][] = [];
    for (const [key, child] of Object.entries(value)) {
      if (looksLikeSecretLiteral(key)) continue;
      const normalized = normalizeKey(key);
      if (SENSITIVE_KEYS.has(normalized)) {
        entries.push([key, REDACTED]);
        continue;
      }
      if (!includeReasoning && REASONING_KEYS.has(normalized)) {
        continue;
      }
      entries.push([key, filterSensitiveValue(child, includeReasoning)]);
    }
    // Create own data properties, including __proto__, without invoking setters.
    return Object.fromEntries(entries);
  }
  if (typeof value === "string" && looksLikeSecretLiteral(value)) {
    return REDACTED;
  }
  return value;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function looksLikeSecretLiteral(value: string): boolean {
  return (
    SECRET_PREFIX_PATTERN.test(value) ||
    JWT_PATTERN.test(value) ||
    PRIVATE_KEY_PATTERN.test(value)
  );
}

function assertNoSecretValues(value: unknown, label: string): void {
  if (typeof value === "string") {
    if (looksLikeSecretLiteral(value)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        `${label} must not contain credential values`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoSecretValues(item, label);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const child of Object.values(value)) {
      assertNoSecretValues(child, label);
    }
  }
}

/* --------------------------------------------------------------------------
 * Misc helpers
 * ------------------------------------------------------------------------ */

function validateLimits(limits: ArtifactLimits): void {
  for (const key of LIMIT_KEYS) {
    const value = limits[key];
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
      throw new ArtifactWriterError(
        "INVALID_INPUT",
        `artifact limit ${key} must be a positive integer`,
      );
    }
  }
}

function createRunId(date: Date): string {
  // Base36 timestamp + random suffix: unique across parallel runs, safe as a
  // single path segment.
  const stamp = date.getTime().toString(36);
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  return `run-${stamp}-${suffix}`;
}

function buildEventLine(
  runId: string,
  backend: BackendId,
  seq: number,
  timestamp: Date,
  kind: string,
  data: unknown,
): string {
  return serializeNdjsonLine({
    schemaVersion: ARTIFACT_SCHEMA_VERSION,
    runId,
    seq,
    timestamp: timestamp.toISOString(),
    backend,
    kind,
    data,
  });
}

function serializeNdjsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function parseRunStartInfo(info: unknown): RunStartInfo {
  const result = runStartInfoSchema.safeParse(info);
  if (!result.success) {
    throw contractErrorFromZod(result.error, "invalid run start info");
  }
  return result.data;
}

function downgradeForEventsFailure(outcome: AgentRunOutcome): AgentRunOutcome {
  return downgradeForArtifactFailure(
    outcome,
    EVENTS_WRITE_WARNING,
    "the events artifact could not be persisted",
  );
}

function downgradeForArtifactFailure(
  outcome: AgentRunOutcome,
  warning: string,
  message: string,
): AgentRunOutcome {
  const warnings = appendWarning(outcome.warnings, warning);
  if (outcome.status !== "success") return { ...outcome, warnings };
  return {
    ...outcome,
    status: "failure",
    conclusion: "failure",
    phase: "finalize",
    error: outcome.error ?? { code: "ARTIFACT_WRITE_ERROR", message },
    warnings,
  };
}

function appendWarning(
  warnings: readonly string[] | undefined,
  warning: string,
): string[] {
  const list = warnings ? [...warnings] : [];
  if (!list.includes(warning)) {
    list.push(warning);
  }
  return list;
}

function outcomesEqual(a: AgentRunOutcome, b: AgentRunOutcome): boolean {
  return stableStringify(a) === stableStringify(b);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? "undefined" : encoded;
}

function parseStoredJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "artifact contains invalid JSON",
    );
  }
}

function storedLines(text: string): unknown[] {
  if (text === "") return [];
  if (!text.endsWith("\n")) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "artifact has an incomplete trailing line",
    );
  }
  return text.slice(0, -1).split("\n").map(parseStoredJson);
}

function parseEventLines(
  text: string,
  runId: string,
  backend: BackendId,
): PersistedArtifactEvent[] {
  const events = storedLines(text).map((value) =>
    parsePersistedEvent(value, runId, backend),
  );
  for (const [index, event] of events.entries()) {
    if (
      event.seq !== index + 1 ||
      (index === 0
        ? event.kind !== "run.started"
        : event.kind === "run.started") ||
      (event.kind === "run.finished" && index !== events.length - 1)
    ) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "events file has an invalid lifecycle or sequence",
      );
    }
    if (event.kind === "run.started")
      parseRunStartInfo(event.data as RunStartInfo);
    else if (event.kind === "run.finished") {
      const result = z
        .object({
          status: z.enum(["success", "failure", "cancelled", "timed_out"]),
          conclusion: z.enum(["success", "failure"]),
          phase: z.enum([
            "preflight",
            "install",
            "configure",
            "execute",
            "finalize",
          ]),
          durationMs: z.number().int().nonnegative(),
        })
        .strict()
        .safeParse(event.data);
      if (!result.success)
        throw contractErrorFromZod(result.error, "invalid run.finished");
    } else {
      const parsed = parseBackendEvent({ kind: event.kind, data: event.data });
      if (
        parsed.kind === "session.started" &&
        parsed.data.session.backend !== backend
      ) {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "event session backend does not match the run",
        );
      }
    }
  }
  return events;
}

const nativeRecordSchema = persistedEventSchema.omit({ kind: true }).extend({
  data: jsonValueSchema,
});

function parseNativeLines(text: string, runId: string, backend: BackendId) {
  return storedLines(text).map((value, index) => {
    const result = nativeRecordSchema.safeParse(value);
    if (!result.success)
      throw contractErrorFromZod(result.error, "invalid native record");
    if (
      result.data.runId !== runId ||
      result.data.backend !== backend ||
      result.data.seq !== index + 1 ||
      Number.isNaN(Date.parse(result.data.timestamp))
    ) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "native record identity or sequence does not match the run",
      );
    }
    return result.data;
  });
}

function parsePersistedEvent(
  value: unknown,
  runId: string,
  backend: BackendId,
): PersistedArtifactEvent {
  const result = persistedEventSchema.safeParse(value);
  if (!result.success) {
    throw contractErrorFromZod(
      result.error,
      "events file contains an invalid record",
    );
  }
  if (
    result.data.runId !== runId ||
    result.data.backend !== backend ||
    Number.isNaN(Date.parse(result.data.timestamp))
  ) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "events file contains a record from a different run",
    );
  }
  return result.data;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isAlreadyExists(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === "EEXIST" || code === "ENOTDIR" || code === "ELOOP";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, label: string): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\u0000")
  ) {
    throw new ArtifactWriterError(
      "INVALID_INPUT",
      `${label} must be a non-empty path`,
    );
  }
}
