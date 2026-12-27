import { randomUUID } from "node:crypto";

import type { ResumeHandle, RunStatus } from "../../base-action/src/contracts";
import { redactSecrets, sanitizeContent } from "../github/utils/sanitizer";
import {
  allowTrustedMainResultCaller,
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
  UNTRUSTED_RESULT_CALLER_CONTEXT,
  type JsonRpcRequest,
  type ResultCallerAuthorizationContext,
  type ResultJsonRpcHandlerResult,
  type ResultToolCallAuditEvent,
  type ResultTrustedConnectionLease,
} from "../mcp/result-broker";
import {
  ResultServiceError,
  type AgentResultDescriptor,
  type ResultContract,
  type ResultErrorCode,
} from "../mcp/result-contracts";
import {
  ResultDraft,
  type FinalizedResult,
  type ResultDraftLimits,
} from "../mcp/result-draft";
import {
  NodeResultStoreError,
  type NodeOutputRef,
  NodeResultStore,
} from "./node-result-store";
import {
  outputNameSchema,
  type NodeErrorRecord,
  type NodeMeta,
} from "./node-meta";

export interface NodeResultMcpValidationBinding<TItemContext, TResultContext> {
  readonly itemContractId: string;
  readonly resultContractId: string;
  readonly itemContext: TItemContext;
  readonly resultContext: TResultContext;
}

