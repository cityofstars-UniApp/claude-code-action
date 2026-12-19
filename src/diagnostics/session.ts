import type { GatewayAttemptDiagnostic } from "../codex/responses-gateway";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { redactSecrets } from "../github/utils/sanitizer";
import {
  createDelegationCollector,
  type DelegationCollector,
  type DelegationEvidence,
} from "./delegation";
import {
  createCommandDiagnostics,
  type CommandDiagnostic,
  type CommandDiagnosticBackend,
  type CommandDiagnosticsCollector,
} from "./command-diagnostics";

export type DiagnosticMode = "summary" | "full";
export type DiagnosticBackend = CommandDiagnosticBackend;
export type DiagnosticStatus =
  | "success"
  | "failure"
  | "cancelled"
  | "timed_out"
  | "unknown";

export type DiagnosticGatewayRole = "main" | "subagent";

export interface GatewayRequestDiagnostic
  extends Partial<GatewayAttemptDiagnostic> {
  readonly role: DiagnosticGatewayRole;
  readonly provider: string;
  readonly model: string;
  readonly host: string;
  readonly method: "POST";
  readonly path: string;
  readonly status: number;
}

interface GatewayRequestDiagnosticRecord extends GatewayRequestDiagnostic {
  readonly seq: number;
  readonly backend: DiagnosticBackend;
  readonly ok: boolean;
}

export interface DiagnosticModels {
  readonly main?: string;
  readonly subagent?: string;
  readonly [role: string]: string | undefined;
}

export interface DiagnosticSessionOptions {
  /** Absolute or relative root under which a unique per-run directory is made. */
  readonly runnerTempRoot: string;
  readonly backend: DiagnosticBackend;
  /** Stable, human-readable Agent name; defaults to main. */
  readonly agentName?: string;
  /** Stable script-friendly stage identifier; defaults to main. */
  readonly stageId?: string;
  /** Defaults to summary; full additionally writes native JSONL records. */
  readonly mode?: DiagnosticMode;
  /** Retain only bounded native protocol metadata for implementation turns. */
  readonly nativeMetadataOnly?: boolean;
  /** Optional host-owned redaction applied after secrets added with addSecret. */
  readonly redact?: (value: string) => string;
}

export interface DiagnosticRepositoryContext {
  readonly contextMode: "repository";
  readonly repository: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly changedFiles: number;
  readonly snapshotEntries: number;
  readonly snapshotBytes: number;
  readonly diffBytes: number;
  readonly allowedTools: readonly string[];
  readonly listCalls: number;
  readonly readCalls: number;
  readonly searchCalls: number;
  readonly filesRead: number;
  readonly bytesRead: number;
  readonly searchHits: number;
  readonly searchBytes: number;
  readonly truncated: boolean;
  readonly errors: number;
}

export interface DiagnosticFinishInput {
  readonly backend: DiagnosticBackend;
  readonly status: DiagnosticStatus;
  readonly runId?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly phase?: string;
  readonly models?: DiagnosticModels;
  readonly route?: string;
  readonly cliVersion?: string;
  readonly eventsFile?: string;
  readonly resultFile?: string;
  readonly repositoryContext?: DiagnosticRepositoryContext;
}

export interface DiagnosticFinishResult {
  readonly diagnosticDir: string;
  /** Present only in full mode, where native.jsonl is always created. */
  readonly nativePath?: string;
  readonly agentPath: string;
  readonly summaryPath: string;
  readonly artifacts: readonly string[];
}

export interface DiagnosticAgentMetadata {
  readonly schemaVersion: 1;
  readonly agentName: string;
  readonly stageId: string;
  readonly backend: DiagnosticBackend;
  readonly status: DiagnosticStatus;
  readonly runId?: string;
  readonly route?: string;
  readonly models?: DiagnosticModels;
}

export interface DiagnosticStageIndexEntry {
  readonly agentName: string;
  readonly stageId: string;
  readonly status: DiagnosticStatus;
  readonly backend: DiagnosticBackend;
  readonly model?: string;
  readonly route?: string;
  readonly runId?: string;
  readonly directory?: string;
}

