import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WORKFLOW_DIAGNOSTICS_FULL_COMMAND_TAIL_BYTES } from "../src/flows/workflow-diagnostics-artifacts";

import {
  COMMAND_DIAGNOSTIC_TOTAL_BUDGET_BYTES,
  COMMAND_OUTPUT_TAIL_BYTES,
  MAX_COMMAND_DIAGNOSTIC_RECORDS,
  type CommandDiagnostic,
  type CommandDiagnosticLimits,
} from "../src/diagnostics/command-diagnostics";
import {
  GATEWAY_DIAGNOSTIC_RECORD_LIMIT,
  GATEWAY_DIAGNOSTIC_BUDGET_BYTES,
  HOST_LOG_LIMIT_BYTES,
  HOST_PROCESS_STDERR_CAPTURE_LIMIT_BYTES,
  type DiagnosticMode,
} from "../src/diagnostics/session";
import {
  MAX_REPOSITORY_CONTEXT_BYTES,
  MAX_REPOSITORY_CONTEXT_ENTRIES,
} from "../src/github/pr-review-repository-context";
import {
  MAX_REPOSITORY_PR_DIFF_BYTES,
  MAX_REPOSITORY_PR_FILES,
} from "../src/github/pr-agent-review";
import {
  WORKSPACE_GLOB_CALLS,
  WORKSPACE_GLOB_ENTRIES,
  WORKSPACE_MAX_FILE_BYTES,
  WORKSPACE_MAX_GREP_SCAN_BYTES,
  WORKSPACE_MAX_LARGE_FILE_BYTES,
  WORKSPACE_READ_CALLS,
  WORKSPACE_READ_FILE_BYTES,
  WORKSPACE_GREP_CALLS,
  WORKSPACE_GREP_HITS,
  WORKSPACE_GREP_RESPONSE_BYTES,
  WORKSPACE_TOTAL_GREP_BYTES,
  WORKSPACE_TOTAL_READ_BYTES,
} from "../src/mcp/workspace-tools-server";

type ActionEntry = {
  readonly description?: string;
  readonly default?: unknown;
  readonly value?: string;
};

type ActionMetadata = {
  readonly inputs?: Record<string, ActionEntry>;
  readonly outputs?: Record<string, ActionEntry>;
};

interface ModeDocumentation {
  readonly behavior: string;
  readonly nativeRecords: string;
}

const MODE_DOCUMENTATION = {
  summary: {
    behavior:
      "Default. Records normalized command records and bounded stdout/stderr tails.",
    nativeRecords: "Not retained.",
  },
  full: {
    behavior:
      "Retains full Agent transcripts, including prompts, tool content, reasoning and raw CLI errors.",
    nativeRecords: "`native.jsonl` is created and retained.",
  },
} satisfies Record<DiagnosticMode, ModeDocumentation>;

const DIAGNOSTIC_ARTIFACTS = [
  {
    name: "agent.json",
    produced: "Always in each Agent directory",
    contents:
      "Stable `agentName` and `stageId`, backend, status, run ID, route, and observed models for machine-readable Agent identification.",
  },
  {
    name: "host.log",
    produced: "Always",
    contents: "Bounded host lifecycle messages and diagnostic-session notes.",
  },
  {
    name: "commands.jsonl",
    produced: "Always",
    contents: "Normalized command records and bounded output tails.",
  },
  {
    name: "gateway.jsonl",
    produced: "When a loopback model gateway is used",
    contents:
      "Bounded model, role, provider, upstream host, status, and route fields without request or response content.",
  },
  {
    name: "delegation.json",
    produced: "Codex managed runs",
    contents:
      "Bounded native spawn-call, child-completion, and fixed probe-marker evidence.",
  },
  {
    name: "publication.json",
    produced: "When host publication fails",
    contents:
      "Redacted publication status, phase, error code, and bounded error message.",
  },
  {
    name: "repository-context.json",
    produced: "When legacy internal repository review context is enabled",
    contents:
      "Bounded context mode, exact SHAs, snapshot and diff sizes, Read/Glob/Grep allowlist and counters, truncation, and tool errors; never repository or diff content.",
  },
  {
    name: "summary.md",
    produced: "Always",
    contents:
      "Human-readable Agent and stage names, status, model route, CLI version, error phase, and recent test commands.",
  },
  {
    name: "stages.json",
    produced: "At the root of each workflow diagnostics package",
    contents:
      "Node status, attempts and paths to available evidence for this workflow run.",
  },
  {
    name: "result-mcp.jsonl",
    produced: "When the attempt provides Result MCP events",
    contents:
      "Bounded audit of prompt assembly, draft operations and finalization.",
  },
  {
    name: "events.jsonl",
    produced: "When the run provides a normalized events file",
    contents: "Normalized event stream with mode-specific filtering.",
  },
  {
    name: "result.json",
    produced: "When the run provides a normalized result file",
    contents: "Normalized result manifest with mode-specific filtering.",
  },
  {
    name: "turns.json",
    produced: "Full workflow attempts",
    contents:
      "Ordered turn directories, session identifiers, transcript parts and incomplete flags.",
  },
  {
    name: "session.jsonl",
    produced: "Full workflow turns",
    contents:
      "Ordered Host, CLI and Result MCP records, split at record boundaries.",
  },
  {
    name: "native.jsonl",
    produced: "Only when diagnostic mode is `full`",
    contents:
      "Observed backend records. Only Host GitHub credentials and their authentication forms are masked.",
  },
] as const;

