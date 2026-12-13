/**
 * Backend-neutral ("normalized") run report reader.
 *
 * This is the second reader of execution artifacts next to the legacy Claude
 * `Turn[]` reader in `format-turns.ts`. It never treats a `result.json`
 * manifest as a `Turn[]`: identity, status and duration come from the
 * validated `AgentRunOutcome`, and tool/conversation/usage detail comes from
 * that same run's `events.jsonl`.
 *
 * Two readers exist on purpose:
 * - the committed reader (`readNormalizedRunReport`) verifies the run marker,
 *   same-directory artifact paths, contiguous sequence numbers, a single
 *   `run.started`/`run.finished` pair and that the terminal event agrees with
 *   the result manifest. A committed report cannot be assembled from mixed or
 *   tampered artifacts.
 * - the partial reader (`readPartialNormalizedRunReport`) is for diagnosing a
 *   crashed run. It still verifies the run marker, but tolerates a truncated
 *   tail and missing detail events.
 *
 * Rules both readers keep:
 * - Missing usage or cost is omitted, never reported as zero.
 * - Every rendered string goes through the same `redactSecrets` sanitizer the
 *   legacy report uses.
 * - Rendering is display-only. Nothing here posts a comment, and the caller's
 *   `finalText` is never re-published by this module.
 * - Errors carry paths and code words only; a raw parse error or artifact
 *   content is not retained as a cause.
 */
import { readFileSync, realpathSync } from "fs";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import {
  backendIdSchema,
  isRunnerOwnedEventKind,
  parseAgentRunOutcome,
  parseBackendEvent,
} from "../../base-action/src/contracts";
import type {
  AgentRunOutcome,
  BackendEvent,
  BackendId,
  RunStatus,
} from "../../base-action/src/contracts";
import type { PersistedArtifactEvent } from "../../base-action/src/artifacts/writer";
import { redactSecrets } from "../github/utils/sanitizer";

/** File names the artifact writer owns; a committed reader requires them. */
const RESULT_FILE_NAME = "result.json";
const EVENTS_FILE_NAME = "events.jsonl";
const RUN_MARKER_FILE_NAME = "run.meta.json";

export type NormalizedReportErrorCode =
  | "INVALID_MANIFEST"
  | "RUN_MISMATCH"
  | "INVALID_RUN_MARKER"
  | "INVALID_EVENT_STREAM"
  | "INVALID_ARTIFACT_PATH"
  | "ARTIFACT_READ_FAILED";

/** Typed failure for normalized artifact reading. Messages carry paths only. */
export class NormalizedReportError extends Error {
  readonly code: NormalizedReportErrorCode;

  constructor(code: NormalizedReportErrorCode, message: string) {
    super(message);
    this.name = "NormalizedReportError";
    this.code = code;
  }
}

/**
 * Validates a `result.json`-shaped value with the shared contract. The zod
 * error is deliberately not chained: it can echo parsed input fragments.
 */
export function parseNormalizedOutcome(input: unknown): AgentRunOutcome {
  try {
    return parseAgentRunOutcome(input);
  } catch {
    throw new NormalizedReportError(
      "INVALID_MANIFEST",
      "normalized result manifest failed contract validation",
    );
  }
}

/**
 * `result.json` is a normalized manifest, not a legacy `Turn[]`. The legacy
 * reader still accepts arrays; this predicate is what a dispatcher should use
 * before choosing between them.
 */
export function isNormalizedManifest(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { schemaVersion?: unknown }).schemaVersion === 1 &&
    typeof (value as { runId?: unknown }).runId === "string"
  );
}

export type NormalizedEventStream = {
  /** Every persisted record, including runner-owned start/finish markers. */
  events: PersistedArtifactEvent[];
  /** Adapter events that passed contract validation. */
  backendEvents: BackendEvent[];
  warnings: string[];
};

export type RunIdentity = {
  runId: string;
  backend: BackendId;
};

const emptyStream = (): NormalizedEventStream => ({
  events: [],
  backendEvents: [],
  warnings: [],
});

