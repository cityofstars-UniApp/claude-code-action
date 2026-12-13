/**
 * Self-contained command extraction for agent diagnostics.
 *
 * The collector accepts already-received backend records and produces a
 * bounded, normalized view of command executions. It does not read process
 * environment variables or credentials; callers provide redaction explicitly.
 */

export type CommandDiagnosticBackend =
  | "codex"
  | "claude"
  | "codebuddy"
  | "fake";

export type CommandDiagnosticStatus = "success" | "failure" | "unknown";

export interface CommandDiagnostic {
  readonly backend: CommandDiagnosticBackend;
  readonly id?: string;
  readonly tool?: string;
  readonly command: string;
  readonly cwd?: string;
  readonly exitCode: number | null;
  readonly status: CommandDiagnosticStatus;
  readonly completed: boolean;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface CommandDiagnosticLimits {
  /** Maximum retained UTF-8 bytes for each output stream of one command. */
  readonly outputTailBytes: number;
  /** Maximum UTF-8 bytes across serialized retained command records. */
  readonly totalBudgetBytes: number;
  /** Maximum number of retained command records. */
  readonly maxRecords: number;
}

export const COMMAND_OUTPUT_TAIL_BYTES = 16 * 1024;
export const COMMAND_DIAGNOSTIC_TOTAL_BUDGET_BYTES = 5 * 1024 * 1024;
export const MAX_COMMAND_DIAGNOSTIC_RECORDS = 1_000;

export const DEFAULT_COMMAND_DIAGNOSTIC_LIMITS: Readonly<CommandDiagnosticLimits> =
  Object.freeze({
    outputTailBytes: COMMAND_OUTPUT_TAIL_BYTES,
    totalBudgetBytes: COMMAND_DIAGNOSTIC_TOTAL_BUDGET_BYTES,
    maxRecords: MAX_COMMAND_DIAGNOSTIC_RECORDS,
  });

export interface CommandDiagnosticSnapshot {
  readonly records: readonly CommandDiagnostic[];
  /** Approximate serialized UTF-8 bytes retained across all records. */
  readonly usedBytes: number;
  readonly droppedRecords: number;
  readonly malformedLines: number;
}

export interface CommandDiagnosticsCollector {
  /** Parse and observe one backend JSONL line. Malformed lines are counted. */
  observeLine(line: string): void;
  /** Observe an already-parsed backend record, as executeAgentCli has one. */
  observeRecord(record: unknown): void;
  /** Finish pairing and return an immutable snapshot. Safe to call repeatedly. */
  finish(): CommandDiagnosticSnapshot;
}

export interface CommandDiagnosticsOptions {
  readonly backend: CommandDiagnosticBackend;
  /** Host-owned redaction callback, applied before bytes are retained. */
  readonly redact: (value: string) => string;
  readonly limits?: Partial<CommandDiagnosticLimits>;
}

interface PendingCommand {
  readonly id: string;
  readonly tool?: string;
  readonly command: string;
  readonly cwd?: string;
}

interface OutputTail {
  readonly text: string;
  readonly bytes: number;
  readonly truncated: boolean;
}

interface ToolResultOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly status?: CommandDiagnosticStatus;
}

const EXIT_CODE_PATTERN =
  /(?:exit\s+code|exited\s+(?:with\s+)?(?:code\s+)?|process\s+exited\s+with\s+code)\s*[:=]?\s*(-?\d+)/i;

export function createCommandDiagnostics(
  options: CommandDiagnosticsOptions,
): CommandDiagnosticsCollector {
  return new Collector(options);
}

class Collector implements CommandDiagnosticsCollector {
  readonly #backend: CommandDiagnosticBackend;
  readonly #redact: (value: string) => string;
  readonly #limits: Readonly<CommandDiagnosticLimits>;
  readonly #records: CommandDiagnostic[] = [];
  readonly #pending = new Map<string, PendingCommand>();
  #usedBytes = 0;
  #droppedRecords = 0;
  #malformedLines = 0;
  #finished = false;
  #snapshot?: CommandDiagnosticSnapshot;

  constructor(options: CommandDiagnosticsOptions) {
    this.#backend = options.backend;
    this.#redact = options.redact;
    this.#limits = normalizeLimits(options.limits);
  }

  observeLine(line: string): void {
    if (this.#finished || line.trim().length === 0) return;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      this.#malformedLines += 1;
      return;
    }
    this.observeRecord(record);
  }