const COMMAND_FIELDS: ReadonlyArray<{
  readonly name: keyof CommandDiagnostic;
  readonly description: string;
}> = [
  { name: "backend", description: "Backend that emitted the command record." },
  {
    name: "id",
    description: "Backend tool or command identifier when present.",
  },
  { name: "tool", description: "Backend tool name when present." },
  { name: "command", description: "Command text reported by the backend." },
  { name: "cwd", description: "Working directory reported by the backend." },
  {
    name: "exitCode",
    description: "Exit code, or `null` when it was not reported.",
  },
  {
    name: "status",
    description: "Normalized `success`, `failure`, or `unknown` status.",
  },
  {
    name: "completed",
    description: "Whether a matching result record was observed.",
  },
  {
    name: "stdoutTail",
    description: "UTF-8-safe tail of stdout, bounded per command.",
  },
  {
    name: "stderrTail",
    description: "UTF-8-safe tail of stderr, bounded per command.",
  },
  { name: "stdoutBytes", description: "Captured stdout byte count." },
  { name: "stderrBytes", description: "Captured stderr byte count." },
  {
    name: "stdoutTruncated",
    description: "Whether stdout exceeded the per-stream tail limit.",
  },
  {
    name: "stderrTruncated",
    description: "Whether stderr exceeded the per-stream tail limit.",
  },
];

const LIMIT_VALUES: Readonly<CommandDiagnosticLimits> = {
  outputTailBytes: COMMAND_OUTPUT_TAIL_BYTES,
  totalBudgetBytes: COMMAND_DIAGNOSTIC_TOTAL_BUDGET_BYTES,
  maxRecords: MAX_COMMAND_DIAGNOSTIC_RECORDS,
};

const REPOSITORY_CONTEXT_FIELDS = [
  ["contextMode", "The enabled review context mode: `repository`."],
  ["repository", "Reviewed repository in `owner/name` form."],
  ["headSha", "Exact reviewed head commit captured by the host."],
  ["baseSha", "Exact pull request base commit captured by the host."],
  ["changedFiles", "Changed files included in the aggregate diff."],
  ["snapshotEntries", "Files counted across the head and base snapshots."],
  ["snapshotBytes", "Bytes counted across the head and base snapshots."],
  ["diffBytes", "Bytes in the complete aggregate base-to-head diff."],
  ["allowedTools", "Fixed workspace tool names exposed to the backend."],
  ["listCalls", "Workspace Glob calls observed by the host."],
  ["readCalls", "Workspace Read calls observed by the host."],
  ["searchCalls", "Workspace Grep calls observed by the host."],
  [
    "filesRead",
    "Successful file-read operations; repeated reads are counted again.",
  ],
  ["bytesRead", "Bytes returned by file-read operations."],
  ["searchHits", "Grep lines or entries returned within the budget."],
  ["searchBytes", "Bytes returned by Grep operations."],
  ["truncated", "Whether any tool response hit a response or result cap."],
  ["errors", "Rejected or failed workspace-tool calls."],
] as const;