function invalidEventStream(message: string): NormalizedReportError {
  return new NormalizedReportError("INVALID_EVENT_STREAM", message);
}

function parsePersistedRecord(
  raw: string,
  identity: RunIdentity,
): PersistedArtifactEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidEventStream("events.jsonl contains a line that is not JSON");
  }

  if (!isRecord(parsed)) {
    throw invalidEventStream(
      "events.jsonl contains a line that is not an event",
    );
  }

  const backend = backendIdSchema.safeParse(parsed.backend);
  if (
    parsed.schemaVersion !== 1 ||
    typeof parsed.runId !== "string" ||
    typeof parsed.seq !== "number" ||
    !Number.isInteger(parsed.seq) ||
    parsed.seq < 0 ||
    typeof parsed.timestamp !== "string" ||
    typeof parsed.kind !== "string" ||
    parsed.kind === "" ||
    !backend.success
  ) {
    throw invalidEventStream("events.jsonl contains a malformed event record");
  }

  if (parsed.runId !== identity.runId) {
    throw new NormalizedReportError(
      "RUN_MISMATCH",
      "events.jsonl belongs to a different run",
    );
  }
  if (backend.data !== identity.backend) {
    throw new NormalizedReportError(
      "RUN_MISMATCH",
      "events.jsonl belongs to a different backend",
    );
  }

  return {
    schemaVersion: 1,
    runId: parsed.runId,
    seq: parsed.seq,
    timestamp: parsed.timestamp,
    backend: backend.data,
    kind: parsed.kind,
    data: parsed.data,
  };
}

function parseAdapterEvent(event: PersistedArtifactEvent): BackendEvent {
  try {
    return parseBackendEvent({ kind: event.kind, data: event.data });
  } catch {
    throw invalidEventStream(
      `events.jsonl contains a malformed ${event.kind} event`,
    );
  }
}

/**
 * Partial/diagnostic parser.
 *
 * Tolerates a truncated trailing line and skips malformed detail records so a
 * crashed run can still be inspected. It must not be used as the committed
 * result reader: `parseCommittedEvents` is the strict one.
 */
export function parseNormalizedEvents(
  content: string,
  identity: RunIdentity,
): NormalizedEventStream {
  const stream = emptyStream();
  const lines = content.split("\n");
  const lastIndex = lines.reduce(
    (last, line, index) => (line.trim() !== "" ? index : last),
    -1,
  );
  let lastSeq = -1;

  for (let index = 0; index < lines.length; index++) {
    const raw = (lines[index] ?? "").trim();
    if (raw === "") continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      stream.warnings.push(
        index === lastIndex
          ? "ignored a truncated trailing events.jsonl line"
          : `ignored event line ${index + 1}: not valid JSON`,
      );
      continue;
    }

    if (!isRecord(parsed)) {
      stream.warnings.push(
        `ignored event line ${index + 1}: not a persisted event record`,
      );
      continue;
    }

    const backend = backendIdSchema.safeParse(parsed.backend);
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.runId !== "string" ||
      typeof parsed.seq !== "number" ||
      !Number.isInteger(parsed.seq) ||
      parsed.seq < 0 ||
      typeof parsed.timestamp !== "string" ||
      typeof parsed.kind !== "string" ||
      parsed.kind === "" ||
      !backend.success
    ) {
      stream.warnings.push(
        `ignored event line ${index + 1}: not a persisted event record`,
      );
      continue;
    }

    if (parsed.runId !== identity.runId) {
      throw new NormalizedReportError(
        "RUN_MISMATCH",
        "events.jsonl belongs to a different run",
      );
    }
    if (backend.data !== identity.backend) {
      throw new NormalizedReportError(
        "RUN_MISMATCH",
        "events.jsonl belongs to a different backend",
      );
    }

    const event: PersistedArtifactEvent = {
      schemaVersion: 1,
      runId: parsed.runId,
      seq: parsed.seq,
      timestamp: parsed.timestamp,
      backend: backend.data,
      kind: parsed.kind,
      data: parsed.data,
    };

    if (event.seq <= lastSeq) {
      stream.warnings.push(
        `event line ${index + 1} is out of order; report uses file order`,
      );
    }
    lastSeq = event.seq;
    stream.events.push(event);

    if (isRunnerOwnedEventKind(event.kind)) continue;

    try {
      stream.backendEvents.push(
        parseBackendEvent({ kind: event.kind, data: event.data }),
      );
    } catch {
      stream.warnings.push(
        `ignored malformed ${event.kind} event at seq ${event.seq}`,
      );
    }
  }

  return stream;
}

