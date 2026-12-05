/**
 * Pure, best-effort extraction of Codex native subagent delegation evidence.
 *
 * This module intentionally accepts untyped backend records. Codex's JSONL
 * protocol has changed across releases, so the collector recognizes the
 * documented collab item shape and a small set of equivalent top-level event
 * forms while ignoring everything else. It never reads credentials, prompts or
 * arbitrary nested text and never throws on malformed input.
 */

export const DELEGATION_SCHEMA_VERSION = 1 as const;
export const MAX_DELEGATION_SPAWN_CALLS = 100;
export const MAX_DELEGATION_CHILD_COMPLETIONS = 100;
export const CODEX_MAIN_MARKER = "CODEX_MAIN_PROBE_A";
export const CODEX_SUBAGENT_MARKER = "CODEX_SUBAGENT_PROBE_B";

const MAX_FIELD_LENGTH = 512;
const MAX_AGENT_TEXT_LENGTH = 1024 * 1024;
const AGENT_TOOLS = new Set([
  "spawn_agent",
  "wait_agent",
  "followup_task",
  "send_message",
]);
const COLLAB_TOOLS = new Set(["spawn_agent", "wait_agent", "followup_task"]);
const TERMINAL_CHILD_STATUSES = new Set([
  "completed",
  "complete",
  "success",
  "succeeded",
  "failed",
  "failure",
  "error",
  "cancelled",
  "canceled",
  "timed_out",
  "timeout",
]);

export interface DelegationSpawnCall {
  readonly seq: number;
  readonly callId?: string;
  readonly senderThreadId?: string;
  readonly receiverThreadIds: readonly string[];
  readonly receiverAgents: readonly string[];
  readonly taskName?: string;
  readonly status: string;
}

export interface DelegationChildCompletion {
  readonly threadId: string;
  readonly status: string;
}

export interface DelegationMarkers {
  readonly parentMain: boolean;
  readonly parentSubagent: boolean;
}

export interface DelegationEvidence {
  readonly schemaVersion: typeof DELEGATION_SCHEMA_VERSION;
  readonly spawnCalls: readonly DelegationSpawnCall[];
  readonly childCompletions: readonly DelegationChildCompletion[];
  readonly markers: DelegationMarkers;
}

export interface DelegationCollector {
  /** Observe one already-parsed Codex native JSON record. */
  observe(record: unknown): void;
  /** Return a frozen, bounded snapshot. Repeated calls return the same object. */
  finish(): DelegationEvidence;
}

interface MutableSpawnCall {
  seq: number;
  callId?: string;
  senderThreadId?: string;
  receiverThreadIds: string[];
  receiverAgents: string[];
  taskName?: string;
  status: string;
}

interface CollabPayload {
  readonly payload: Record<string, unknown>;
  readonly eventType?: string;
  readonly normalizedTool?: string;
  readonly phase?: string;
}

export function createDelegationCollector(): DelegationCollector {
  return new Collector();
}

class Collector implements DelegationCollector {
  readonly #spawnCalls: MutableSpawnCall[] = [];
  readonly #spawnByCallId = new Map<string, MutableSpawnCall>();
  readonly #childCompletions: DelegationChildCompletion[] = [];
  readonly #childByThreadId = new Map<string, DelegationChildCompletion>();
  #parentMain = false;
  #parentSubagent = false;
  #finished = false;
  #snapshot?: DelegationEvidence;

