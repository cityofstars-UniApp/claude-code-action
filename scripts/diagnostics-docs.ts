import { readFile } from "node:fs/promises";
import { join } from "node:path";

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
  type DiagnosticMode,
} from "../src/diagnostics/session";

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
      "Records the summary data and also writes backend-native JSONL for protocol-level diagnosis.",
    nativeRecords: "`native.jsonl` is created and retained.",
  },
} satisfies Record<DiagnosticMode, ModeDocumentation>;

const DIAGNOSTIC_ARTIFACTS = [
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
    name: "summary.md",
    produced: "Always",
    contents:
      "Human-readable status, model route, CLI version, error phase, and recent test commands.",
  },
  {
    name: "events.jsonl",
    produced: "When the run provides a normalized events file",
    contents: "Credential-redacted copy of the normalized event stream.",
  },
  {
    name: "result.json",
    produced: "When the run provides a normalized result file",
    contents: "Credential-redacted copy of the normalized result manifest.",
  },
  {
    name: "native.jsonl",
    produced: "Only when diagnostic mode is `full`",
    contents:
      "Credential-redacted backend-native records observed by the host.",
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

const TICK = String.fromCharCode(96);

function formatBytes(bytes: number): string {
  const kib = bytes / 1024;
  if (Number.isInteger(kib) && kib < 1024) {
    return String(kib) + " KiB (" + bytes.toLocaleString("en-US") + " bytes)";
  }
  const mib = bytes / (1024 * 1024);
  return String(mib) + " MiB (" + bytes.toLocaleString("en-US") + " bytes)";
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

export function renderDiagnosticLimits(): string {
  return [
    "| Limit | Value | Behavior |",
    "| --- | --- | --- |",
    "| Per-stream tail | " +
      inlineCode(formatBytes(LIMIT_VALUES.outputTailBytes)) +
      " | Each command retains at most this many stdout bytes and this many stderr bytes; truncation keeps the tail on a UTF-8 boundary. |",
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
    "| Redaction | Exact secrets plus credential formats | Every persisted artifact receives exact-secret, Authorization, and known credential-format redaction before write. |",
  ].join("\n");
}

export function renderDiagnosticGatewayFields(): string {
  return [
    "| Field | Meaning |",
    "| --- | --- |",
    "| `seq` | Host-owned monotonic gateway request sequence. |",
    "| `backend` | `codex` or `claude`. |",
    "| `role` | Configured role: `main` or `subagent`. |",
    "| `provider` | Catalog provider selected for the route. |",
    "| `model` | Provider model ID selected for the route. |",
    "| `host` | Upstream hostname; never a URL with credentials. |",
    "| `method` | HTTP method, currently `POST`. |",
    "| `path` | Gateway API path. |",
    "| `status` | Upstream HTTP status. |",
    "| `ok` | Whether the status is 2xx. |",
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
  "diagnostic-limits": renderDiagnosticLimits,
  "diagnostic-gateway-fields": renderDiagnosticGatewayFields,
  "diagnostic-action-mapping": renderDiagnosticActionMapping,
};