function terminalEventMatches(
  data: unknown,
  outcome: AgentRunOutcome,
): boolean {
  if (!isRecord(data)) return false;
  return (
    data.status === outcome.status &&
    data.conclusion === outcome.conclusion &&
    data.phase === outcome.phase &&
    data.durationMs === outcome.durationMs
  );
}

/**
 * Strict parser for a committed run's `events.jsonl`.
 *
 * Requires contiguous sequence numbers starting at 1, exactly one
 * `run.started` as the first record and one `run.finished` as the last, valid
 * adapter events, and a terminal record whose status/conclusion/phase/duration
 * equal the already validated outcome. Any deviation is an error: a committed
 * report is not assembled from a partially rewritten stream.
 */
export function parseCommittedEvents(
  content: string,
  outcome: AgentRunOutcome,
): NormalizedEventStream {
  const stream = emptyStream();
  const lines = content.split("\n").filter((line) => line.trim() !== "");

  if (lines.length < 2) {
    throw invalidEventStream(
      "events.jsonl does not contain a start and finish event",
    );
  }

  let expectedSeq = 1;
  let startedCount = 0;
  let finishedCount = 0;
  let finishIndex = -1;
  let finishData: unknown;

  for (let index = 0; index < lines.length; index++) {
    const event = parsePersistedRecord(lines[index] ?? "", {
      runId: outcome.runId,
      backend: outcome.backend,
    });

    if (event.seq !== expectedSeq) {
      throw invalidEventStream(
        "events.jsonl sequence is not contiguous from 1",
      );
    }
    expectedSeq++;

    if (index === 0 && event.kind !== "run.started") {
      throw invalidEventStream("events.jsonl does not start with run.started");
    }

    if (event.kind === "run.started") {
      startedCount++;
    } else if (event.kind === "run.finished") {
      finishedCount++;
      if (finishedCount === 1) {
        finishIndex = index;
        finishData = event.data;
      }
    }

    stream.events.push(event);
    if (!isRunnerOwnedEventKind(event.kind)) {
      stream.backendEvents.push(parseAdapterEvent(event));
    }
  }

  if (startedCount !== 1) {
    throw invalidEventStream(
      "events.jsonl must contain exactly one run.started event",
    );
  }
  if (finishedCount === 0) {
    throw invalidEventStream("events.jsonl has no run.finished event");
  }
  if (finishedCount > 1) {
    throw invalidEventStream("events.jsonl has more than one run.finished");
  }
  if (finishIndex !== lines.length - 1) {
    throw invalidEventStream("events.jsonl continues after run.finished");
  }
  if (!terminalEventMatches(finishData, outcome)) {
    throw invalidEventStream(
      "the run.finished event does not match the result manifest",
    );
  }

  return stream;
}

export type NormalizedUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
};

const USAGE_METRICS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
] as const;

type UsageMetric = (typeof USAGE_METRICS)[number];

/**
 * Events that can only happen inside an agent turn. A turn snapshot that
 * follows one of them belongs to a new turn; two turn snapshots with none of
 * them in between describe the same turn reported again.
 */
const TURN_ACTIVITY_KINDS = new Set<BackendEvent["kind"]>([
  "message",
  "tool.started",
  "tool.finished",
  "file.changed",
]);