export interface NodeResultMcpTransport {
  start(): Promise<void>;
  openTrustedConnectionWindow(turnId: string): ResultTrustedConnectionLease;
  waitForIdle(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

export type NodeResultMcpTransportFactory = (
  handler: ResultJsonRpcHandler,
) => NodeResultMcpTransport;

export interface NodeResultMcpOptions<
  TItem,
  TResult,
  TItemContext,
  TResultContext,
> {
  readonly observe?: (source: string, data: unknown) => void;
  readonly store: NodeResultStore;
  readonly nodeId: string;
  readonly attemptIndex: number;
  readonly socketPath: string;
  readonly outputName: string;
  readonly contract: ResultContract<
    TItem,
    TResult,
    TItemContext,
    TResultContext
  >;
  readonly binding: NodeResultMcpValidationBinding<
    TItemContext,
    TResultContext
  >;
  readonly limits?: Partial<ResultDraftLimits>;
  readonly maxFrameBytes?: number;
  readonly resultIdFactory?: (sequence: number) => string;
  /** Host-only deterministic test seam. Production uses the Unix broker. */
  readonly transportFactory?: NodeResultMcpTransportFactory;
  readonly now?: () => string;
  readonly idleTimeoutMs?: number;
}

export interface NodeResultMcpConnectionLease
  extends ResultTrustedConnectionLease {
  readonly lifecycleId: string;
  readonly nodeId: string;
  readonly attemptIndex: number;
  readonly purpose: "initial" | "resume";
}

export function resultResumeCode(error: unknown) {
  if (!(error instanceof ResultServiceError)) return undefined;
  if (error.code === "missing-result") return "RESULT_MISSING" as const;
  if (error.code === "invalid-item") return "RESULT_INVALID" as const;
  return undefined;
}

export function resumeEligibility(input: {
  readonly remaining: number;
  readonly configured: boolean;
  readonly session?: ResumeHandle | undefined;
  readonly backend: ResumeHandle["backend"];
  readonly expired: boolean;
  readonly signal: AbortSignal;
}) {
  if (input.signal.aborted || input.expired) return "deadline-or-cancelled";
  if (!input.configured) return "not-configured";
  if (input.remaining <= 0) return "budget-exhausted";
  if (!input.session?.id.trim() || input.session.backend !== input.backend)
    return "session-unavailable";
  return "eligible";
}

export interface AgentPromptState {
  readonly descriptor: AgentResultDescriptor;
  readonly limits: ResultDraftLimits;
  readonly revision: number;
  readonly remainingRequests: number;
  readonly remainingBytes: number;
  readonly active: readonly {
    readonly kind: string;
    readonly resultId: string;
    readonly revision: number;
  }[];
}

export interface NodeResultMcpDiagnosticEvent {
  readonly contractId?: string;
  readonly promptVersion?: number;
  readonly activeCounts?: Readonly<Record<string, number>>;
  readonly type: "connection" | "tool" | "finalize" | "resume" | "prompt";
  readonly at: string;
  readonly phase?: "opened" | "started" | "succeeded" | "failed" | "skipped";
  readonly turnId?: string;
  readonly epoch?: number;
  readonly toolName?: string;
  readonly requestId?: string;
  readonly resultId?: string;
  readonly operation?: string;
  readonly receiptState?: "accepted" | "replaced" | "withdrawn";
  readonly revision?: number;
  readonly errorCode?: string;
  readonly issueCount?: number;
  readonly resumeCount?: number;
  readonly originalErrorCode?: string;
  readonly promptId?: string;
  readonly decision?: string;
  readonly dirtyPaths?: readonly string[];
}

export interface NodeResultMcpDiagnosticsSnapshot {
  readonly events: readonly NodeResultMcpDiagnosticEvent[];
  readonly droppedEvents: number;
  readonly serializedBytes: number;
}

export interface NodeResultMcpFinalized<TItem, TResult> {
  readonly finalized: FinalizedResult<TItem, TResult>;
  readonly meta: NodeMeta;
  readonly canonical: NodeOutputRef<TResult>;
}

export type NodeResultMcpExecutionResult<TItem, TResult, TOutcome> =
  | {
      readonly status: "succeeded";
      readonly finalized: FinalizedResult<TItem, TResult>;
      readonly meta: NodeMeta;
      readonly canonical: NodeOutputRef<TResult>;
      readonly outcome: TOutcome;
      readonly resumeCount: 0 | 1;
    }
  | {
      readonly status: "failed";
      readonly meta: NodeMeta;
      readonly outcome?: TOutcome;
      readonly error: NodeErrorRecord;
      readonly resumeCount: 0 | 1;
    };

export interface NodeResultMcpTurnOutcome {
  readonly status: RunStatus;
  readonly session?: ResumeHandle;
}

const RESULT_ERROR_TO_META_ERROR: Readonly<Record<ResultErrorCode, string>> = {
  "invalid-request": "RESULT_FINALIZE_FAILED",
  "invalid-item": "RESULT_INVALID",
  "unknown-result": "RESULT_FINALIZE_FAILED",
  "request-conflict": "RESULT_FINALIZE_FAILED",
  forbidden: "RESULT_FINALIZE_FAILED",
  "missing-result": "RESULT_MISSING",
  "locked-result": "RESULT_FINALIZE_FAILED",
  "limit-exceeded": "RESULT_LIMIT_EXCEEDED",
  "internal-error": "RESULT_INTERNAL",
};

const DEFAULT_IDLE_TIMEOUT_MS = 2_000;
/** Retain at most 1,000 control-plane events or 256 KiB of event JSON. */
export const MAX_NODE_RESULT_MCP_DIAGNOSTIC_EVENTS = 1_000;
export const MAX_NODE_RESULT_MCP_DIAGNOSTIC_BYTES = 256 * 1024;
const CONTROL_PLANE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;
const INVALID_CONTROL_PLANE_ID = "[invalid-control-plane-id]";

/**
 * Host-owned Result MCP lifecycle for exactly one logical node attempt.
 *
 * The class composes ResultDraft, JSON-RPC routing, the Unix broker, and
 * NodeResultStore. It deliberately has no production entrypoint wiring.
 */
export class NodeResultMcpLifecycle<
  TItem,
  TResult,
  TItemContext,
  TResultContext,
> {
  readonly nodeId: string;
  readonly attemptIndex: number;
  readonly socketPath: string;
  readonly outputName: string;
  readonly contractId: string;
  readonly binding: NodeResultMcpValidationBinding<
    TItemContext,
    TResultContext
  >;
  readonly limits: Partial<ResultDraftLimits> | undefined;
  readonly lifecycleId = randomUUID();

  readonly #descriptor: ResultContract<
    TItem,
    TResult,
    TItemContext,
    TResultContext
  >["descriptor"];
  readonly #store: NodeResultStore;
  readonly #draft: ResultDraft<TItem, TResult, TItemContext, TResultContext>;
  readonly #handler: ResultJsonRpcHandler;
  readonly #transportFactory: NodeResultMcpTransportFactory;
  readonly #now: () => string;
  readonly #idleTimeoutMs: number;
  readonly #observe?: (source: string, data: unknown) => void;
  readonly #diagnostics: NodeResultMcpDiagnosticEvent[] = [];
  #diagnosticBytes = 2;
  #droppedDiagnosticEvents = 0;
  #transport: NodeResultMcpTransport | undefined;
  #started = false;
  #closed = false;
  #currentLease: NodeResultMcpConnectionLease | undefined;
  #finalized: NodeResultMcpFinalized<TItem, TResult> | undefined;
  #finalizing = false;

  constructor(
    options: NodeResultMcpOptions<TItem, TResult, TItemContext, TResultContext>,
  ) {
    if (
      !Number.isSafeInteger(options.attemptIndex) ||
      options.attemptIndex <= 0
    ) {
      throw new ResultServiceError(
        "invalid-request",
        "attemptIndex must be a positive safe integer.",
      );
    }
    const outputName = outputNameSchema.safeParse(options.outputName);
    if (!outputName.success) {
      throw new ResultServiceError(
        "invalid-request",
        "outputName must be a safe canonical output name.",
      );
    }
    if (
      options.binding.resultContractId !== options.contract.id ||
      options.binding.itemContractId.length === 0
    ) {
      throw new ResultServiceError(
        "invalid-request",
        "The Host validation binding does not match the result contract.",
      );
    }

    this.#observe = (source, data) => {
      try {
        options.observe?.(source, data);
      } catch {
        /* Diagnostics are optional. */
      }
    };
    this.#store = options.store;
    this.nodeId = options.nodeId;
    this.attemptIndex = options.attemptIndex;
    this.socketPath = options.socketPath;
    this.outputName = outputName.data;
    this.contractId = options.contract.id;
    this.#descriptor = options.contract.descriptor;
    this.binding = Object.freeze({ ...options.binding });
    this.limits = options.limits;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.#draft = new ResultDraft({
      contract: options.contract,
      itemContext: options.binding.itemContext,
      resultContext: options.binding.resultContext,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      ...(options.resultIdFactory === undefined
        ? {}
        : { resultIdFactory: options.resultIdFactory }),
    });
    this.#handler = new ResultJsonRpcHandler(this.#draft, {
      authorize: (request, context) =>
        allowTrustedMainResultCaller(request, context) &&
        this.#authorizesContext(context),
      observe: this.#observe,
      onToolCall: (event) => this.#recordToolEvent(event),
    });
    this.#transportFactory =
      options.transportFactory ??
      ((handler) =>
        new ResultUnixSocketBroker({
          socketPath: this.socketPath,
          handler,
          ...(options.maxFrameBytes === undefined
            ? {}
            : { maxFrameBytes: options.maxFrameBytes }),
        }));
  }

  /** Host-only projection from live entries. Never expose draft contents or validation contexts. */
  promptState(): AgentPromptState {
    const descriptor = this.#descriptor;
    if (
      !("rules" in descriptor) ||
      descriptor.id !== this.contractId ||
      this.binding.itemContractId !== descriptor.id
    ) {
      throw new ResultServiceError(
        "internal-error",
        "Missing or mismatched Agent submission metadata.",
      );
    }
    const draft = this.#draft;
    const active = draft.getEntries().map(({ item, resultId, revision }) => {
      const tag =
        item && typeof item === "object" && "kind" in item ? item.kind : null;
      const variant = descriptor.itemKinds.find((v) => v.discriminator === tag);
      if (
        !variant ||
        !CONTROL_PLANE_TOKEN_PATTERN.test(resultId) ||
        controlPlaneToken(resultId, draft.limits.maxResultIdChars) !== resultId
      ) {
        throw new ResultServiceError(
          "internal-error",
          "Unsafe draft reference.",
        );
      }
      return { kind: variant.kind, resultId, revision };
    });
    return {
      descriptor,
      active,
      revision: draft.revision,
      limits: draft.limits,
      remainingRequests: draft.limits.maxRequests - draft.requestCount,
      remainingBytes: draft.limits.maxTotalBytes - draft.totalBytes,
    };
  }

  recordPrompt(promptVersion: number, state: AgentPromptState): void {
    this.#record({
      type: "prompt",
      at: this.#now(),
      contractId: this.contractId,
      promptVersion,
      epoch: this.#currentLease?.epoch,
      revision: state.revision,
      activeCounts: Object.fromEntries(
        state.descriptor.itemKinds.map((v) => [
          v.kind,
          state.active.filter((e) => e.kind === v.kind).length,
        ]),
      ),
    });
  }

  get draftEntryCount(): number {
    return this.#draft.entryCount;
  }

  get draftRequestCount(): number {
    return this.#draft.requestCount;
  }

  get isFinalized(): boolean {
    return this.#finalized !== undefined;
  }

  get currentConnectionLease(): NodeResultMcpConnectionLease | undefined {
    return this.#currentLease;
  }

  getDiagnostics(): NodeResultMcpDiagnosticsSnapshot {
    return Object.freeze({
      events: Object.freeze(
        this.#diagnostics.map((event) => Object.freeze({ ...event })),
      ),
      droppedEvents: this.#droppedDiagnosticEvents,
      serializedBytes: this.#diagnosticBytes,
    });
  }

  async start(): Promise<void> {
    if (this.#started) return;
    if (this.#closed) {
      throw new ResultServiceError(
        "request-conflict",
        "The result lifecycle is closed.",
      );
    }
    await this.#assertRunningAttempt();
    const transport = this.#transportFactory(this.#handler);
    await transport.start();
    this.#transport = transport;
    this.#started = true;
  }

  async openTrustedTurn(
    purpose: "initial" | "resume",
  ): Promise<NodeResultMcpConnectionLease> {
    await this.start();
    const transport = this.#transport;
    if (transport === undefined) {
      throw new ResultServiceError(
        "internal-error",
        "The result transport is unavailable.",
      );
    }
    if (purpose === "resume") await this.#waitUntilIdle();
    const lease = transport.openTrustedConnectionWindow(
      `${this.nodeId}-attempt-${this.attemptIndex}-${purpose}`,
    );
    const wrapped = Object.freeze({
      ...lease,
      lifecycleId: this.lifecycleId,
      nodeId: this.nodeId,
      attemptIndex: this.attemptIndex,
      purpose,
    });
    this.#currentLease = wrapped;
    this.#record({
      type: "connection",
      phase: "opened",
      at: this.#now(),
      turnId: wrapped.turnId,
      epoch: wrapped.epoch,
    });
    return wrapped;
  }

  async handleRequest(
    request: JsonRpcRequest,
    lease?: NodeResultMcpConnectionLease,
  ): Promise<ResultJsonRpcHandlerResult> {
    const trusted = lease !== undefined && this.#isCurrentLease(lease);
    if (lease === undefined) {
      return await this.#handler.handle(
        request,
        UNTRUSTED_RESULT_CALLER_CONTEXT,
      );
    }
    return await this.#handler.handle(request, {
      trustedMainConnection: trusted,
      turnId: lease.turnId,
      epoch: lease.epoch,
    });
  }

  async finalize(
    signal?: AbortSignal,
  ): Promise<NodeResultMcpFinalized<TItem, TResult>> {
    if (this.#finalized !== undefined) return this.#finalized;
    if (this.#started) await this.#waitUntilIdle();
    signal?.throwIfAborted();
    if (this.#finalizing) {
      throw new ResultServiceError(
        "request-conflict",
        "A result finalization is already in progress.",
      );
    }
    this.#finalizing = true;
    this.#record({
      type: "finalize",
      phase: "started",
      at: this.#now(),
    });
    try {
      const finalized = await this.#draft.finalize();
      const meta = await this.#store.finalizeSucceeded(this.nodeId, {
        attemptIndex: this.attemptIndex,
        ...(signal === undefined ? {} : { signal }),
        outputs: [
          {
            name: this.outputName,
            contract: finalized.contractId,
            canonical: true,
            value: finalized.value,
          },
        ],
      });
      const verified = await this.#store.verifyNodeOutputs(this.nodeId);
      if (!Object.hasOwn(verified, this.outputName)) {
        throw new ResultServiceError(
          "internal-error",
          "The finalized result output is not registered.",
        );
      }
      const canonical = verified[this.outputName]! as NodeOutputRef<TResult>;
      if (
        !canonical.canonical ||
        canonical.producedByAttempt !== this.attemptIndex
      ) {
        throw new ResultServiceError(
          "internal-error",
          "The finalized result output has invalid provenance.",
        );
      }
      this.#finalized = Object.freeze({
        finalized,
        meta,
        canonical,
      });
      this.#record({
        type: "finalize",
        phase: "succeeded",
        at: this.#now(),
      });
      this.#observe?.("mcp.finalized", finalized.value);
      return this.#finalized;
    } catch (error) {
      this.#observe?.("mcp.validation", {
        error,
        message: error instanceof Error ? error.message : String(error),
      });
      this.#record({
        type: "finalize",
        phase: "failed",
        at: this.#now(),
        errorCode: diagnosticErrorCode(error),
      });
      throw error;
    } finally {
      this.#finalizing = false;
    }
  }

  recordResumeEvent(
    event: Omit<NodeResultMcpDiagnosticEvent, "type" | "at">,
  ): void {
    this.#record({ ...event, type: "resume", at: this.#now() });
  }

  async execute<TOutcome extends NodeResultMcpTurnOutcome>(
    runTurn: (resume: ResumeHandle | undefined) => Promise<TOutcome>,
    signal: AbortSignal,
    resumePolicy?: {
      readonly backend: ResumeHandle["backend"];
      readonly maxResumes: 0 | 1;
      readonly errors: ReadonlySet<
        NonNullable<ReturnType<typeof resultResumeCode>>
      >;
    },
  ): Promise<NodeResultMcpExecutionResult<TItem, TResult, TOutcome>> {
    await this.start();
    let resumeCount: 0 | 1 = 0;
    let outcome: TOutcome | undefined;
    try {
      if (signal.aborted)
        return await this.#cancel(signal, resumeCount, outcome);
      await this.openTrustedTurn("initial");
      outcome = await runTurn(undefined);
      signal.throwIfAborted();
      await this.#waitUntilIdle();
      signal.throwIfAborted();
      if (outcome.status !== "success") {
        return await this.#failOutcome(outcome, resumeCount);
      }

      try {
        const finalized = await this.finalize(signal);
        return Object.freeze({
          status: "succeeded" as const,
          ...finalized,
          outcome,
          resumeCount,
        });
      } catch (error) {
        if (signal.aborted)
          return await this.#cancel(signal, resumeCount, outcome);
        const code = resultResumeCode(error);
        const decision =
          resumePolicy === undefined
            ? "not-configured"
            : resumeEligibility({
                remaining: resumePolicy.maxResumes - resumeCount,
                configured: code !== undefined && resumePolicy.errors.has(code),
                session: outcome.session,
                backend: resumePolicy.backend,
                expired: false,
                signal,
              });
        if (decision !== "eligible") {
          if (code !== undefined && error instanceof ResultServiceError) {
            this.recordResumeEvent({
              phase: "skipped",
              resumeCount,
              decision,
              errorCode: code,
              originalErrorCode: error.code,
            });
          }
          return await this.#failFinalize(error, outcome, resumeCount);
        }
      }

      await this.#store.recordResume(this.nodeId);
      resumeCount = 1;
      this.#record({
        type: "resume",
        phase: "started",
        at: this.#now(),
        resumeCount,
      });
      await this.openTrustedTurn("resume");
      signal.throwIfAborted();
      try {
        outcome = await runTurn(outcome.session);
        signal.throwIfAborted();
        await this.#waitUntilIdle();
        signal.throwIfAborted();
      } catch (error) {
        this.#record({
          type: "resume",
          phase: "failed",
          at: this.#now(),
          resumeCount,
          errorCode: diagnosticErrorCode(error),
        });
        if (signal.aborted)
          return await this.#cancel(signal, resumeCount, outcome);
        return await this.#failInternal("execution", resumeCount, outcome);
      }
      if (outcome.status !== "success") {
        this.#record({
          type: "resume",
          phase: "failed",
          at: this.#now(),
          resumeCount,
        });
        return await this.#failOutcome(outcome, resumeCount);
      }

      try {
        const finalized = await this.finalize(signal);
        this.#record({
          type: "resume",
          phase: "succeeded",
          at: this.#now(),
          resumeCount,
        });
        return Object.freeze({
          status: "succeeded" as const,
          ...finalized,
          outcome,
          resumeCount,
        });
      } catch (error) {
        this.#record({
          type: "resume",
          phase: "failed",
          at: this.#now(),
          resumeCount,
          errorCode: diagnosticErrorCode(error),
        });
        if (signal.aborted)
          return await this.#cancel(signal, resumeCount, outcome);
        return await this.#failFinalize(error, outcome, resumeCount);
      }
    } catch (error) {
      if (signal.aborted)
        return await this.#cancel(signal, resumeCount, outcome);
      return await this.#failInternal("execution", resumeCount, outcome);
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#currentLease = undefined;
    const transport = this.#transport;
    this.#transport = undefined;
    if (transport !== undefined) {
      try {
        await transport.close();
      } catch {
        // Transport cleanup must not alter the node business result.
      }
    }
  }

  async #waitUntilIdle(): Promise<void> {
    const transport = this.#transport;
    if (transport === undefined) {
      throw new ResultServiceError(
        "internal-error",
        "The result transport is unavailable.",
      );
    }
    if (!(await transport.waitForIdle(this.#idleTimeoutMs))) {
      throw new ResultServiceError(
        "request-conflict",
        "The trusted result connection is still active.",
      );
    }
  }

  async #failOutcome<TOutcome extends NodeResultMcpTurnOutcome>(
    outcome: TOutcome,
    resumeCount: 0 | 1,
  ): Promise<NodeResultMcpExecutionResult<TItem, TResult, TOutcome>> {
    if (outcome.status === "cancelled") {
      return await this.#cancel(
        new AbortController().signal,
        resumeCount,
        outcome,
      );
    }
    const error: NodeErrorRecord = {
      code: "RESULT_EXECUTION_FAILED",
      phase: "execution",
      message: "The managed result turn did not complete successfully.",
      retryable: true,
      issues: [],
    };
    const meta = await this.#store.fail(this.nodeId, { error });
    return Object.freeze({
      status: "failed" as const,
      meta,
      outcome,
      error,
      resumeCount,
    });
  }

  async #failFinalize<TOutcome extends NodeResultMcpTurnOutcome>(
    cause: unknown,
    outcome: TOutcome,
    resumeCount: 0 | 1,
  ): Promise<NodeResultMcpExecutionResult<TItem, TResult, TOutcome>> {
    const error = resultErrorToNodeError(cause);
    const meta = await this.#store.fail(this.nodeId, { error });
    return Object.freeze({
      status: "failed" as const,
      meta,
      outcome,
      error,
      resumeCount,
    });
  }

  async #failInternal<TOutcome extends NodeResultMcpTurnOutcome>(
    phase: "execution" | "finalize" | "host",
    resumeCount: 0 | 1,
    outcome?: TOutcome,
  ): Promise<NodeResultMcpExecutionResult<TItem, TResult, TOutcome>> {
    const error: NodeErrorRecord = {
      code: "RESULT_INTERNAL",
      phase,
      message: "The managed result lifecycle failed.",
      retryable: true,
      issues: [],
    };
    const meta = await this.#store.fail(this.nodeId, { error });
    return Object.freeze({
      status: "failed" as const,
      meta,
      ...(outcome === undefined ? {} : { outcome }),
      error,
      resumeCount,
    });
  }

  async #cancel<TOutcome extends NodeResultMcpTurnOutcome>(
    _signal: AbortSignal,
    resumeCount: 0 | 1,
    outcome?: TOutcome,
  ): Promise<NodeResultMcpExecutionResult<TItem, TResult, TOutcome>> {
    const error: NodeErrorRecord = {
      code: "NODE_CANCELLED",
      phase: "execution",
      message: "The result MCP lifecycle was cancelled.",
      retryable: false,
      issues: [],
    };
    const meta = await this.#store.cancel(this.nodeId, { error });
    return Object.freeze({
      status: "failed" as const,
      meta,
      ...(outcome === undefined ? {} : { outcome }),
      error,
      resumeCount,
    });
  }

  async #assertRunningAttempt(): Promise<void> {
    const meta = await this.#store.readMeta(this.nodeId);
    const attempt = meta.attempts.find(
      ({ index }) => index === this.attemptIndex,
    );
    if (
      meta.status !== "running" ||
      meta.currentAttempt !== this.attemptIndex ||
      attempt?.status !== "running"
    ) {
      throw new ResultServiceError(
        "request-conflict",
        "The result lifecycle must bind to the current running attempt.",
      );
    }
  }

  #authorizesContext(context: ResultCallerAuthorizationContext): boolean {
    const lease = this.#currentLease;
    return (
      context.trustedMainConnection &&
      lease !== undefined &&
      context.turnId === lease.turnId &&
      context.epoch === lease.epoch
    );
  }

  #isCurrentLease(lease: NodeResultMcpConnectionLease): boolean {
    const current = this.#currentLease;
    return (
      current !== undefined &&
      lease.lifecycleId === current.lifecycleId &&
      lease.nodeId === current.nodeId &&
      lease.attemptIndex === current.attemptIndex &&
      lease.turnId === current.turnId &&
      lease.epoch === current.epoch
    );
  }

  #recordToolEvent(event: ResultToolCallAuditEvent): void {
    this.#record({
      type: "tool",
      at: this.#now(),
      toolName: controlPlaneToken(event.toolName, 64),
      ...(event.requestId === undefined
        ? {}
        : { requestId: controlPlaneToken(event.requestId, 128) }),
      ...(event.resultId === undefined
        ? {}
        : { resultId: controlPlaneToken(event.resultId, 64) }),
      ...(event.operation === undefined
        ? {}
        : { operation: controlPlaneToken(event.operation, 32) }),
      ...(event.state === undefined ? {} : { receiptState: event.state }),
      ...(event.revision === undefined ? {} : { revision: event.revision }),
      ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
      issueCount: event.issueCount,
      ...(this.#currentLease === undefined
        ? {}
        : { epoch: this.#currentLease.epoch }),
    });
  }

  #record(event: NodeResultMcpDiagnosticEvent): void {
    try {
      this.#observe?.("mcp.lifecycle", event);
      if (this.#diagnostics.length >= MAX_NODE_RESULT_MCP_DIAGNOSTIC_EVENTS) {
        this.#droppedDiagnosticEvents += 1;
        return;
      }
      const frozen = Object.freeze({ ...event });
      const eventBytes = Buffer.byteLength(JSON.stringify(frozen), "utf8");
      const addedBytes = eventBytes + (this.#diagnostics.length === 0 ? 0 : 1);
      if (
        this.#diagnosticBytes + addedBytes >
        MAX_NODE_RESULT_MCP_DIAGNOSTIC_BYTES
      ) {
        this.#droppedDiagnosticEvents += 1;
        return;
      }
      this.#diagnostics.push(frozen);
      this.#diagnosticBytes += addedBytes;
    } catch {
      this.#droppedDiagnosticEvents += 1;
    }
  }
}