  observeRecord(record: unknown): void {
    const parsed = asRecord(record);
    if (this.#finished || parsed === undefined) return;
    if (this.#backend === "codex") {
      this.#observeCodex(parsed);
      return;
    }
    this.#observeClaudeFamily(parsed);
  }

  finish(): CommandDiagnosticSnapshot {
    if (this.#snapshot !== undefined) return this.#snapshot;
    this.#finished = true;
    for (const pending of this.#pending.values()) {
      this.#retain(pending, undefined);
    }
    this.#pending.clear();
    this.#snapshot = Object.freeze({
      records: Object.freeze([...this.#records]),
      usedBytes: this.#usedBytes,
      droppedRecords: this.#droppedRecords,
      malformedLines: this.#malformedLines,
    });
    return this.#snapshot;
  }

  #observeCodex(record: Record<string, unknown>): void {
    const item = asRecord(record.item);
    if (item === undefined || item.type !== "command_execution") return;

    const id = stringValue(item.id);
    const phase = stringValue(record.type);
    const command = stringValue(item.command);
    const cwd = firstString(
      item.cwd,
      item.working_directory,
      item.workingDirectory,
    );
    if (phase === "item.started") {
      if (id !== undefined && command !== undefined) {
        this.#pending.set(id, { id, tool: "command_execution", command, cwd });
      }
      return;
    }
    if (phase !== "item.completed") return;

    const pending = id === undefined ? undefined : this.#pending.get(id);
    const resolvedCommand = command ?? pending?.command;
    if (resolvedCommand === undefined) return;

    const stdout =
      firstString(item.stdout, item.output) ??
      firstString(item.aggregated_output) ??
      "";
    const stderr = firstString(item.stderr) ?? "";
    const exitCode = firstInteger(
      item.exit_code,
      item.exitCode,
      extractExitCode(stdout),
      extractExitCode(stderr),
    );
    const status = normalizeStatus(firstString(item.status), exitCode);

    this.#retain(
      {
        id: id ?? pending?.id ?? "",
        tool: "command_execution",
        command: resolvedCommand,
        cwd: cwd ?? pending?.cwd,
      },
      {
        stdout,
        stderr,
        exitCode,
        status,
      },
    );
    if (id !== undefined) this.#pending.delete(id);
  }

  #observeClaudeFamily(record: Record<string, unknown>): void {
    const body = asRecord(record.message);
    const content = body?.content;
    if (!Array.isArray(content)) return;