/**
 * Reduces `usage.updated` events without double counting.
 *
 * A `session`/`task` snapshot is absolute, so the latest one wins per metric
 * (session outranks task). When a backend only reports turn snapshots and
 * deltas, those are summed. A turn snapshot is never added on top of a
 * session snapshot. `null` means "present but unknown" and is skipped, so an
 * unknown metric stays absent instead of becoming zero.
 *
 * Turn snapshots carry no turn id, so summing them blindly would double count
 * a backend that reports the same turn twice (a retry, or a partial snapshot
 * followed by the final one). The stream itself marks turn boundaries: every
 * turn produces at least one message/tool/file event, so a turn snapshot with
 * no such activity since the previous turn snapshot is the same turn re-
 * reported. Only that turn's contribution is replaced: earlier turns are
 * already banked and an independent `delta` is never discarded, so a repeat
 * snapshot corrects the current turn instead of resetting the total. The
 * remaining ambiguity — a new turn that emits no activity event at all — is
 * not resolvable from this contract and is documented rather than guessed at.
 */
export function summarizeNormalizedUsage(
  events: readonly BackendEvent[],
): NormalizedUsage {
  const snapshots: Partial<
    Record<UsageMetric, { value: number; rank: number }>
  > = {};
  /** Banked total: completed turns plus every independent delta. */
  const banked = new Map<UsageMetric, number>();
  /** The in-progress turn's latest snapshot, not yet part of `banked`. */
  const openTurn = new Map<
    UsageMetric,
    { value: number; generation: number }
  >();
  let generation = 0;

  for (const event of events) {
    if (TURN_ACTIVITY_KINDS.has(event.kind)) {
      generation++;
      continue;
    }
    if (event.kind !== "usage.updated") continue;
    const data = event.data;
    const isWideSnapshot =
      data.mode === "snapshot" &&
      (data.scope === "session" || data.scope === "task");

    for (const metric of USAGE_METRICS) {
      const value = data[metric];
      if (value === undefined || value === null) continue;

      if (isWideSnapshot) {
        const rank = data.scope === "session" ? 2 : 1;
        const current = snapshots[metric];
        if (current === undefined || rank >= current.rank) {
          snapshots[metric] = { value, rank };
        }
        continue;
      }

      if (data.mode !== "snapshot") {
        // A delta is an increment: it stays even if the turn is re-reported.
        banked.set(metric, (banked.get(metric) ?? 0) + value);
        continue;
      }

      const open = openTurn.get(metric);
      if (open !== undefined && open.generation === generation) {
        // Same turn reported again: keep the earlier turns and the deltas,
        // replace only this turn's contribution.
        open.value = value;
        continue;
      }
      if (open !== undefined) {
        // A new turn started: the previous one is now final.
        banked.set(metric, (banked.get(metric) ?? 0) + open.value);
      }
      openTurn.set(metric, { value, generation });
    }
  }

  const usage: NormalizedUsage = {};
  for (const metric of USAGE_METRICS) {
    const value =
      snapshots[metric]?.value ??
      (banked.has(metric) || openTurn.has(metric)
        ? (banked.get(metric) ?? 0) + (openTurn.get(metric)?.value ?? 0)
        : undefined);
    if (value !== undefined) {
      usage[metric] = value;
    }
  }
  return usage;
}

export type NormalizedReport = {
  outcome: AgentRunOutcome;
  events: readonly BackendEvent[];
  usage: NormalizedUsage;
  warnings: string[];
};

export function createNormalizedReport(
  outcome: AgentRunOutcome,
  stream: NormalizedEventStream,
): NormalizedReport {
  return {
    outcome,
    events: stream.backendEvents,
    usage: summarizeNormalizedUsage(stream.backendEvents),
    warnings: [...(outcome.warnings ?? []), ...stream.warnings],
  };
}

const BACKEND_LABELS: Record<BackendId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  codebuddy: "CodeBuddy",
  fake: "Fake Agent",
};

const STATUS_LABELS: Record<RunStatus, string> = {
  success: "✅ Success",
  failure: "❌ Failure",
  cancelled: "⏹️ Cancelled",
  timed_out: "⏱️ Timed out",
};

/** Per-item cap so one huge message cannot dominate the step summary. */
const MAX_RENDERED_TEXT = 4_000;