export interface DiagnosticSession {
  readonly directory: string;
  /** Redact this exact value from every persisted diagnostic artifact. */
  addSecret(secret: string): void;
  /** Append a host-owned message to the bounded host.log. */
  host(message: string): void;
  /** Start structured host-process failure diagnostics. */
  beginHostProcessFailure(input: HostProcessFailureStart): void;
  /** Count raw stderr bytes without retaining their content. */
  observeHostProcessStderrBytes(bytes: number): void;
  /** Store the structured failure before cleanup starts. */
  recordHostProcessFailure(input: HostProcessFailureResult): void;
  /** Persist the stored failure after cleanup with its final close outcome. */
  finishHostProcessFailure(closeTimedOut: boolean): void;
  /** Discard host-process diagnostics when the process succeeds. */
  discardHostProcessFailure(): void;
  /** Feed one already-parsed backend-native event into the command collector. */
  observeNativeRecord(record: unknown): void;
  /** Record one upstream gateway request without request/response content. */
  recordGatewayRequest(request: GatewayRequestDiagnostic): void;
  /** Finalize the session and write summary, commands, and copied artifacts. */
  finish(input: DiagnosticFinishInput): DiagnosticFinishResult;
}

export const HOST_LOG_LIMIT_BYTES = 1024 * 1024;
export const HOST_PROCESS_STDERR_CAPTURE_LIMIT_BYTES = 64 * 1024;
export const GATEWAY_DIAGNOSTIC_RECORD_LIMIT = 100;
export const GATEWAY_DIAGNOSTIC_BUDGET_BYTES = 256 * 1024;
const MAX_SUMMARY_TEST_COMMANDS = 5;
const REDACTED = "[REDACTED]";
const TICK = String.fromCharCode(96);
const BACKENDS = new Set<DiagnosticBackend>(["codex", "codebuddy", "fake"]);
const DIAGNOSTIC_STATUSES = new Set<DiagnosticStatus>([
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "unknown",
]);
const DIAGNOSTIC_LABEL_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export interface HostProcessFailureStart {
  readonly phase: string;
  readonly operation: string;
}

export interface HostProcessFailureResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly stdioError: boolean;
  readonly closeTimedOut: boolean;
}

export function createDiagnosticSession(
  options: DiagnosticSessionOptions,
): DiagnosticSession {
  return new Session(options);
}

/**
 * Diagnostics are observability only. A failed diagnostic write must never
 * change the backend run, so production callers use this best-effort wrapper.
 */
export function createBestEffortDiagnosticSession(
  options: DiagnosticSessionOptions,
): DiagnosticSession {
  return new BestEffortSession(options);
}