function resultErrorToNodeError(error: unknown): NodeErrorRecord {
  const resultError =
    error instanceof ResultServiceError
      ? error
      : new ResultServiceError(
          "internal-error",
          "The result finalization failed.",
          [],
          { cause: error },
        );
  const code = RESULT_ERROR_TO_META_ERROR[resultError.code];
  const message =
    resultError.code === "missing-result"
      ? "A required result was not submitted before finalization."
      : resultError.code === "invalid-item"
        ? "The submitted result is incomplete or invalid."
        : resultError.code === "limit-exceeded"
          ? "The result exceeds a Host limit."
          : resultError.code === "internal-error"
            ? "The result service failed internally."
            : "The result could not be finalized.";
  return {
    code,
    phase: "finalize",
    message,
    retryable:
      resultError.code === "missing-result" ||
      resultError.code === "invalid-item",
    issues: resultError.issues.slice(0, 20).map((issue) => ({
      code,
      path: controlPlaneText(issue.path, 320) || "result",
      message: controlPlaneText(issue.message, 1_024) || "Invalid result item.",
    })),
  };
}

function diagnosticErrorCode(error: unknown): string {
  if (error instanceof ResultServiceError) return error.code;
  if (error instanceof NodeResultStoreError) return error.code;
  return "internal-error";
}

function controlPlaneText(value: string, maximum: number): string {
  return redactSecrets(sanitizeContent(value)).trim().slice(0, maximum);
}

function controlPlaneToken(value: string, maximum: number): string {
  const sanitized = redactSecrets(sanitizeContent(value)).trim();
  if (
    sanitized.length === 0 ||
    sanitized.length > maximum ||
    !CONTROL_PLANE_TOKEN_PATTERN.test(sanitized)
  ) {
    return INVALID_CONTROL_PLANE_ID;
  }
  return sanitized;
}