function clip(text: string, limit = MAX_RENDERED_TEXT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 3)}...`;
}

function formatDuration(durationMs: number): string {
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function renderHeader(outcome: AgentRunOutcome): string {
  const label = BACKEND_LABELS[outcome.backend] ?? "Agent";
  let markdown = `## ${label} Report\n\n`;
  markdown += `**Status:** ${STATUS_LABELS[outcome.status] ?? outcome.status}`;
  markdown += ` | **Duration:** ${formatDuration(outcome.durationMs)}\n\n`;
  markdown += `**Backend:** \`${outcome.backend}\``;
  if (outcome.backendVersion) markdown += ` ${outcome.backendVersion}`;
  if (outcome.exitCode !== undefined) {
    markdown += ` | **Exit code:** ${outcome.exitCode}`;
  }
  markdown += "\n\n";

  if (outcome.session) {
    markdown += `**Session:** \`${outcome.session.id}\`\n\n`;
  }
  if (outcome.error) {
    markdown += `**Error:** \`${outcome.error.code}\` — ${outcome.error.message}\n\n`;
  }
  return markdown;
}

function renderUsage(usage: NormalizedUsage): string {
  const tokenParts: string[] = [];
  if (usage.inputTokens !== undefined) {
    tokenParts.push(`${usage.inputTokens} input`);
  }
  if (usage.outputTokens !== undefined) {
    tokenParts.push(`${usage.outputTokens} output`);
  }
  if (tokenParts.length === 0 && usage.totalTokens !== undefined) {
    tokenParts.push(`${usage.totalTokens} total`);
  }

  let markdown = "### Usage\n\n";
  markdown +=
    tokenParts.length > 0
      ? `**Tokens:** ${tokenParts.join(", ")}\n\n`
      : "**Tokens:** unknown\n\n";
  // An absent cost is reported as unknown. It must never look like $0.0000.
  markdown +=
    usage.costUsd !== undefined
      ? `**Cost:** $${usage.costUsd.toFixed(4)}\n\n`
      : "**Cost:** unknown\n\n";
  return markdown;
}

function renderConversation(events: readonly BackendEvent[]): string {
  let markdown = "";
  let toolLines: string[] = [];
  const fileLines: string[] = [];
  const diagnosticLines: string[] = [];

  const flushTools = () => {
    if (toolLines.length === 0) return;
    markdown += `### Tool activity\n\n${toolLines.join("\n")}\n\n---\n\n`;
    toolLines = [];
  };

  for (const event of events) {
    if (event.kind === "message") {
      flushTools();
      const role = event.data.role === "assistant" ? "Assistant" : "User";
      const text = clip(redactSecrets(event.data.text)).trim();
      if (text !== "") {
        markdown += `#### ${role}\n\n${text}\n\n---\n\n`;
      }
    } else if (event.kind === "tool.started") {
      toolLines.push(`- \`${event.data.tool}\` started`);
    } else if (event.kind === "tool.finished") {
      const exit =
        event.data.exitCode !== undefined
          ? ` (exit ${event.data.exitCode})`
          : "";
      toolLines.push(`- \`${event.data.tool}\` ${event.data.status}${exit}`);
      if (event.data.error) {
        toolLines.push(
          `  - error: ${clip(redactSecrets(event.data.error), 300)}`,
        );
      }
    } else if (event.kind === "file.changed") {
      fileLines.push(`- \`${event.data.path}\` (${event.data.change})`);
    } else if (event.kind === "diagnostic") {
      diagnosticLines.push(
        `- **${event.data.severity}** \`${event.data.code}\`: ${clip(
          redactSecrets(event.data.message),
          300,
        )}`,
      );
    }
  }

  flushTools();

  if (fileLines.length > 0) {
    markdown += `### Files changed\n\n${fileLines.join("\n")}\n\n---\n\n`;
  }
  if (diagnosticLines.length > 0) {
    markdown += `### Diagnostics\n\n${diagnosticLines.join("\n")}\n\n---\n\n`;
  }

  return markdown;
}