const REPOSITORY_CONTEXT_PHASES = [
  [
    "snapshot",
    "Read PR metadata, every changed-file page, and the aggregate diff.",
  ],
  [
    "repository-materialization",
    "Fetch exact commits and write the head, base, and review snapshots.",
  ],
  [
    "workspace-mount",
    "Prepare the fixed read-only workspace paths and working directory.",
  ],
  [
    "workspace-staging",
    "Write the fixed workspace MCP files after validating backend bundles.",
  ],
  [
    "tool-policy",
    "Verify the backend and internal workspace server enforce the read-only tool surface.",
  ],
  [
    "model-request",
    "Start the model request only after context and policy checks pass.",
  ],
  [
    "result-validation",
    "Validate the strict JSON report, paths, and right-side diff lines.",
  ],
  [
    "publish",
    "Recheck PR freshness and make at most one host-owned GitHub write.",
  ],
] as const;

const TICK = String.fromCharCode(96);

function formatBytes(bytes: number): string {
  const kib = bytes / 1024;
  if (Number.isInteger(kib) && kib < 1024) {
    return String(kib) + " KiB (" + bytes.toLocaleString("en-US") + " bytes)";
  }
  const mib = bytes / (1024 * 1024);
  if (mib < 1024) {
    return String(mib) + " MiB (" + bytes.toLocaleString("en-US") + " bytes)";
  }
  const gib = mib / 1024;
  return String(gib) + " GiB (" + bytes.toLocaleString("en-US") + " bytes)";
}

function inlineCode(value: string): string {
  return TICK + value.replaceAll(TICK, "'") + TICK;
}

function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\s+/g, " ").trim();
}

function formatDefault(value: unknown): string {
  if (value === undefined) return "-";
  if (value === "") return "(empty)";
  return inlineCode(String(value));
}

export function renderDiagnosticModes(): string {
  return [
    "| Mode | Behavior | Native record retention |",
    "| --- | --- | --- |",
    ...Object.entries(MODE_DOCUMENTATION).map(([mode, documentation]) => {
      return (
        "| " +
        inlineCode(mode) +
        " | " +
        escapeTableCell(documentation.behavior) +
        " | " +
        escapeTableCell(documentation.nativeRecords) +
        " |"
      );
    }),
  ].join("\n");
}

export function renderDiagnosticArtifacts(): string {
  return [
    "| Artifact | Produced | Contents |",
    "| --- | --- | --- |",
    ...DIAGNOSTIC_ARTIFACTS.map((artifact) => {
      return (
        "| " +
        inlineCode(artifact.name) +
        " | " +
        escapeTableCell(artifact.produced) +
        " | " +
        escapeTableCell(artifact.contents) +
        " |"
      );
    }),
  ].join("\n");
}

export function renderDiagnosticCommandFields(): string {
  return [
    "| Field | Meaning |",
    "| --- | --- |",
    ...COMMAND_FIELDS.map((field) => {
      return (
        "| " +
        inlineCode(field.name) +
        " | " +
        escapeTableCell(field.description) +
        " |"
      );
    }),
  ].join("\n");
}

export function renderDiagnosticHostProcessFields(): string {
  return [
    "| Field | Meaning |",
    "| --- | --- |",
    "| `phase` | Host-managed phase, such as `install`, `package-validation`, or `bundle-validation`. |",
    "| `operation` | Fixed operation label without the full environment or credentials. |",
    "| `exitCode` | Child exit code, or `null` when unavailable. |",
    "| `signal` | Terminating signal, or `null` when unavailable. |",
    "| `timedOut` | Whether the host-terminated child exceeded its deadline. |",
    "| `cancelled` | Whether cancellation was recorded before cleanup. |",
    "| `stdioError` | Whether the stderr stream reported an error. |",
    "| `closeTimedOut` | Whether the child exited but its stdio close did not arrive during the grace period. |",
    "| `stderrBytes` | Total stderr bytes observed; text is never retained. |",
    "| `stderrOverflow` | Whether observed stderr exceeded the bounded capture limit. |",
  ].join("\n");
}