  observe(record: unknown): void {
    if (this.#finished) return;

    try {
      const parsed = asRecord(record);
      if (parsed === undefined) return;

      this.#observeAgentText(parsed);

      const collab = findCollabPayload(parsed);
      if (collab !== undefined) this.#observeCollab(collab);
    } catch {
      // Diagnostics are evidence-only. A malformed field must not affect the
      // agent run or make the collector itself fail.
    }
  }

  finish(): DelegationEvidence {
    if (this.#snapshot !== undefined) return this.#snapshot;
    this.#finished = true;
    this.#snapshot = Object.freeze({
      schemaVersion: DELEGATION_SCHEMA_VERSION,
      spawnCalls: Object.freeze(
        this.#spawnCalls.map((call) =>
          Object.freeze({
            seq: call.seq,
            ...(call.callId === undefined ? {} : { callId: call.callId }),
            ...(call.senderThreadId === undefined
              ? {}
              : { senderThreadId: call.senderThreadId }),
            receiverThreadIds: Object.freeze([...call.receiverThreadIds]),
            receiverAgents: Object.freeze([...call.receiverAgents]),
            ...(call.taskName === undefined ? {} : { taskName: call.taskName }),
            status: call.status,
          }),
        ),
      ),
      childCompletions: Object.freeze(
        this.#childCompletions.map((completion) =>
          Object.freeze({
            threadId: completion.threadId,
            status: completion.status,
          }),
        ),
      ),
      markers: Object.freeze({
        parentMain: this.#parentMain,
        parentSubagent: this.#parentSubagent,
      }),
    });
    return this.#snapshot;
  }

  #observeAgentText(record: Record<string, unknown>): void {
    for (const text of agentTexts(record)) {
      if (text.includes(CODEX_MAIN_MARKER)) this.#parentMain = true;
      if (text.includes(CODEX_SUBAGENT_MARKER)) this.#parentSubagent = true;
    }
  }

  #observeCollab(collab: CollabPayload): void {
    const tool = collab.normalizedTool;
    if (tool === "spawn_agent") {
      this.#retainSpawnCall(collab);
    }

    this.#retainAgentsStates(collab.payload);
    this.#retainChildCompletions(collab);

    const nested =
      asRecord(collab.payload.data) ?? asRecord(collab.payload.payload);
    if (nested !== undefined) {
      const nestedTool = normalizeTool(nested.tool);
      if (nestedTool !== undefined && AGENT_TOOLS.has(nestedTool)) {
        this.#retainAgentsStates(nested);
        this.#retainChildCompletions({
          payload: nested,
          eventType: collab.eventType,
          normalizedTool: nestedTool,
          phase: collab.phase,
        });
      }
    }
  }

  #retainSpawnCall(collab: CollabPayload): void {
    const payload = collab.payload;
    const callId = firstString(payload.call_id, payload.callId, payload.id);
    const senderThreadId = firstString(
      payload.sender_thread_id,
      payload.senderThreadId,
      payload.sender,
    );
    const receiverThreadIds = stringList(
      payload.receiver_thread_ids,
      payload.receiverThreadIds,
      payload.receiver_thread_id,
      payload.receiverThreadId,
      payload.thread_ids,
    );
    const receiverAgents = stringList(
      payload.receiver_agents,
      payload.receiverAgents,
      payload.agents,
    );
    const taskName = firstString(payload.task_name, payload.taskName);
    const status = normalizeStatus(
      firstString(payload.status, payload.state, payload.outcome),
      statusFromPhase(collab.phase),
    );

    const existing =
      callId === undefined ? undefined : this.#spawnByCallId.get(callId);
    if (existing !== undefined) {
      if (
        existing.senderThreadId === undefined &&
        senderThreadId !== undefined
      ) {
        existing.senderThreadId = senderThreadId;
      }
      mergeStrings(existing.receiverThreadIds, receiverThreadIds);
      mergeStrings(existing.receiverAgents, receiverAgents);
      if (existing.taskName === undefined && taskName !== undefined) {
        existing.taskName = taskName;
      }
      existing.status = preferStatus(existing.status, status);
      return;
    }

    if (this.#spawnCalls.length >= MAX_DELEGATION_SPAWN_CALLS) return;
    const call: MutableSpawnCall = {
      seq: this.#spawnCalls.length + 1,
      ...(callId === undefined ? {} : { callId }),
      ...(senderThreadId === undefined ? {} : { senderThreadId }),
      receiverThreadIds,
      receiverAgents,
      ...(taskName === undefined ? {} : { taskName }),
      status,
    };
    this.#spawnCalls.push(call);
    if (callId !== undefined) this.#spawnByCallId.set(callId, call);
  }

  #retainAgentsStates(payload: Record<string, unknown>): void {
    const states =
      payload.agents_states ?? payload.agentsStates ?? payload.agent_states;
    if (Array.isArray(states)) {
      for (const value of states) {
        if (Array.isArray(value) && value.length >= 2) {
          this.#retainChildCompletion(value[0], value[1]);
          continue;
        }
        const state = asRecord(value);
        if (state === undefined) continue;
        const threadId = firstString(
          state.thread_id,
          state.threadId,
          state.agent_thread_id,
          state.agentThreadId,
          state.id,
        );
        const status = firstString(state.status, state.state, state.outcome);
        this.#retainChildCompletion(threadId, status);
      }
      return;
    }

    const stateMap = asRecord(states);
    if (stateMap === undefined) return;
    for (const [threadId, value] of Object.entries(stateMap)) {
      const state = asRecord(value);
      const resolvedThreadId =
        firstString(
          state?.thread_id,
          state?.threadId,
          state?.agent_thread_id,
          state?.agentThreadId,
        ) ?? threadId;
      this.#retainChildCompletion(
        resolvedThreadId,
        state === undefined
          ? typeof value === "string"
            ? value
            : undefined
          : firstString(state.status, state.state, state.outcome),
      );
    }
  }

  #retainChildCompletions(collab: CollabPayload): void {
    if (
      collab.normalizedTool === "spawn_agent" ||
      collab.normalizedTool === "send_message"
    ) {
      return;
    }

    const payload = collab.payload;
    const threadIds = stringList(
      payload.receiver_thread_ids,
      payload.receiverThreadIds,
      payload.receiver_thread_id,
      payload.receiverThreadId,
      payload.thread_id,
      payload.threadId,
      payload.agent_thread_id,
    );
    const explicitStatus = firstString(
      payload.status,
      payload.state,
      payload.outcome,
    );
    const explicitTerminalStatus = terminalStatus(explicitStatus);
    const inferredStatus =
      explicitStatus === undefined &&
      collab.normalizedTool === "wait_agent" &&
      collab.phase === "completed"
        ? "completed"
        : undefined;
    const completionStatus = explicitTerminalStatus ?? inferredStatus;

    if (threadIds.length === 0) {
      const activityThreadId =
        collab.normalizedTool === undefined
          ? firstString(
              payload.thread_id,
              payload.threadId,
              payload.agent_thread_id,
            )
          : undefined;
      if (activityThreadId !== undefined) {
        this.#retainChildCompletion(
          activityThreadId,
          completionStatus,
          explicitTerminalStatus !== undefined,
        );
      }
      return;
    }

    for (const threadId of threadIds) {
      this.#retainChildCompletion(
        threadId,
        completionStatus,
        explicitTerminalStatus !== undefined,
      );
    }
  }

  #retainChildCompletion(
    threadId: unknown,
    status: unknown,
    authoritative = true,
  ): void {
    const normalizedThreadId = safeString(threadId);
    if (normalizedThreadId === undefined) return;
    const normalizedStatus = terminalStatus(safeString(status));
    if (normalizedStatus === undefined) return;

    const existing = this.#childByThreadId.get(normalizedThreadId);
    if (existing !== undefined) {
      if (
        authoritative &&
        statusRank(normalizedStatus) >= statusRank(existing.status)
      ) {
        const completion = Object.freeze({
          threadId: normalizedThreadId,
          status: normalizedStatus,
        });
        this.#childCompletions[this.#childCompletions.indexOf(existing)] =
          completion;
        this.#childByThreadId.set(normalizedThreadId, completion);
      }
      return;
    }

    if (this.#childCompletions.length >= MAX_DELEGATION_CHILD_COMPLETIONS)
      return;
    const completion = Object.freeze({
      threadId: normalizedThreadId,
      status: normalizedStatus,
    });
    this.#childCompletions.push(completion);
    this.#childByThreadId.set(normalizedThreadId, completion);
  }
}