/** Add generic credential redaction on top of exact registered secrets. */
export function redactDiagnosticText(value: string): string {
  let redacted = redactSecrets(value);
  redacted = redacted.replace(
    /\b(authorization\s*[:=]\s*)(\b(?:bearer|basic|token)\s+)?[^\s,;}\"]+/gi,
    (_match, prefix: string, scheme: string | undefined) =>
      prefix + (scheme ?? "") + "[REDACTED]",
  );
  return redacted
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(/\b(_authToken|_auth)\s*=\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .replace(
      /(\/\/[^\s:/]+\/:_(?:authToken|auth)\s*=\s*)[^\s,;]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b(npm_config_[A-Za-z0-9_./:@-]*(?:auth|token)[A-Za-z0-9_./:@-]*\s*=\s*)[^\s,;]+/gi,
      "$1[REDACTED]",
    )
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@");
}

export function readDiagnosticAgentMetadata(
  directory: string,
): DiagnosticAgentMetadata | undefined {
  try {
    const parsed = JSON.parse(
      readFileSync(join(resolve(directory), "agent.json"), "utf8"),
    ) as Record<string, unknown>;
    const agentName = parsed.agentName;
    const stageId = parsed.stageId;
    const backend = parsed.backend;
    const status = parsed.status;
    if (
      parsed.schemaVersion !== 1 ||
      typeof agentName !== "string" ||
      !DIAGNOSTIC_LABEL_PATTERN.test(agentName) ||
      typeof stageId !== "string" ||
      !DIAGNOSTIC_LABEL_PATTERN.test(stageId) ||
      typeof backend !== "string" ||
      !BACKENDS.has(backend as DiagnosticBackend) ||
      typeof status !== "string" ||
      !DIAGNOSTIC_STATUSES.has(status as DiagnosticStatus)
    ) {
      return undefined;
    }
    const models = diagnosticModels(parsed.models);
    return Object.freeze({
      schemaVersion: 1,
      agentName,
      stageId,
      backend: backend as DiagnosticBackend,
      status: status as DiagnosticStatus,
      ...(typeof parsed.runId === "string" && parsed.runId.length > 0
        ? { runId: parsed.runId }
        : {}),
      ...(typeof parsed.route === "string" && parsed.route.length > 0
        ? { route: parsed.route }
        : {}),
      ...(models === undefined ? {} : { models }),
    });
  } catch {
    return undefined;
  }
}

/**
 * Write the top-level multi-Agent stage index. Only directories that exist
 * beneath the supplied diagnostics root are indexed; absent diagnostics remain
 * best-effort and never change the Agent outcome.
 */
export function writeDiagnosticStageIndex(
  diagnosticsRoot: string,
  entries: readonly DiagnosticStageIndexEntry[],
): string | undefined {
  const root = resolve(diagnosticsRoot);
  const stages = entries.flatMap((entry) => {
    if (entry.directory === undefined || entry.directory.length === 0)
      return [];
    const directoryPath = resolve(entry.directory);
    if (dirname(directoryPath) !== root) return [];
    const metadata = readDiagnosticAgentMetadata(directoryPath);
    const models = metadata?.models;
    return [
      Object.freeze({
        agentName: metadata?.agentName ?? entry.agentName,
        stageId: metadata?.stageId ?? entry.stageId,
        status: metadata?.status ?? entry.status,
        backend: metadata?.backend ?? entry.backend,
        model: models?.main ?? models?.subagent ?? entry.model ?? null,
        route: metadata?.route ?? entry.route ?? null,
        runId: metadata?.runId ?? entry.runId ?? null,
        directory: basename(directoryPath),
      }),
    ];
  });
  if (stages.length === 0) return undefined;
  mkdirSync(root, { recursive: true });
  const indexPath = join(root, "stages.json");
  writeFileSync(
    indexPath,
    JSON.stringify({ schemaVersion: 1, stages }, null, 2) + "\n",
    "utf8",
  );
  return indexPath;
}

/** Diagnostics are observability only; an index write must not fail the flow. */
export function writeBestEffortDiagnosticStageIndex(
  diagnosticsRoot: string,
  entries: readonly DiagnosticStageIndexEntry[],
): string | undefined {
  try {
    return writeDiagnosticStageIndex(diagnosticsRoot, entries);
  } catch {
    return undefined;
  }
}

function diagnosticLabel(value: string, field: string): string {
  const normalized = value.trim();
  if (normalized.length > 64 || !DIAGNOSTIC_LABEL_PATTERN.test(normalized)) {
    throw new Error(
      `Diagnostic ${field} must be a stable lowercase identifier`,
    );
  }
  return normalized;
}

function diagnosticModels(value: unknown): DiagnosticModels | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const models: Record<string, string> = {};
  for (const [name, model] of Object.entries(value)) {
    if (typeof model !== "string" || model.length === 0) continue;
    models[name] = model;
  }
  return Object.keys(models).length === 0 ? undefined : Object.freeze(models);
}

class Session implements DiagnosticSession {
  readonly #directory: string;
  readonly #mode: DiagnosticMode;
  readonly #backend: DiagnosticBackend;
  readonly #agentName: string;
  readonly #stageId: string;
  readonly #redactCallback: (value: string) => string;
  readonly #collector: CommandDiagnosticsCollector;
  readonly #delegationCollector: DelegationCollector;
  readonly #secrets = new Set<string>();
  readonly #agentPath: string;
  readonly #hostPath: string;
  readonly #commandsPath: string;
  readonly #summaryPath: string;
  readonly #nativePath: string;
  readonly #gatewayPath: string;
  readonly #delegationPath: string;
  readonly #repositoryContextPath: string;
  readonly #gatewayRecords: GatewayRequestDiagnosticRecord[] = [];
  readonly #nativeMetadataOnly: boolean;
  #nativeBytes = 0;
  #nativeLimitReached = false;
  #gatewayDropped = 0;
  #gatewayBytes = 0;
  #hostProcessFailure?: HostProcessFailureCollector;
  #finished?: DiagnosticFinishResult;