export function renderDiagnosticLimits(): string {
  return [
    "| Limit | Value | Behavior |",
    "| --- | --- | --- |",
    "| Per-stream tail | " +
      inlineCode(formatBytes(LIMIT_VALUES.outputTailBytes)) +
      " | Default command capture limit for each of stdout and stderr. Truncation keeps the tail on a UTF-8 boundary. |",
    "| Full workflow command tail | " +
      inlineCode(formatBytes(WORKFLOW_DIAGNOSTICS_FULL_COMMAND_TAIL_BYTES)) +
      " | Default per-stream limit in the workflow artifact builder for full mode. Earlier capture limits still apply. |",
    "| Host-process stderr retention | " +
      inlineCode("None") +
      " | Host-process stderr text is never persisted. Only byte count, overflow state, exit metadata, and bounded lifecycle flags are recorded. |",
    "| Host-process stderr threshold | " +
      inlineCode(formatBytes(HOST_PROCESS_STDERR_CAPTURE_LIMIT_BYTES)) +
      " | Exceeding this threshold is reported as `stderrOverflow: true` without retaining any text. |",
    "| Serialized command budget | " +
      inlineCode(formatBytes(LIMIT_VALUES.totalBudgetBytes)) +
      " | Older command records are dropped when retained JSON would exceed the budget. |",
    "| Command records | " +
      inlineCode(LIMIT_VALUES.maxRecords.toLocaleString("en-US")) +
      " | At most this many command records are retained per run. |",
    "| Host log | " +
      inlineCode(formatBytes(HOST_LOG_LIMIT_BYTES)) +
      " | Older `host.log` content is removed when the log exceeds the cap. |",
    "| Gateway request records | " +
      inlineCode(GATEWAY_DIAGNOSTIC_RECORD_LIMIT.toLocaleString("en-US")) +
      " | At most this many gateway observations are retained. |",
    "| Gateway request budget | " +
      inlineCode(formatBytes(GATEWAY_DIAGNOSTIC_BUDGET_BYTES)) +
      " | Gateway observations stop before exceeding the serialized byte budget. |",
    "| Redaction | Mode-specific | Summary filters secrets and credential formats. Full masks only Host GitHub credentials and their authentication forms. |",
  ].join("\n");
}

export function renderDiagnosticGatewayFields(): string {
  return [
    "| Field | Meaning |",
    "| --- | --- |",
    "| `seq` | Host-owned monotonic sequence within a CLI execution. |",
    "| `backend` | `codex`. |",
    "| `role` | Configured role: `main` or `subagent`. |",
    "| `provider` | Catalog provider selected for the route. |",
    "| `model` | Provider model ID selected for the route. |",
    "| `host` | Upstream hostname; never a URL with credentials. |",
    "| `method` | HTTP method, currently `POST`. |",
    "| `path` | Responses API path. |",
    "| `status` | Upstream status or the gateway's local failure status. |",
    "| `ok` | Whether the attempt completed successfully. |",
    "| `stageId`, `agentName` | Configured workflow node and Agent identities when available. |",
    "| `attemptIndex`, `turnKind` | Node attempt index and initial or resume turn. |",
    "| `attempt`, `maxAttempts` | Upstream attempt number and configured limit. |",
    "| `queueWaitMs`, `cooldownWaitMs` | FIFO wait and the portion attributable to shared cooldown. |",
    "| `backoffMs` | Retry delay in milliseconds. |",
    "| `retryable` | Whether the upstream failure qualified for retry. |",
    "| `outcome` | Success, retry, exhaustion, cancellation, rejection, queue overload, or stream failure. |",
  ].join("\n");
}

export function renderRepositoryContextFields(): string {
  return [
    "| Field | Meaning |",
    "| --- | --- |",
    ...REPOSITORY_CONTEXT_FIELDS.map(
      ([name, description]) =>
        `| ${inlineCode(name)} | ${escapeTableCell(description)} |`,
    ),
  ].join("\n");
}