function renderFinalAnswer(report: NormalizedReport): string {
  const finalText = report.outcome.finalText;
  if (finalText === undefined || finalText.trim() === "") return "";

  // The tracking comment is owned by the cross-module update path. This
  // renderer only shows the answer in the step summary and never publishes it,
  // so a second copy cannot appear on the pull request from here.
  const lastAssistant = [...report.events]
    .reverse()
    .find(
      (event): event is Extract<BackendEvent, { kind: "message" }> =>
        event.kind === "message" && event.data.role === "assistant",
    );
  if (lastAssistant && lastAssistant.data.text.trim() === finalText.trim()) {
    return "";
  }

  return `### Final answer\n\n${clip(redactSecrets(finalText))}\n\n---\n\n`;
}

/**
 * Renders a normalized report. Status and duration come from the outcome, not
 * from event text, and unknown usage is labelled instead of filled with zero.
 */
export function formatNormalizedReport(report: NormalizedReport): string {
  let markdown = renderHeader(report.outcome);
  markdown += renderConversation(report.events);
  markdown += renderFinalAnswer(report);
  markdown += renderUsage(report.usage);

  if (report.warnings.length > 0) {
    markdown += "### Warnings\n\n";
    for (const warning of report.warnings) {
      markdown += `- ${clip(redactSecrets(warning), 300)}\n`;
    }
    markdown += "\n";
  }

  // Runtime output may contain credentials that are not registered as
  // workflow secrets, so redact known formats before this gets published.
  return redactSecrets(markdown).trim();
}

/**
 * Canonical location of an artifact path, for the "same run directory" checks.
 *
 * `resolve` only compares path strings, so a symlink or junction placed inside
 * the run directory could point the reader at another run's file while the
 * lexical comparison still passes. `realpath` follows those links. When the
 * file (or its directory) cannot be resolved — a missing artifact in a partial
 * run — the lexical path is kept, which never widens the check beyond the path
 * the caller passed.
 */
function canonicalArtifactPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    try {
      return join(realpathSync.native(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

/** True when both artifacts resolve into the same real directory. */
function isSameArtifactDirectory(a: string, b: string): boolean {
  return (
    dirname(canonicalArtifactPath(a)) === dirname(canonicalArtifactPath(b))
  );
}

function assertCommittedResultPath(resultFile: string): void {
  if (
    typeof resultFile !== "string" ||
    resultFile === "" ||
    !isAbsolute(resultFile) ||
    basename(resultFile) !== RESULT_FILE_NAME
  ) {
    throw new NormalizedReportError(
      "INVALID_ARTIFACT_PATH",
      `the committed result path must be an absolute ${RESULT_FILE_NAME} path`,
    );
  }
}

function assertCommittedEventsPath(
  eventsFile: string,
  resultFile: string,
): void {
  if (
    typeof eventsFile !== "string" ||
    eventsFile === "" ||
    !isAbsolute(eventsFile) ||
    basename(eventsFile) !== EVENTS_FILE_NAME
  ) {
    throw new NormalizedReportError(
      "INVALID_ARTIFACT_PATH",
      `the committed events path must be an absolute ${EVENTS_FILE_NAME} path`,
    );
  }
  if (!isSameArtifactDirectory(eventsFile, resultFile)) {
    throw new NormalizedReportError(
      "INVALID_ARTIFACT_PATH",
      "the events artifact is not in the result manifest's run directory",
    );
  }
}

export type ArtifactReadFile = (path: string) => string;

function defaultReadFile(path: string): string {
  return readFileSync(path, "utf8");
}

/**
 * Verifies `run.meta.json` in the result manifest's directory: it must name
 * this run and backend. This is the same identity the artifact writer checks,
 * so a directory cannot be adopted from another run.
 */
function verifyRunMarker(
  readFile: ArtifactReadFile,
  resultFile: string,
  outcome: AgentRunOutcome,
): void {
  const markerPath = join(dirname(resultFile), RUN_MARKER_FILE_NAME);

  // A marker symlinked in from another run's directory would satisfy the
  // identity check below for a colliding run id, so the marker has to resolve
  // into the same real directory as the manifest.
  if (!isSameArtifactDirectory(markerPath, resultFile)) {
    throw new NormalizedReportError(
      "INVALID_ARTIFACT_PATH",
      `the run marker ${RUN_MARKER_FILE_NAME} is not in the result manifest's run directory`,
    );
  }

  let content: string;
  try {
    content = readFile(markerPath);
  } catch {
    throw new NormalizedReportError(
      "INVALID_RUN_MARKER",
      `the run marker ${RUN_MARKER_FILE_NAME} could not be read`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new NormalizedReportError(
      "INVALID_RUN_MARKER",
      `the run marker ${RUN_MARKER_FILE_NAME} is not valid JSON`,
    );
  }

  if (
    !isRecord(parsed) ||
    parsed.schemaVersion !== 1 ||
    typeof parsed.runId !== "string" ||
    !backendIdSchema.safeParse(parsed.backend).success
  ) {
    throw new NormalizedReportError(
      "INVALID_RUN_MARKER",
      `the run marker ${RUN_MARKER_FILE_NAME} is malformed`,
    );
  }

  if (parsed.runId !== outcome.runId || parsed.backend !== outcome.backend) {
    throw new NormalizedReportError(
      "RUN_MISMATCH",
      "the run marker names a different run or backend",
    );
  }
}

function readManifestOutcome(
  readFile: ArtifactReadFile,
  resultFile: string,
  expectedRunId: string,
): AgentRunOutcome {
  assertCommittedResultPath(resultFile);

  let content: string;
  try {
    content = readFile(resultFile);
  } catch {
    throw new NormalizedReportError(
      "ARTIFACT_READ_FAILED",
      `could not read ${RESULT_FILE_NAME}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new NormalizedReportError(
      "INVALID_MANIFEST",
      "normalized result manifest is not valid JSON",
    );
  }

  const outcome = parseNormalizedOutcome(parsed);
  if (outcome.runId !== expectedRunId) {
    throw new NormalizedReportError(
      "RUN_MISMATCH",
      "result manifest belongs to a different run",
    );
  }
  if (
    outcome.artifacts.resultFile !== undefined &&
    canonicalArtifactPath(outcome.artifacts.resultFile) !==
      canonicalArtifactPath(resultFile)
  ) {
    throw new NormalizedReportError(
      "INVALID_ARTIFACT_PATH",
      "the result manifest points at a different result file",
    );
  }

  return outcome;
}

function readAndVerifyCommittedEvents(
  readFile: ArtifactReadFile,
  outcome: AgentRunOutcome,
  resultFile: string,
): NormalizedEventStream {
  const eventsFile = outcome.artifacts.eventsFile;
  if (eventsFile === undefined) {
    if (outcome.status === "success") {
      throw new NormalizedReportError(
        "INVALID_EVENT_STREAM",
        "a committed successful run has no events artifact to verify",
      );
    }
    return {
      ...emptyStream(),
      warnings: ["this run has no events artifact"],
    };
  }

  assertCommittedEventsPath(eventsFile, resultFile);

  let content: string;
  try {
    content = readFile(eventsFile);
  } catch {
    throw new NormalizedReportError(
      "ARTIFACT_READ_FAILED",
      `could not read ${EVENTS_FILE_NAME}`,
    );
  }

  return parseCommittedEvents(content, outcome);
}

export type ReadNormalizedRunOptions = {
  /** Absolute path to this run's `result.json`. Never inferred from cwd. */
  resultFile: string;
  /** Identity of the current run; a manifest for another run is rejected. */
  expectedRunId: string;
  /** Injectable reader for tests. Defaults to `readFileSync`. */
  readFile?: ArtifactReadFile;
};

/**
 * Committed reader: the current run's marker, manifest and events are
 * verified to belong together before anything is rendered.
 */
export function readNormalizedRunReport(
  options: ReadNormalizedRunOptions,
): NormalizedReport {
  const readFile = options.readFile ?? defaultReadFile;
  const outcome = readManifestOutcome(
    readFile,
    options.resultFile,
    options.expectedRunId,
  );
  verifyRunMarker(readFile, options.resultFile, outcome);
  const stream = readAndVerifyCommittedEvents(
    readFile,
    outcome,
    options.resultFile,
  );
  return createNormalizedReport(outcome, stream);
}

/**
 * Partial reader for diagnosing a crashed run. The marker still has to name
 * this run, but a truncated tail or missing detail events are tolerated.
 * It is not a substitute for the committed reader.
 */
export function readPartialNormalizedRunReport(
  options: ReadNormalizedRunOptions,
): NormalizedReport {
  const readFile = options.readFile ?? defaultReadFile;
  const outcome = readManifestOutcome(
    readFile,
    options.resultFile,
    options.expectedRunId,
  );
  verifyRunMarker(readFile, options.resultFile, outcome);

  const eventsFile = outcome.artifacts.eventsFile;
  if (eventsFile === undefined) {
    return createNormalizedReport(outcome, {
      ...emptyStream(),
      warnings: ["this run has no events artifact"],
    });
  }

  assertCommittedEventsPath(eventsFile, options.resultFile);

  let content: string;
  try {
    content = readFile(eventsFile);
  } catch {
    return createNormalizedReport(outcome, {
      ...emptyStream(),
      warnings: ["events.jsonl could not be read; the report omits detail"],
    });
  }

  return createNormalizedReport(
    outcome,
    parseNormalizedEvents(content, {
      runId: outcome.runId,
      backend: outcome.backend,
    }),
  );
}

/**
 * Committed renderer for `result.json` already read into memory. Used by the
 * legacy `format-turns` CLI dispatcher. `resultFile` is required so the run
 * marker and events can be verified; a bare manifest blob is not enough.
 */
export function formatCommittedManifestContent(
  content: string,
  options: {
    resultFile: string;
    expectedRunId?: string;
    readFile?: ArtifactReadFile;
  },
): string {
  const readFile = options.readFile ?? defaultReadFile;

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new NormalizedReportError(
      "INVALID_MANIFEST",
      "normalized result manifest is not valid JSON",
    );
  }

  const outcome = parseNormalizedOutcome(parsed);
  const expectedRunId = options.expectedRunId ?? outcome.runId;
  if (outcome.runId !== expectedRunId) {
    throw new NormalizedReportError(
      "RUN_MISMATCH",
      "result manifest belongs to a different run",
    );
  }
  assertCommittedResultPath(options.resultFile);
  if (
    outcome.artifacts.resultFile !== undefined &&
    canonicalArtifactPath(outcome.artifacts.resultFile) !==
      canonicalArtifactPath(options.resultFile)
  ) {
    throw new NormalizedReportError(
      "INVALID_ARTIFACT_PATH",
      "the result manifest points at a different result file",
    );
  }
  verifyRunMarker(readFile, options.resultFile, outcome);

  return formatNormalizedReport(
    createNormalizedReport(
      outcome,
      readAndVerifyCommittedEvents(readFile, outcome, options.resultFile),
    ),
  );
}

/**
 * Diagnostic renderer for a bare manifest blob. It does not verify a run
 * marker and tolerates malformed detail events, so it must not be used to
 * publish a committed run's report.
 */
export function formatPartialManifestContent(
  content: string,
  options: { readFile?: ArtifactReadFile; eventsContent?: string } = {},
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new NormalizedReportError(
      "INVALID_MANIFEST",
      "normalized result manifest is not valid JSON",
    );
  }

  const outcome = parseNormalizedOutcome(parsed);
  let stream: NormalizedEventStream;

  if (options.eventsContent !== undefined) {
    stream = parseNormalizedEvents(options.eventsContent, {
      runId: outcome.runId,
      backend: outcome.backend,
    });
  } else {
    const eventsFile = outcome.artifacts.eventsFile;
    if (eventsFile === undefined) {
      stream = emptyStream();
    } else {
      try {
        stream = parseNormalizedEvents(
          (options.readFile ?? defaultReadFile)(eventsFile),
          { runId: outcome.runId, backend: outcome.backend },
        );
      } catch (error) {
        if (error instanceof NormalizedReportError) throw error;
        stream = {
          ...emptyStream(),
          warnings: ["events.jsonl could not be read; the report omits detail"],
        };
      }
    }
  }

  return formatNormalizedReport(createNormalizedReport(outcome, stream));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