  constructor(options: DiagnosticSessionOptions) {
    const runnerTempRoot = options.runnerTempRoot.trim();
    if (!runnerTempRoot) {
      throw new Error("Diagnostic runner temp root must not be empty");
    }
    if (!BACKENDS.has(options.backend)) {
      throw new Error("Unsupported diagnostic backend: " + options.backend);
    }
    const mode = options.mode ?? "summary";
    if (mode !== "summary" && mode !== "full") {
      throw new Error("Unsupported diagnostic mode: " + mode);
    }

    this.#backend = options.backend;
    this.#mode = mode;
    this.#nativeMetadataOnly = options.nativeMetadataOnly ?? false;
    this.#agentName = diagnosticLabel(options.agentName ?? "main", "agentName");
    this.#stageId = diagnosticLabel(options.stageId ?? "main", "stageId");
    this.#redactCallback = options.redact ?? redactDiagnosticText;
    const root = resolve(runnerTempRoot);
    mkdirSync(root, { recursive: true });
    this.#directory = mkdtempSync(join(root, "agent-diagnostics-"));
    this.#agentPath = join(this.#directory, "agent.json");
    this.#hostPath = join(this.#directory, "host.log");
    this.#commandsPath = join(this.#directory, "commands.jsonl");
    this.#summaryPath = join(this.#directory, "summary.md");
    this.#nativePath = join(this.#directory, "native.jsonl");
    this.#gatewayPath = join(this.#directory, "gateway.jsonl");
    this.#delegationPath = join(this.#directory, "delegation.json");
    this.#repositoryContextPath = join(
      this.#directory,
      "repository-context.json",
    );

    writeFileSync(this.#hostPath, "");
    writeFileSync(this.#commandsPath, "");
    if (mode === "full") writeFileSync(this.#nativePath, "");

    this.#collector = createCommandDiagnostics({
      backend: options.backend,
      redact: (value) => this.#redact(value),
    });
    this.#delegationCollector = createDelegationCollector();
  }

  get directory(): string {
    return this.#directory;
  }

  addSecret(secret: string): void {
    if (secret.length === 0) return;
    this.#secrets.add(secret);
    const trimmed = secret.trim();
    if (trimmed.length > 0) this.#secrets.add(trimmed);
  }