export function renderRepositoryContextBudgets(): string {
  return [
    "| Budget | Fixed value | Behavior |",
    "| --- | --- | --- |",
    `| Changed files | ${inlineCode(MAX_REPOSITORY_PR_FILES.toLocaleString("en-US"))} | Legacy repository mode fails instead of truncating a larger changed-file set. |`,
    `| Aggregate diff | ${inlineCode(formatBytes(MAX_REPOSITORY_PR_DIFF_BYTES))} | The complete base-to-head diff fails the run when it exceeds this limit. |`,
    `| Snapshot files | ${inlineCode(MAX_REPOSITORY_CONTEXT_ENTRIES.toLocaleString("en-US"))} | Head and base regular-file counts are combined. |`,
    `| Snapshot bytes | ${inlineCode(formatBytes(MAX_REPOSITORY_CONTEXT_BYTES))} | Head and base file sizes are combined. |`,
    `| Glob calls | ${inlineCode(WORKSPACE_GLOB_CALLS.toLocaleString("en-US"))} | Each response returns at most ${inlineCode(WORKSPACE_GLOB_ENTRIES.toLocaleString("en-US"))} files. |`,
    `| Single Read output | ${inlineCode(formatBytes(WORKSPACE_READ_FILE_BYTES))} | Larger reads are rejected or bounded according to the tool contract. |`,
    `| Total Read output | ${inlineCode(formatBytes(WORKSPACE_TOTAL_READ_BYTES))} across ${inlineCode(WORKSPACE_READ_CALLS.toLocaleString("en-US"))} calls | Further reads fail without partial success. |`,
    `| Grep calls | ${inlineCode(WORKSPACE_GREP_CALLS.toLocaleString("en-US"))} | Each response is capped at ${inlineCode(formatBytes(WORKSPACE_GREP_RESPONSE_BYTES))} and ${inlineCode(WORKSPACE_GREP_HITS.toLocaleString("en-US"))} lines or entries. |`,
    `| Total Grep output | ${inlineCode(formatBytes(WORKSPACE_TOTAL_GREP_BYTES))} | Further searches fail without partial success. |`,
    `| Default readable file | ${inlineCode(formatBytes(WORKSPACE_MAX_FILE_BYTES))} | Read rejects larger files unless allow_large is set. |`,
    `| allow_large maximum | ${inlineCode(formatBytes(WORKSPACE_MAX_LARGE_FILE_BYTES))} | The largest file the Read tool will open. |`,
    `| Grep scan per request | ${inlineCode(formatBytes(WORKSPACE_MAX_GREP_SCAN_BYTES))} | Grep stops within the fixed scan budget. |`,
  ].join("\n");
}

export function renderRepositoryContextPhases(): string {
  return [
    "| Host stage | Responsibility |",
    "| --- | --- |",
    ...REPOSITORY_CONTEXT_PHASES.map(
      ([phase, responsibility]) =>
        `| ${inlineCode(phase)} | ${escapeTableCell(responsibility)} |`,
    ),
  ].join("\n");
}

export function renderRepositoryContextDiagnostics(): string {
  return [
    "### Recorded fields",
    "",
    renderRepositoryContextFields(),
    "",
    "### Fixed budgets",
    "",
    renderRepositoryContextBudgets(),
    "",
    "### Failure stages",
    "",
    "Workspace-tools failures in repository mode are attributed to the host stage below. The normalized runner outcome still uses the shared contract phases.",
    "",
    renderRepositoryContextPhases(),
  ].join("\n");
}

export async function renderDiagnosticActionMapping(
  root: string,
): Promise<string> {
  const action = Bun.YAML.parse(
    await readFile(join(root, "action.yml"), "utf8"),
  ) as ActionMetadata;
  const inputs = Object.entries(action.inputs ?? {})
    .filter(([name]) => name.startsWith("diagnostic_"))
    .sort(([left], [right]) => left.localeCompare(right));
  const outputs = Object.entries(action.outputs ?? {})
    .filter(([name]) => name.startsWith("diagnostic_"))
    .sort(([left], [right]) => left.localeCompare(right));

  if (!inputs.some(([name]) => name === "diagnostic_mode")) {
    throw new Error("action.yml is missing the diagnostic_mode input");
  }
  if (!outputs.some(([name]) => name === "diagnostic_dir")) {
    throw new Error("action.yml is missing the diagnostic_dir output");
  }

  return [
    "| Direction | Name | Default | Runtime metadata | Description |",
    "| --- | --- | --- | --- | --- |",
    ...inputs.map(([name, entry]) => {
      return (
        "| Input | " +
        inlineCode(name) +
        " | " +
        formatDefault(entry.default) +
        " | Workflow value mapped to the root Action input. | " +
        escapeTableCell(entry.description ?? "") +
        " |"
      );
    }),
    ...outputs.map(([name, entry]) => {
      return (
        "| Output | " +
        inlineCode(name) +
        " | - | " +
        inlineCode(entry.value ?? "") +
        " | " +
        escapeTableCell(entry.description ?? "") +
        " |"
      );
    }),
  ].join("\n");
}

export const diagnosticsDocsBlocks = {
  "diagnostic-modes": renderDiagnosticModes,
  "diagnostic-artifacts": renderDiagnosticArtifacts,
  "diagnostic-command-fields": renderDiagnosticCommandFields,
  "diagnostic-host-process-fields": renderDiagnosticHostProcessFields,
  "diagnostic-limits": renderDiagnosticLimits,
  "diagnostic-gateway-fields": renderDiagnosticGatewayFields,
  "repository-context-diagnostics": renderRepositoryContextDiagnostics,
  "diagnostic-action-mapping": renderDiagnosticActionMapping,
};
