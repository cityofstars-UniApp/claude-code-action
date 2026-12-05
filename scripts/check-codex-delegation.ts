import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  CODEX_MAIN_MARKER,
  CODEX_SUBAGENT_MARKER,
} from "../src/diagnostics/delegation";
import { resolveModelPair } from "../src/providers/model-routing";

interface GatewayRecord {
  readonly role?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly host?: unknown;
  readonly method?: unknown;
  readonly path?: unknown;
  readonly status?: unknown;
  readonly ok?: unknown;
}

interface DelegationRecord {
  readonly spawnCalls?: unknown;
  readonly childCompletions?: unknown;
  readonly markers?: unknown;
}

export interface DelegationCheckResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly summary: readonly string[];
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readGatewayRecords(path: string): GatewayRecord[] {
  const records: GatewayRecord[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("gateway record is not an object");
    }
    records.push(parsed as GatewayRecord);
  }
  return records;
}

function isSuccessfulGatewayRecord(
  value: GatewayRecord,
  expected: {
    role: "main" | "subagent";
    provider: string;
    model: string;
    host: string;
  },
): boolean {
  return (
    value.role === expected.role &&
    value.provider === expected.provider &&
    value.model === expected.model &&
    value.host === expected.host &&
    value.method === "POST" &&
    value.path === "/v1/responses" &&
    typeof value.status === "number" &&
    value.status >= 200 &&
    value.status < 300 &&
    value.ok === true
  );
}

function hasUnsafeGatewayFields(value: GatewayRecord): boolean {
  return Object.keys(value).some((key) =>
    /authorization|api.?key|token|request|response|body|prompt|header/i.test(
      key,
    ),
  );
}

export function checkCodexDelegationArtifacts(
  diagnosticDir: string,
  mainReference: string,
  subagentReference: string,
): DelegationCheckResult {
  const errors: string[] = [];
  const summary: string[] = [];
  const root = resolve(diagnosticDir);
  const pair = resolveModelPair("codex", mainReference, subagentReference);
  if (pair.main.provider === pair.sub.provider) {
    errors.push(
      "delegation smoke requires distinct main and subagent providers",
    );
  }
  const mainHost = new URL(pair.main.endpoint).hostname;
  const subagentHost = new URL(pair.sub.endpoint).hostname;

  const requiredFiles = [
    "summary.md",
    "gateway.jsonl",
    "delegation.json",
    "events.jsonl",
    "result.json",
    "host.log",
    "native.jsonl",
  ];
  for (const name of requiredFiles) {
    if (!existsSync(join(root, name))) errors.push("missing " + name);
  }
  if (errors.length > 0) return { ok: false, errors, summary };

  const summaryText = readFileSync(join(root, "summary.md"), "utf8");
  if (!summaryText.includes("- Status: success")) {
    errors.push("summary does not report success");
  }
  if (!summaryText.includes("- Route: gateway")) {
    errors.push("summary does not report the gateway route");
  }
  if (!summaryText.includes("- Model (main): " + mainReference)) {
    errors.push("summary does not report the configured main model");
  }
  if (!summaryText.includes("- Model (subagent): " + subagentReference)) {
    errors.push("summary does not report the configured subagent model");
  }

  let gateway: GatewayRecord[] = [];
  try {
    gateway = readGatewayRecords(join(root, "gateway.jsonl"));
  } catch {
    errors.push("gateway.jsonl could not be parsed");
  }
  if (gateway.some(hasUnsafeGatewayFields)) {
    errors.push("gateway.jsonl contains content-bearing or credential fields");
  }
  const mainObserved = gateway.some((record) =>
    isSuccessfulGatewayRecord(record, {
      role: "main",
      provider: pair.main.provider,
      model: pair.main.model,
      host: mainHost,
    }),
  );
  const subagentObserved = gateway.some((record) =>
    isSuccessfulGatewayRecord(record, {
      role: "subagent",
      provider: pair.sub.provider,
      model: pair.sub.model,
      host: subagentHost,
    }),
  );
  if (!mainObserved)
    errors.push("main gateway request was not observed as 2xx");
  if (!subagentObserved) {
    errors.push("subagent gateway request was not observed as 2xx");
  }

  let delegation: DelegationRecord | undefined;
  try {
    const parsed = readJson(join(root, "delegation.json"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      delegation = parsed as DelegationRecord;
    } else {
      errors.push("delegation.json is not an object");
    }
  } catch {
    errors.push("delegation.json could not be parsed");
  }
  const spawnCalls = Array.isArray(delegation?.spawnCalls)
    ? delegation.spawnCalls
    : [];
  const childCompletions = Array.isArray(delegation?.childCompletions)
    ? delegation.childCompletions
    : [];
  const markers =
    typeof delegation?.markers === "object" && delegation.markers !== null
      ? (delegation.markers as Record<string, unknown>)
      : {};
  const spawned = spawnCalls.some((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return false;
    }
    const call = value as Record<string, unknown>;
    return (
      Array.isArray(call.receiverThreadIds) &&
      call.receiverThreadIds.length > 0 &&
      typeof call.callId === "string" &&
      call.callId.length > 0
    );
  });
  const completedChild = childCompletions.some((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return false;
    }
    const completion = value as Record<string, unknown>;
    return (
      typeof completion.threadId === "string" &&
      ["completed", "complete", "success", "succeeded"].includes(
        String(completion.status),
      )
    );
  });
  if (!spawned)
    errors.push("no native spawn_agent call with a receiver was found");
  if (!completedChild) errors.push("no completed child agent was found");
  if (markers.parentMain !== true || markers.parentSubagent !== true) {
    errors.push("delegation markers are incomplete");
  }

  let finalText = "";
  try {
    const result = readJson(join(root, "result.json")) as Record<
      string,
      unknown
    >;
    finalText = typeof result.finalText === "string" ? result.finalText : "";
    if (result.status !== "success")
      errors.push("result.json is not successful");
  } catch {
    errors.push("result.json could not be parsed");
  }
  if (!finalText.includes(CODEX_MAIN_MARKER)) {
    errors.push("final text is missing the main marker");
  }
  if (!finalText.includes(CODEX_SUBAGENT_MARKER)) {
    errors.push("final text is missing the subagent marker");
  }

  const native = readFileSync(join(root, "native.jsonl"), "utf8");
  if (!native.includes("collab_tool_call")) {
    errors.push("native.jsonl has no collab_tool_call evidence");
  }

  summary.push(
    "main " + mainReference + " -> " + mainHost,
    "subagent " + subagentReference + " -> " + subagentHost,
    "spawn_calls=" + spawnCalls.length,
    "completed_children=" + childCompletions.length,
  );
  return { ok: errors.length === 0, errors, summary };
}

if (import.meta.main) {
  const [diagnosticDir, mainReference, subagentReference] =
    process.argv.slice(2);
  if (!diagnosticDir || !mainReference || !subagentReference) {
    console.error(
      "usage: bun scripts/check-codex-delegation.ts <diagnostic-dir> <main-model> <subagent-model>",
    );
    process.exit(2);
  }
  try {
    const result = checkCodexDelegationArtifacts(
      diagnosticDir,
      mainReference,
      subagentReference,
    );
    if (!result.ok) {
      for (const error of result.errors) console.error("FAIL: " + error);
      process.exit(1);
    }
    for (const line of result.summary) console.log(line);
    console.log("PASS: Codex delegation evidence is complete");
  } catch {
    console.error("FAIL: Codex delegation evidence could not be read");
    process.exit(1);
  }
}