function findCollabPayload(
  record: Record<string, unknown>,
): CollabPayload | undefined {
  const eventType = safeString(record.type);
  const item = asRecord(record.item);
  if (item?.type === "collab_tool_call") {
    return {
      payload: item,
      eventType,
      normalizedTool: normalizeTool(item.tool),
      phase: phaseFromType(eventType),
    };
  }

  return isTopLevelCollabRecord(record, eventType)
    ? {
        payload: record,
        eventType,
        normalizedTool: normalizeTool(record.tool),
        phase: phaseFromType(eventType),
      }
    : undefined;
}

function isTopLevelCollabRecord(
  record: Record<string, unknown>,
  eventType: string | undefined,
): boolean {
  const type = normalizeName(eventType);
  if (type === undefined) return false;
  const tool = normalizeTool(record.tool);
  if (
    type.includes("collab_tool_call") ||
    type === "agent_activity" ||
    type === "collab_agent_activity" ||
    type === "agent_states" ||
    type === "collab_agent_states"
  ) {
    return true;
  }
  return (
    tool !== undefined &&
    COLLAB_TOOLS.has(tool) &&
    /(?:collab|agent|spawn|wait|follow|activity)/.test(type)
  );
}

function normalizeTool(value: unknown): string | undefined {
  const normalized = normalizeName(safeString(value));
  if (normalized === undefined) return undefined;
  const segment = normalized.split(".").at(-1);
  return segment !== undefined && AGENT_TOOLS.has(segment)
    ? segment
    : undefined;
}