    for (const value of content) {
      const block = asRecord(value);
      if (block === undefined) continue;
      if (block.type === "tool_use") {
        this.#observeToolUse(block);
      } else if (block.type === "tool_result") {
        this.#observeToolResult(block);
      }
    }
  }

  #observeToolUse(block: Record<string, unknown>): void {
    const id = stringValue(block.id);
    const input = asRecord(block.input);
    const command = stringValue(input?.command);
    if (id === undefined || command === undefined) return;

    this.#pending.set(id, {
      id,
      tool: stringValue(block.name),
      command,
      cwd: firstString(
        input?.cwd,
        input?.working_directory,
        input?.workingDirectory,
        input?.workdir,
      ),
    });
  }

  #observeToolResult(block: Record<string, unknown>): void {
    const id = stringValue(block.tool_use_id);
    if (id === undefined) return;
    const pending = this.#pending.get(id);
    if (pending === undefined) return;

    const result = extractToolResultOutput(block);
    this.#retain(pending, result);
    this.#pending.delete(id);
  }

  #retain(
    command: Pick<PendingCommand, "id" | "tool" | "command" | "cwd">,
    result: ToolResultOutput | undefined,
  ): void {
    const stdout = this.#boundOutput(result?.stdout ?? "");
    const stderr = this.#boundOutput(result?.stderr ?? "");
    const record: CommandDiagnostic = {
      backend: this.#backend,
      ...(command.id.length > 0 ? { id: this.#redact(command.id) } : {}),
      ...(command.tool === undefined
        ? {}
        : { tool: this.#redact(command.tool) }),
      command: this.#redact(command.command),
      ...(command.cwd === undefined ? {} : { cwd: this.#redact(command.cwd) }),
      exitCode: result?.exitCode ?? null,
      status:
        result?.status ?? normalizeStatus(undefined, result?.exitCode ?? null),
      completed: result !== undefined,
      stdoutTail: stdout.text,
      stderrTail: stderr.text,
      stdoutBytes: stdout.bytes,
      stderrBytes: stderr.bytes,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    };
    const recordBytes = Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
    if (
      this.#records.length >= this.#limits.maxRecords ||
      this.#usedBytes + recordBytes > this.#limits.totalBudgetBytes
    ) {
      this.#droppedRecords += 1;
      return;
    }
    this.#records.push(record);
    this.#usedBytes += recordBytes;
  }

  #boundOutput(value: string): OutputTail {
    const redacted = this.#redact(value);
    const bytes = Buffer.byteLength(redacted, "utf8");
    if (bytes <= this.#limits.outputTailBytes) {
      return { text: redacted, bytes, truncated: false };
    }

    const buffer = Buffer.from(redacted, "utf8");
    let start = buffer.length - this.#limits.outputTailBytes;
    while (
      start < buffer.length &&
      (buffer[start]! & 0b1100_0000) === 0b1000_0000
    ) {
      start += 1;
    }
    return {
      text: buffer.subarray(start).toString("utf8"),
      bytes,
      truncated: true,
    };
  }
}

function normalizeLimits(
  overrides: Partial<CommandDiagnosticLimits> | undefined,
): Readonly<CommandDiagnosticLimits> {
  const limits = {
    ...DEFAULT_COMMAND_DIAGNOSTIC_LIMITS,
    ...overrides,
  };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`Command diagnostic limit ${name} must be positive`);
    }
  }
  return Object.freeze(limits);
}

function extractToolResultOutput(
  block: Record<string, unknown>,
): ToolResultOutput {
  const content = block.content;
  const contentRecord = asRecord(content);
  const contentArray = Array.isArray(content) ? content : undefined;
  const streamValues = collectStreamValues(contentArray);
  const stdout =
    firstString(block.stdout, contentRecord?.stdout, streamValues.stdout) ?? "";
  const stderr =
    firstString(block.stderr, contentRecord?.stderr, streamValues.stderr) ?? "";
  const combined = contentText(content);
  const resolvedStdout =
    stdout.length > 0 || stderr.length > 0 ? stdout : combined;
  const exitCode = firstInteger(
    block.exit_code,
    block.exitCode,
    contentRecord?.exit_code,
    contentRecord?.exitCode,
    extractExitCode(combined),
  );
  const explicitStatus = normalizeStatus(
    firstString(block.status, contentRecord?.status),
    null,
  );
  const status =
    explicitStatus !== "unknown"
      ? explicitStatus
      : block.is_error === true
        ? "failure"
        : exitCode !== null
          ? exitCode === 0
            ? "success"
            : "failure"
          : block.is_error === false
            ? "success"
            : undefined;

  return {
    stdout: resolvedStdout,
    stderr,
    exitCode,
    ...(status === undefined ? {} : { status }),
  };
}

function collectStreamValues(content: readonly unknown[] | undefined): {
  readonly stdout?: string;
  readonly stderr?: string;
} {
  if (content === undefined) return {};
  const stdout: string[] = [];
  const stderr: string[] = [];
  for (const value of content) {
    const block = asRecord(value);
    if (block === undefined) continue;
    const out = stringValue(block.stdout);
    const err = stringValue(block.stderr);
    if (out !== undefined) stdout.push(out);
    if (err !== undefined) stderr.push(err);
  }
  return {
    ...(stdout.length === 0 ? {} : { stdout: stdout.join("") }),
    ...(stderr.length === 0 ? {} : { stderr: stderr.join("") }),
  };
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map(contentText)
      .filter((part) => part.length > 0)
      .join("\n");
  }
  const record = asRecord(value);
  if (record === undefined) return value == null ? "" : String(value);
  const text = stringValue(record.text);
  if (text !== undefined) return text;
  if (record.content !== undefined) return contentText(record.content);
  const stdout = stringValue(record.stdout);
  const stderr = stringValue(record.stderr);
  if (stdout !== undefined || stderr !== undefined) {
    return [stdout, stderr]
      .filter((part): part is string => part !== undefined)
      .join("");
  }
  try {
    return JSON.stringify(record);
  } catch {
    return "";
  }
}

function normalizeStatus(
  value: string | undefined,
  exitCode: number | null,
): CommandDiagnosticStatus {
  if (exitCode !== null && exitCode !== 0) return "failure";
  switch (value?.toLowerCase()) {
    case "completed":
    case "success":
    case "succeeded":
    case "ok":
      return "success";
    case "failed":
    case "failure":
    case "error":
      return "failure";
  }
  if (exitCode === 0) return "success";
  return "unknown";
}

function extractExitCode(value: string): number | null {
  const match = EXIT_CODE_PATTERN.exec(value);
  if (match === null) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function firstInteger(...values: unknown[]): number | null {
  for (const value of values) {
    if (Number.isSafeInteger(value)) return value as number;
    if (typeof value === "string" && /^-?\d+$/.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
  }
  return null;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const result = stringValue(value);
    if (result !== undefined) return result;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