  host(message: string): void {
    this.#assertOpen();
    appendFileSync(this.#hostPath, this.#redact(message) + "\n", "utf8");
    this.#trimHostLog();
  }

  beginHostProcessFailure(input: HostProcessFailureStart): void {
    this.#assertOpen();
    if (this.#hostProcessFailure !== undefined) {
      throw new Error("A host-process diagnostic is already active");
    }
    this.#hostProcessFailure = new HostProcessFailureCollector(input);
  }

  observeHostProcessStderrBytes(bytes: number): void {
    this.#assertOpen();
    if (this.#hostProcessFailure === undefined) {
      throw new Error("No host-process diagnostic is active");
    }
    this.#hostProcessFailure.observeBytes(bytes);
  }

  recordHostProcessFailure(input: HostProcessFailureResult): void {
    this.#assertOpen();
    if (this.#hostProcessFailure === undefined) {
      throw new Error("No host-process diagnostic is active");
    }
    this.#hostProcessFailure.record(input);
  }

  finishHostProcessFailure(closeTimedOut: boolean): void {
    this.#assertOpen();
    const collector = this.#hostProcessFailure;
    if (collector === undefined) {
      throw new Error("No host-process diagnostic is active");
    }
    this.#hostProcessFailure = undefined;
    const failure = collector.finish(closeTimedOut);
    const record = [
      "host-process-failure",
      "phase: " + singleLine(failure.phase),
      "operation: " + singleLine(failure.operation),
      "exitCode: " + (failure.exitCode === null ? "null" : failure.exitCode),
      "signal: " +
        (failure.signal === null ? "null" : singleLine(failure.signal)),
      "timedOut: " + failure.timedOut,
      "cancelled: " + failure.cancelled,
      "stdioError: " + failure.stdioError,
      "closeTimedOut: " + failure.closeTimedOut,
      "stderrBytes: " + failure.stderrBytes,
      "stderrOverflow: " + failure.stderrOverflow,
      "end-host-process-failure",
    ].join("\n");
    appendFileSync(this.#hostPath, this.#redact(record) + "\n", "utf8");
    this.#trimHostLog();
  }

  discardHostProcessFailure(): void {
    this.#assertOpen();
    this.#hostProcessFailure = undefined;
  }

  recordGatewayRequest(request: GatewayRequestDiagnostic): void {
    this.#assertOpen();
    const record: GatewayRequestDiagnosticRecord = {
      seq: this.#gatewayRecords.length + this.#gatewayDropped + 1,
      backend: this.#backend,
      role: request.role,
      provider: request.provider,
      model: request.model,
      host: request.host,
      method: request.method,
      path: request.path,
      status: request.status,
      ok:
        request.outcome === undefined
          ? request.status >= 200 && request.status < 300
          : request.outcome === "success",
      stageId: request.stageId,
      agentName: request.agentName,
      attemptIndex: request.attemptIndex,
      turnKind: request.turnKind,
      attempt: request.attempt,
      maxAttempts: request.maxAttempts,
      queueWaitMs: request.queueWaitMs,
      cooldownWaitMs: request.cooldownWaitMs,
      backoffMs: request.backoffMs,
      retryable: request.retryable,
      outcome: request.outcome,
    };
    const bytes = Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
    if (
      this.#gatewayRecords.length >= GATEWAY_DIAGNOSTIC_RECORD_LIMIT ||
      this.#gatewayBytes + bytes > GATEWAY_DIAGNOSTIC_BUDGET_BYTES
    ) {
      this.#gatewayDropped += 1;
      return;
    }
    this.#gatewayRecords.push(record);
    this.#gatewayBytes += bytes;
  }

  observeNativeRecord(record: unknown): void {
    this.#assertOpen();
    this.#collector.observeRecord(record);
    this.#delegationCollector.observe(record);
    if (this.#mode !== "full" || this.#nativeLimitReached) return;

    const native = this.#nativeMetadataOnly
      ? implementationNativeMetadata(record)
      : record;
    const line = this.#redact(serializeNativeRecord(native)) + "\n";
    if (this.#nativeMetadataOnly) {
      const bytes = Buffer.byteLength(line, "utf8");
      const marker = '{"diagnostic":"native capture truncated"}\n';
      if (
        this.#nativeBytes + bytes >
        IMPLEMENTATION_NATIVE_MAX_BYTES - Buffer.byteLength(marker)
      ) {
        this.#nativeLimitReached = true;
        appendFileSync(this.#nativePath, marker, "utf8");
        return;
      }
      this.#nativeBytes += bytes;
    }
    appendFileSync(this.#nativePath, line, "utf8");
  }

  finish(input: DiagnosticFinishInput): DiagnosticFinishResult {
    if (this.#finished !== undefined) return this.#finished;
    if (input.backend !== this.#backend) {
      throw new Error(
        "Diagnostic backend mismatch: session is " +
          this.#backend +
          ", finish is " +
          input.backend,
      );
    }

    const snapshot = this.#collector.finish();
    const delegation = this.#delegationCollector.finish();
    const eventsCopied = this.#copyReferenceFile(
      input.eventsFile,
      "events.jsonl",
      "events",
    );
    const resultCopied = this.#copyReferenceFile(
      input.resultFile,
      "result.json",
      "result",
    );

    const commandLines = snapshot.records.map((record) =>
      this.#redact(JSON.stringify(record)),
    );
    writeFileSync(
      this.#commandsPath,
      commandLines.length === 0 ? "" : commandLines.join("\n") + "\n",
      "utf8",
    );

    if (this.#gatewayRecords.length > 0) {
      writeFileSync(
        this.#gatewayPath,
        this.#gatewayRecords
          .map((record) => this.#redact(JSON.stringify(record)))
          .join("\n") + "\n",
        "utf8",
      );
    }

    if (this.#backend === "codex") {
      writeFileSync(
        this.#delegationPath,
        this.#redact(JSON.stringify(delegation, null, 2)),
        "utf8",
      );
    }
    if (input.repositoryContext !== undefined) {
      writeFileSync(
        this.#repositoryContextPath,
        this.#redact(JSON.stringify(input.repositoryContext, null, 2)),
        "utf8",
      );
    }

    const agentMetadata: DiagnosticAgentMetadata = Object.freeze({
      schemaVersion: 1,
      agentName: this.#agentName,
      stageId: this.#stageId,
      backend: this.#backend,
      status: input.status,
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.route === undefined ? {} : { route: input.route }),
      ...(input.models === undefined ? {} : { models: input.models }),
    });
    writeFileSync(
      this.#agentPath,
      this.#redact(JSON.stringify(agentMetadata, null, 2)) + "\n",
      "utf8",
    );

    const artifacts = [
      "agent.json",
      "host.log",
      "commands.jsonl",
      ...(this.#gatewayRecords.length > 0 ? ["gateway.jsonl"] : []),
      ...(this.#backend === "codex" ? ["delegation.json"] : []),
      ...(this.#mode === "full" ? ["native.jsonl"] : []),
      ...(input.repositoryContext === undefined
        ? []
        : ["repository-context.json"]),
      ...(eventsCopied ? ["events.jsonl"] : []),
      ...(resultCopied ? ["result.json"] : []),
      "summary.md",
    ];
    const summary = renderSummary(
      input,
      snapshot.records,
      artifacts,
      snapshot.droppedRecords,
      snapshot.malformedLines,
      this.#gatewayRecords,
      this.#gatewayDropped,
      delegation,
      this.#agentName,
      this.#stageId,
    );
    writeFileSync(this.#summaryPath, this.#redact(summary), "utf8");

    this.#finished = {
      diagnosticDir: this.#directory,
      ...(this.#mode === "full" ? { nativePath: this.#nativePath } : {}),
      agentPath: this.#agentPath,
      summaryPath: this.#summaryPath,
      artifacts: Object.freeze(artifacts),
    };
    return this.#finished;
  }

  #assertOpen(): void {
    if (this.#finished !== undefined) {
      throw new Error("Diagnostic session is already finished");
    }
  }

  #redact(value: string): string {
    let redacted = value;
    const secrets = [...this.#secrets].sort(
      (left, right) => right.length - left.length,
    );
    for (const secret of secrets) {
      redacted = redacted.split(secret).join(REDACTED);
    }
    return this.#redactCallback(redacted);
  }

  #trimHostLog(): void {
    const contents = readFileSync(this.#hostPath);
    if (contents.byteLength <= HOST_LOG_LIMIT_BYTES) return;

    let start = contents.byteLength - HOST_LOG_LIMIT_BYTES;
    while (start < contents.byteLength) {
      const byte = contents[start];
      if (byte === undefined || (byte & 0xc0) !== 0x80) break;
      start += 1;
    }
    writeFileSync(this.#hostPath, contents.subarray(start));
  }

  #copyReferenceFile(
    sourcePath: string | undefined,
    destinationName: string,
    label: string,
  ): boolean {
    if (sourcePath === undefined || sourcePath.length === 0) return false;
    if (!isAbsolute(sourcePath)) {
      this.host("Skipped " + label + " copy: source path is not absolute");
      return false;
    }

    try {
      const source = resolve(sourcePath);
      if (!lstatSync(source).isFile()) {
        this.host("Skipped " + label + " copy: source is not a regular file");
        return false;
      }
      const destination = join(this.#directory, destinationName);
      const content = readFileSync(source, "utf8");
      writeFileSync(destination, this.#redact(content), "utf8");
      return true;
    } catch (error) {
      this.host("Skipped " + label + " copy: " + errorMessage(error));
      return false;
    }
  }
}

class BestEffortSession implements DiagnosticSession {
  readonly #delegate: DiagnosticSession | undefined;
  #disabled = false;

  constructor(options: DiagnosticSessionOptions) {
    try {
      this.#delegate = createDiagnosticSession(options);
    } catch {
      this.#delegate = undefined;
      this.#disabled = true;
    }
  }

  get directory(): string {
    return this.#delegate?.directory ?? "";
  }

  addSecret(secret: string): void {
    this.#call((session) => session.addSecret(secret));
  }

  host(message: string): void {
    this.#call((session) => session.host(message));
  }

  beginHostProcessFailure(input: HostProcessFailureStart): void {
    this.#call((session) => session.beginHostProcessFailure(input));
  }

  observeHostProcessStderrBytes(bytes: number): void {
    this.#call((session) => session.observeHostProcessStderrBytes(bytes));
  }

  recordHostProcessFailure(input: HostProcessFailureResult): void {
    this.#call((session) => session.recordHostProcessFailure(input));
  }

  finishHostProcessFailure(closeTimedOut: boolean): void {
    this.#call((session) => session.finishHostProcessFailure(closeTimedOut));
  }

  discardHostProcessFailure(): void {
    this.#call((session) => session.discardHostProcessFailure());
  }

  observeNativeRecord(record: unknown): void {
    this.#call((session) => session.observeNativeRecord(record));
  }

  recordGatewayRequest(request: GatewayRequestDiagnostic): void {
    this.#call((session) => session.recordGatewayRequest(request));
  }

  finish(input: DiagnosticFinishInput): DiagnosticFinishResult {
    const delegate = this.#delegate;
    if (delegate === undefined) {
      return diagnosticFallback("");
    }
    if (this.#disabled) return diagnosticFallback(delegate.directory);
    try {
      return delegate.finish(input);
    } catch {
      this.#disabled = true;
      return diagnosticFallback(delegate.directory);
    }
  }

  #call(action: (session: DiagnosticSession) => void): void {
    const delegate = this.#delegate;
    if (this.#disabled || delegate === undefined) return;
    try {
      action(delegate);
    } catch {
      this.#disabled = true;
    }
  }
}

class HostProcessFailureCollector {
  readonly #phase: string;
  readonly #operation: string;
  #stderrBytes = 0;
  #failure?: HostProcessFailureResult;

  constructor(input: HostProcessFailureStart) {
    this.#phase = input.phase;
    this.#operation = input.operation;
  }

  observeBytes(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError(
        "Host-process stderr byte count must be non-negative",
      );
    }
    if (this.#stderrBytes > Number.MAX_SAFE_INTEGER - bytes) {
      this.#stderrBytes = Number.MAX_SAFE_INTEGER;
      return;
    }
    this.#stderrBytes += bytes;
  }

  record(input: HostProcessFailureResult): void {
    this.#failure = input;
  }

  finish(closeTimedOut: boolean): {
    readonly phase: string;
    readonly operation: string;
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly timedOut: boolean;
    readonly cancelled: boolean;
    readonly stdioError: boolean;
    readonly closeTimedOut: boolean;
    readonly stderrBytes: number;
    readonly stderrOverflow: boolean;
  } {
    const failure = this.#failure;
    if (failure === undefined) {
      throw new Error("Host-process failure was not recorded before cleanup");
    }
    return {
      phase: this.#phase,
      operation: this.#operation,
      exitCode: failure.exitCode,
      signal: failure.signal,
      timedOut: failure.timedOut,
      cancelled: failure.cancelled,
      stdioError: failure.stdioError,
      closeTimedOut,
      stderrBytes: this.#stderrBytes,
      stderrOverflow:
        this.#stderrBytes > HOST_PROCESS_STDERR_CAPTURE_LIMIT_BYTES,
    };
  }
}

function singleLine(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 256);
}

function diagnosticFallback(directory: string): DiagnosticFinishResult {
  return {
    diagnosticDir: directory,
    agentPath: directory ? join(directory, "agent.json") : "",
    summaryPath: directory ? join(directory, "summary.md") : "",
    artifacts: [],
  };
}

function renderSummary(
  input: DiagnosticFinishInput,
  commands: readonly CommandDiagnostic[],
  artifacts: readonly string[],
  droppedRecords: number,
  malformedLines: number,
  gatewayRecords: readonly GatewayRequestDiagnosticRecord[],
  gatewayDropped: number,
  delegation: DelegationEvidence,
  agentName: string,
  stageId: string,
): string {
  const lines = [
    "# Agent diagnostics",
    "",
    "- Agent: " + agentName,
    "- Stage: " + stageId,
    "- Status: " + input.status,
    "- Backend: " + input.backend,
    ...(input.phase ? ["- Phase: " + input.phase] : []),
    ...(input.errorCode ? ["- Error code: " + input.errorCode] : []),
    ...(input.errorMessage
      ? ["- Error: " + markdownCode(input.errorMessage)]
      : []),
    ...(input.route ? ["- Route: " + input.route] : []),
    ...(input.cliVersion ? ["- CLI version: " + input.cliVersion] : []),
    ...modelLines(input.models),
    ...(input.repositoryContext === undefined
      ? []
      : [
          "- PR context: repository",
          "- Repository: " + input.repositoryContext.repository,
          "- Base SHA: " + input.repositoryContext.baseSha,
          "- Head SHA: " + input.repositoryContext.headSha,
          "- Snapshot entries: " + input.repositoryContext.snapshotEntries,
          "- Snapshot bytes: " + input.repositoryContext.snapshotBytes,
          "- Diff bytes: " + input.repositoryContext.diffBytes,
          "- Tool calls: list=" +
            input.repositoryContext.listCalls +
            ", read=" +
            input.repositoryContext.readCalls +
            ", search=" +
            input.repositoryContext.searchCalls,
          "- Read budget: files=" +
            input.repositoryContext.filesRead +
            ", bytes=" +
            input.repositoryContext.bytesRead,
          "- Search budget: hits=" +
            input.repositoryContext.searchHits +
            ", bytes=" +
            input.repositoryContext.searchBytes,
          "- Context truncated: " +
            (input.repositoryContext.truncated ? "yes" : "no"),
          "- Tool errors: " + input.repositoryContext.errors,
        ]),
    ...gatewayLines(gatewayRecords, gatewayDropped),
    ...(input.backend === "codex"
      ? [
          "- Delegation: spawn_agent=" +
            delegation.spawnCalls.length +
            ", completed_children=" +
            delegation.childCompletions.length,
        ]
      : []),
    "- Command records: " + commands.length,
    "- Dropped command records: " + droppedRecords,
    "- Malformed native lines: " + malformedLines,
    "- Artifacts: " + artifacts.map((name) => TICK + name + TICK).join(", "),
    "",
    "## Recent test commands",
    "",
  ];

  const testCommands = commands
    .filter((command) => isTestLikeCommand(command.command))
    .slice(-MAX_SUMMARY_TEST_COMMANDS);
  if (testCommands.length === 0) {
    lines.push("No test-like commands were observed.", "");
    return lines.join("\n");
  }

  lines.push(
    "| Command | Status | Exit code |",
    "| --- | --- | --- |",
    ...testCommands.map(
      (command) =>
        "| " +
        markdownCode(command.command) +
        " | " +
        command.status +
        " | " +
        (command.exitCode ?? "unknown") +
        " |",
    ),
    "",
  );
  return lines.join("\n");
}

function gatewayLines(
  records: readonly GatewayRequestDiagnosticRecord[],
  dropped: number,
): string[] {
  if (records.length === 0 && dropped === 0) return [];
  const count = (role: DiagnosticGatewayRole) => {
    const matching = records.filter((record) => record.role === role);
    return (
      matching.length + "/" + matching.filter((record) => record.ok).length
    );
  };
  return [
    "- Gateway requests: main=" +
      count("main") +
      ", subagent=" +
      count("subagent"),
    ...(dropped > 0 ? ["- Dropped gateway requests: " + dropped] : []),
  ];
}

function modelLines(models: DiagnosticModels | undefined): string[] {
  if (models === undefined) return [];
  const lines: string[] = [];
  for (const [role, model] of Object.entries(models)) {
    if (typeof model === "string" && model.length > 0) {
      lines.push("- Model (" + role + "): " + model);
    }
  }
  return lines;
}

function markdownCode(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim().replaceAll(TICK, "'");
  if (normalized.length === 0) return TICK + "(empty command)" + TICK;
  const bounded =
    normalized.length <= 240 ? normalized : normalized.slice(0, 237) + "...";
  return TICK + bounded + TICK;
}

function isTestLikeCommand(command: string): boolean {
  return /(?:^|[\s;&|])(?:test|tests|pytest|vitest|jest|playwright|cypress)(?=$|[\s:;&|])/i.test(
    command,
  );
}

const IMPLEMENTATION_NATIVE_MAX_BYTES = 5 * 1024 * 1024;

// Keep native protocol metadata for write flows without publishing message,
// tool, or terminal result bodies from any of the CLI formats.
const NATIVE_METADATA_FIELDS = [
  "type",
  "subtype",
  "id",
  "item_type",
  "item_id",
  "thread_id",
  "session_id",
  "uuid",
  "tool_use_id",
  "parent_tool_use_id",
  "status",
  "exit_code",
  "is_error",
  "duration_ms",
  "diagnostic",
] as const;

const NATIVE_TOOL_METADATA_FIELDS = [
  "type",
  "id",
  "tool_use_id",
  "name",
  "status",
  "is_error",
] as const;

function pickScalarMetadata(
  record: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  for (const key of fields) {
    const value = record[key];
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      metadata[key] = value;
    }
  }
  return metadata;
}

export function implementationNativeMetadata(record: unknown): unknown {
  if (!isRecord(record)) return {};
  const metadata = pickScalarMetadata(record, NATIVE_METADATA_FIELDS);
  if (isRecord(record.item)) {
    const { item } = record;
    if (typeof item.type === "string") metadata.item_type = item.type;
    if (typeof item.id === "string") metadata.item_id = item.id;
    if (typeof item.exit_code === "number") metadata.exit_code = item.exit_code;
    if (typeof item.status === "string") metadata.status = item.status;
  }
  const content = isRecord(record.message) ? record.message.content : undefined;
  // The artifact writer projects the persisted records again before redaction.
  const blocks = Array.isArray(content) ? content : record.tool_events;
  if (Array.isArray(blocks)) {
    const toolEvents = blocks.flatMap((block: unknown) =>
      isRecord(block) &&
      (block.type === "tool_use" || block.type === "tool_result")
        ? [pickScalarMetadata(block, NATIVE_TOOL_METADATA_FIELDS)]
        : [],
    );
    if (toolEvents.length > 0) metadata.tool_events = toolEvents;
  }
  return metadata;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serializeNativeRecord(record: unknown): string {
  try {
    return JSON.stringify(record) ?? "null";
  } catch (error) {
    return JSON.stringify({
      diagnosticSerializationError: errorMessage(error),
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