function phaseFromType(value: string | undefined): string | undefined {
  const type = normalizeName(value);
  if (type === undefined) return undefined;
  if (
    type === "item.started" ||
    type.endsWith(".started") ||
    type.endsWith("_started")
  ) {
    return "started";
  }
  if (
    type === "item.completed" ||
    type.endsWith(".completed") ||
    type.endsWith("_completed")
  ) {
    return "completed";
  }
  if (
    type === "item.updated" ||
    type.endsWith(".updated") ||
    type.endsWith("_updated")
  ) {
    return "updated";
  }
  return undefined;
}

function agentTexts(record: Record<string, unknown>): string[] {
  const texts: string[] = [];
  const item = asRecord(record.item);
  const recordType = normalizeName(safeString(record.type));

  if (item !== undefined && isAgentTextType(item.type)) {
    appendTextFields(texts, item);
  }
  if (isAgentTextType(record.type)) {
    appendTextFields(texts, record);
  }

  const message = asRecord(record.message);
  if (isAssistantRecord(recordType, record.role)) {
    appendContentText(texts, record.content);
    appendTextFields(texts, record);
  }
  if (message !== undefined && isAssistantRecord(recordType, message.role)) {
    appendContentText(texts, message.content);
    appendTextFields(texts, message);
  }

  const payload = asRecord(record.payload);
  if (
    payload !== undefined &&
    normalizeName(safeString(payload.type)) === "message" &&
    isAssistantRecord(undefined, payload.role)
  ) {
    appendContentText(texts, payload.content);
    appendTextFields(texts, payload);
  }

  return texts;
}

function isAgentTextType(value: unknown): boolean {
  const type = normalizeName(safeString(value));
  return type === "agent_message" || type === "assistant_message";
}

function isAssistantRecord(
  recordType: string | undefined,
  role: unknown,
): boolean {
  return (
    recordType === "assistant" ||
    normalizeName(safeString(role)) === "assistant"
  );
}

function appendTextFields(
  target: string[],
  record: Record<string, unknown>,
): void {
  const text = agentTextValue(record.text);
  if (text !== undefined) target.push(text);
  const outputText = agentTextValue(record.output_text);
  if (outputText !== undefined) target.push(outputText);
}

function appendContentText(target: string[], content: unknown): void {
  if (typeof content === "string") {
    target.push(content.slice(0, MAX_AGENT_TEXT_LENGTH));
    return;
  }
  if (!Array.isArray(content)) return;
  for (const value of content) {
    if (typeof value === "string") {
      target.push(value.slice(0, MAX_AGENT_TEXT_LENGTH));
      continue;
    }
    const block = asRecord(value);
    if (block === undefined) continue;
    const blockType = normalizeName(safeString(block.type));
    if (
      blockType === "text" ||
      blockType === "output_text" ||
      blockType === "agent_message"
    ) {
      const text = agentTextValue(block.text);
      if (text !== undefined) target.push(text);
    }
  }
}

function normalizeStatus(
  value: string | undefined,
  fallback: string | undefined,
): string {
  const selected = value ?? fallback ?? "unknown";
  return selected.trim().toLowerCase().replaceAll(/\s+/g, "_");
}

function terminalStatus(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = normalizeStatus(value, undefined);
  return TERMINAL_CHILD_STATUSES.has(normalized) ? normalized : undefined;
}

function statusFromPhase(phase: string | undefined): string | undefined {
  if (phase === "started") return "started";
  if (phase === "updated") return "in_progress";
  if (phase === "completed") return "completed";
  return undefined;
}

function preferStatus(current: string, incoming: string): string {
  return statusRank(incoming) >= statusRank(current) ? incoming : current;
}

function statusRank(status: string): number {
  if (TERMINAL_CHILD_STATUSES.has(status)) return 2;
  if (status === "in_progress" || status === "running") return 1;
  return 0;
}

function mergeStrings(target: string[], values: readonly string[]): void {
  for (const value of values) {
    if (!target.includes(value)) target.push(value);
  }
}

function stringList(...values: unknown[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    if (typeof value === "string") {
      const normalized = safeString(value);
      if (normalized !== undefined && !result.includes(normalized))
        result.push(normalized);
      continue;
    }
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      const normalized = safeString(entry);
      if (normalized !== undefined && !result.includes(normalized))
        result.push(normalized);
    }
  }
  return result;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const normalized = safeString(value);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

function agentTextValue(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value.slice(0, MAX_AGENT_TEXT_LENGTH);
}

function safeString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, MAX_FIELD_LENGTH);
}

function normalizeName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim().toLowerCase().replaceAll("-", "_");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
