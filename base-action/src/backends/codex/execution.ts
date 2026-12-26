/**
 * Codex executor and pure event reduction.
 *
 * The pinned `@openai/codex-sdk` is an optional, separately installed runtime.
 * This module never imports it statically: the adapter loads it by the fixed
 * `resolveSdkModule("codex")` path and passes the module in, and offline tests
 * pass a structurally typed fake. The public SDK has no spawn hook, PID,
 * readiness probe or close method, so this executor deliberately does not
 * claim direct-child or process-tree supervision; `createCodexBackend()` keeps
 * every candidate profile rejected.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  ContractValidationError,
  validateRunRequest,
  type AgentRunRequest,
  type BackendContext,
  type BackendEvent,
  type BackendExecutionResult,
  type InstallationSpec,
  type RunErrorCode,
  type TrustedHostContext,
} from "../../contracts";
import {
  JsonSchemaError,
  loadJsonSchemaFile,
} from "../../artifacts/schema-validation";
import {
  buildRuntimeEnvironment,
  type RuntimeEnvironment,
} from "../../runtime/environment";
import {
  ExecutableResolutionError,
  resolveExecutable,
  type ResolvedExecutable,
} from "../../runtime/resolve-executable";
import { settleWithin } from "../../runtime/cleanup";

export type CodexSandboxMode =
  | "read-only"
  | "workspace-write"
  | "danger-full-access";

export type CodexApprovalMode =
  | "never"
  | "on-request"
  | "on-failure"
  | "untrusted";

/**
 * Structural subset of `ThreadOptions` (codex-sdk 0.172.0 `dist/index.d.ts`).
 * Only keys this adapter sets are declared; adding a key here is an
 * intentional capability change, not a passthrough.
 */
export interface CodexThreadOptionsLike {
  readonly model?: string;
  readonly sandboxMode?: CodexSandboxMode;
  readonly workingDirectory?: string;
  readonly approvalPolicy?: CodexApprovalMode;
}

/** Structural subset of `TurnOptions`. */
export interface CodexTurnOptionsLike {
  readonly outputSchema?: unknown;
  readonly signal?: AbortSignal;
}

/** Structural subset of `StreamedTurn`. */
export interface CodexStreamedTurnLike {
  readonly events: AsyncIterable<unknown>;
}

/** Structural subset of `Thread`. */
export interface CodexThreadLike {
  readonly id?: string | null;
  runStreamed(
    input: CodexInput,
    turnOptions?: CodexTurnOptionsLike,
  ): Promise<CodexStreamedTurnLike>;
}

/** Structural subset of `Codex`. */
export interface CodexAgentLike {
  startThread(options?: CodexThreadOptionsLike): CodexThreadLike;
  resumeThread?(id: string, options?: CodexThreadOptionsLike): CodexThreadLike;
}

/**
 * Structural subset of `CodexOptions`. `apiKey`, `baseUrl` and
 * `configOverrides` are declared only as fields the adapter must leave
 * unset; the tests assert their absence.
 */
export interface CodexSdkOptionsLike {
  readonly codexPathOverride?: string;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly configOverrides?: readonly string[];
  readonly env?: Record<string, string>;
}

/** Structural module shape; `@openai/codex-sdk` exports `Codex`. */
export interface CodexSdkModule {
  readonly Codex: new (options?: CodexSdkOptionsLike) => CodexAgentLike;
}

/**
 * `runStreamed` accepts a string or an array of text inputs. The adapter uses
 * an array only when a context file precedes the request file, exactly like
 * the SDK's own multi-text join.
 */
export type CodexInput =
  | string
  | readonly { readonly type: "text"; readonly text: string }[];

export type CodexUsageSnapshot = Readonly<{
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}>;

/**
 * A top-level error can precede more items and a successful turn. Only
 * turn.failed or turn.completed ends the turn. An unresolved stream error
 * at EOF still counts as a backend failure.
 */
export interface CodexReduction {
  sessionId?: string;
  terminalUsage?: CodexUsageSnapshot;
  sawStreamError: boolean;
  failure: boolean;
  protocolError: boolean;
  finalText?: string;
}

export function createCodexReduction(): CodexReduction {
  return { sawStreamError: false, failure: false, protocolError: false };
}

const SANDBOX_MODES: readonly CodexSandboxMode[] = [
  "read-only",
  "workspace-write",
  "danger-full-access",
];

const APPROVAL_MODES: readonly CodexApprovalMode[] = [
  "never",
  "on-request",
  "on-failure",
  "untrusted",
];

const ITEM_TYPES = new Set([
  "agent_message",
  "reasoning",
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
  "todo_list",
  "error",
]);

const FILE_CHANGE_KINDS: Readonly<
  Record<string, "created" | "modified" | "deleted">
> = {
  add: "created",
  update: "modified",
  delete: "deleted",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !/[\u0000\r\n]/.test(value)
  );
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function diagnostic(
  severity: "info" | "warning" | "error",
  code: string,
  message: string,
): BackendEvent {
  return { kind: "diagnostic", data: { severity, code, message } };
}

function protocolFailure(
  state: CodexReduction,
  message: string,
): { state: CodexReduction; events: BackendEvent[] } {
  state.protocolError = true;
  return {
    state,
    events: [diagnostic("error", "PROTOCOL_ERROR", message)],
  };
}

function usageOf(value: unknown): CodexUsageSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = value.input_tokens;
  const outputTokens = value.output_tokens;
  const cacheReadTokens = value.cached_input_tokens;
  const cacheWriteTokens = value.cache_write_input_tokens;
  if (
    !nonNegativeInteger(inputTokens) ||
    !nonNegativeInteger(outputTokens) ||
    !nonNegativeInteger(cacheReadTokens) ||
    !nonNegativeInteger(cacheWriteTokens)
  )
    return undefined;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

/**
 * Maps one already-parsed Codex event to contract events. Reasoning text and
 * raw native error messages are never emitted: diagnostics use a fixed
 * message and an opaque `unmapped` native kind.
 */
export function reduceCodexEvent(
  previous: CodexReduction,
  event: unknown,
): { state: CodexReduction; events: BackendEvent[] } {
  const state: CodexReduction = { ...previous };
  const events: BackendEvent[] = [];

  if (!isRecord(event)) {
    return protocolFailure(state, "Codex sent a non-object native event");
  }
  const type = event.type;
  if (
    state.failure &&
    !state.protocolError &&
    (type === "error" || type === "turn.failed")
  ) {
    return { state, events };
  }
  if (
    state.terminalUsage !== undefined ||
    state.failure ||
    state.protocolError
  ) {
    return protocolFailure(
      state,
      "Codex sent data after a terminal event or protocol error",
    );
  }
  if (typeof type !== "string" || type.length === 0) {
    return protocolFailure(state, "Codex sent an event without a type");
  }
  if (
    state.sawStreamError &&
    (type === "thread.started" || type === "turn.started")
  ) {
    return protocolFailure(state, "Codex restarted after a stream error");
  }

  switch (type) {
    case "thread.started": {
      if (!validToken(event.thread_id)) {
        return protocolFailure(
          state,
          "Codex started a thread without a usable session id",
        );
      }
      if (
        state.sessionId !== undefined &&
        state.sessionId !== event.thread_id
      ) {
        return protocolFailure(
          state,
          "Codex reported conflicting session identifiers",
        );
      }
      if (state.sessionId === undefined) {
        state.sessionId = event.thread_id;
        events.push({
          kind: "session.started",
          data: { session: { backend: "codex", id: event.thread_id } },
        });
      }
      break;
    }
    case "turn.started":
      break;
    case "turn.completed": {
      const usage = usageOf(event.usage);
      if (usage === undefined) {
        return protocolFailure(
          state,
          "Codex completed a turn without valid usage",
        );
      }
      state.terminalUsage = usage;
      if (state.sawStreamError) {
        events.push(
          diagnostic(
            "warning",
            "CODEX_STREAM_ERROR_RECOVERED",
            "Codex completed the turn after a stream error",
          ),
        );
      }
      events.push({
        kind: "usage.updated",
        data: {
          scope: "turn",
          mode: "snapshot",
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
        },
      });
      break;
    }
    case "turn.failed":
      state.failure = true;
      events.push(
        diagnostic("error", "BACKEND_ERROR", "Codex reported a failed turn"),
      );
      break;
    case "error":
      state.sawStreamError = true;
      break;
    case "item.started":
    case "item.updated":
    case "item.completed": {
      const reduced = reduceCodexItem(state, type, event.item);
      state.protocolError = reduced.state.protocolError;
      events.push(...reduced.events);
      break;
    }
    default:
      events.push(
        diagnostic(
          "info",
          "CODEX_NATIVE_UNMAPPED",
          "Unmapped Codex native event",
        ),
      );
  }

  return { state, events };
}

function reduceCodexItem(
  state: CodexReduction,
  eventType: "item.started" | "item.updated" | "item.completed",
  value: unknown,
): { state: CodexReduction; events: BackendEvent[] } {
  const events: BackendEvent[] = [];
  if (!isRecord(value)) {
    return protocolFailure(state, "Codex sent a malformed thread item");
  }
  const itemType = value.type;
  if (typeof itemType !== "string" || itemType.length === 0) {
    return protocolFailure(state, "Codex sent a thread item without a type");
  }
  if (!ITEM_TYPES.has(itemType)) {
    if (eventType === "item.completed") {
      events.push(
        diagnostic(
          "info",
          "CODEX_NATIVE_UNMAPPED",
          "Unmapped Codex native event",
        ),
      );
    }
    return { state, events };
  }

  const nativeId = validToken(value.id) ? value.id : undefined;
  const withId = nativeId === undefined ? {} : { nativeId };

  if (itemType === "command_execution") {
    if (!isCommandStatus(value.status)) {
      return protocolFailure(
        state,
        "Codex sent a command execution with an invalid status",
      );
    }
    if (eventType === "item.started") {
      events.push({
        kind: "tool.started",
        data: { tool: "command_execution", ...withId },
      });
    } else if (eventType === "item.completed") {
      const exitCode = nonNegativeInteger(value.exit_code)
        ? value.exit_code
        : undefined;
      events.push({
        kind: "tool.finished",
        data: {
          tool: "command_execution",
          ...withId,
          status:
            value.status === "completed"
              ? "success"
              : value.status === "failed"
                ? "failure"
                : "unknown",
          ...(exitCode === undefined ? {} : { exitCode }),
        },
      });
    }
    return { state, events };
  }

  if (itemType === "mcp_tool_call") {
    events.push(
      diagnostic(
        "warning",
        "CODEX_MCP_EVENT_UNSUPPORTED",
        "Codex MCP tool events are not mapped",
      ),
    );
    return { state, events };
  }

  if (eventType !== "item.completed") {
    return { state, events };
  }

  switch (itemType) {
    case "agent_message": {
      if (typeof value.text !== "string" || value.text.includes("\u0000")) {
        return protocolFailure(state, "Codex sent a malformed agent message");
      }
      state.finalText = value.text;
      events.push({
        kind: "message",
        data: { role: "assistant", text: value.text },
      });
      break;
    }
    case "reasoning":
      // Deliberately no text: reasoning content is not recorded.
      events.push(
        diagnostic(
          "info",
          "CODEX_REASONING_REDACTED",
          "Codex reasoning content is not recorded",
        ),
      );
      break;
    case "file_change": {
      if (value.status !== "completed" && value.status !== "failed") {
        return protocolFailure(
          state,
          "Codex sent a file change with an invalid status",
        );
      }
      if (!Array.isArray(value.changes)) {
        return protocolFailure(
          state,
          "Codex sent a file change without a change list",
        );
      }
      if (value.status === "failed") {
        events.push(
          diagnostic(
            "warning",
            "CODEX_FILE_CHANGE_FAILED",
            "Codex reported a failed file change",
          ),
        );
        break;
      }
      for (const change of value.changes) {
        const changeKind =
          isRecord(change) && typeof change.kind === "string"
            ? FILE_CHANGE_KINDS[change.kind]
            : undefined;
        if (
          !isRecord(change) ||
          !validToken(change.path) ||
          changeKind === undefined
        ) {
          return protocolFailure(state, "Codex sent a malformed file change");
        }
        events.push({
          kind: "file.changed",
          data: { path: change.path, change: changeKind },
        });
      }
      break;
    }
    case "web_search":
      events.push(
        diagnostic(
          "info",
          "CODEX_WEB_SEARCH",
          "Codex web search activity is not mapped",
        ),
      );
      break;
    case "error":
      // Non-fatal item error: no raw message, no run failure.
      events.push(
        diagnostic(
          "warning",
          "CODEX_ITEM_ERROR",
          "Codex surfaced a non-fatal item error",
        ),
      );
      break;
    default:
      // todo_list has no neutral contract event.
      break;
  }

  return { state, events };
}

function isCommandStatus(
  value: unknown,
): value is "in_progress" | "completed" | "failed" {
  return value === "in_progress" || value === "completed" || value === "failed";
}

export interface FinishCodexReductionOptions {
  readonly outputSchemaRequested: boolean;
}

/**
 * Malformed streams take precedence over backend failures. A stream error
 * without a successful completion is a backend failure at EOF.
 * `structuredOutput` keeps `false`, `0` and `null` by property
 * presence; the runner validates it against the schema afterwards.
 */
export function finishCodexReduction(
  state: CodexReduction,
  options: FinishCodexReductionOptions,
): BackendExecutionResult {
  const session =
    state.sessionId === undefined
      ? {}
      : { session: { backend: "codex" as const, id: state.sessionId } };

  if (state.protocolError) {
    return {
      status: "failure",
      ...session,
      error: {
        code: "PROTOCOL_ERROR",
        message: "Codex stream did not contain a valid terminal event",
      },
    };
  }
  if (
    state.failure ||
    (state.sawStreamError && state.terminalUsage === undefined)
  ) {
    return {
      status: "failure",
      ...session,
      error: {
        code: "BACKEND_ERROR",
        message: "Codex reported an execution failure",
      },
    };
  }
  if (state.sessionId === undefined) {
    return {
      status: "failure",
      error: {
        code: "PROTOCOL_ERROR",
        message: "Codex stream did not contain a valid terminal event",
      },
    };
  }
  if (state.terminalUsage === undefined) {
    return {
      status: "failure",
      ...session,
      error: {
        code: "PROTOCOL_ERROR",
        message: "Codex stream did not contain a valid terminal event",
      },
    };
  }

  let structuredOutput: unknown;
  if (options.outputSchemaRequested) {
    if (state.finalText === undefined) {
      return {
        status: "failure",
        ...session,
        error: {
          code: "PROTOCOL_ERROR",
          message: "Codex produced no final text for the requested schema",
        },
      };
    }
    try {
      // Whole-text parse only: no extraction, no truthiness shortcut.
      structuredOutput = JSON.parse(state.finalText);
    } catch {
      return {
        status: "failure",
        ...session,
        error: {
          code: "PROTOCOL_ERROR",
          message: "Codex final text is not a JSON document",
        },
      };
    }
  }

  return {
    status: "success",
    ...session,
    ...(state.finalText === undefined ? {} : { finalText: state.finalText }),
    ...(options.outputSchemaRequested ? { structuredOutput } : {}),
  };
}

function unsupported(message: string): never {
  throw new ContractValidationError("UNSUPPORTED_CAPABILITY", message);
}

/**
 * Shared rejection set: capabilities the public Codex SDK cannot express.
 * Called by both preparation and execution so a host-internal caller cannot
 * skip the checks.
 */
export function assertCodexRequestSupported(
  request: AgentRunRequest,
  context: BackendContext,
): void {
  if (request.captureNativeOutput)
    unsupported("Codex native output capture is not implemented");
  if (request.prompt.appendSystemPromptFile !== undefined)
    unsupported("Codex cannot append to a system prompt");
  if (request.resume !== undefined)
    unsupported(
      "Codex resume cannot be isolated from the run-local session store",
    );
  if (
    (request.mcpServers?.length ?? 0) > 0 ||
    context.host.mcpServers.length > 0
  )
    unsupported("Codex MCP configuration is not verified");
  if (
    context.host.policy.requiredControls.length > 0 ||
    request.policy.requiredControls.length > 0
  )
    unsupported("Codex cannot qualify host or request native controls");
  if ((context.host.policy.enforcedNativeDenyRules.codex?.length ?? 0) > 0)
    unsupported("Codex cannot enforce host native deny rules");
}

export interface CodexControls {
  readonly sandboxMode: CodexSandboxMode;
  readonly approvalPolicy?: CodexApprovalMode;
}

/**
 * Resolves the only two argv options Codex accepts: `sandbox=<mode>` and
 * `approval=<policy>`. Nothing is forwarded as a raw CLI argument. Repeats and
 * argv/`backendOptions` conflicts are rejected, and a sandbox weaker than the
 * requested profile is refused.
 */
export function resolveCodexControls(request: AgentRunRequest): CodexControls {
  const fromArgv = new Map<string, string>();
  for (const token of request.argv) {
    const match = /^(sandbox|approval)=(.+)$/.exec(token);
    if (match === null) {
      unsupported(
        "Codex argv only supports sandbox=<mode> and approval=<policy>",
      );
    }
    const key = match[1]!;
    const value = match[2]!;
    if (fromArgv.has(key)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "Codex argv repeats a sandbox/approval option",
      );
    }
    fromArgv.set(key, value);
  }

  const optionSandbox = request.backendOptions["sandbox"];
  const optionApproval = request.backendOptions["approval"];
  if (
    optionSandbox !== undefined &&
    (typeof optionSandbox !== "string" ||
      !(SANDBOX_MODES as readonly string[]).includes(optionSandbox))
  ) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "Codex backendOptions.sandbox is not an allowed sandbox mode",
    );
  }
  if (
    optionApproval !== undefined &&
    (typeof optionApproval !== "string" ||
      !(APPROVAL_MODES as readonly string[]).includes(optionApproval))
  ) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "Codex backendOptions.approval is not an allowed approval policy",
    );
  }
  if (fromArgv.has("sandbox") && optionSandbox !== undefined) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "Codex sandbox is set in both argv and backendOptions",
    );
  }
  if (fromArgv.has("approval") && optionApproval !== undefined) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "Codex approval is set in both argv and backendOptions",
    );
  }

  const sandboxValue = fromArgv.get("sandbox") ?? optionSandbox;
  const approvalValue = fromArgv.get("approval") ?? optionApproval;

  if (
    sandboxValue !== undefined &&
    !(SANDBOX_MODES as readonly string[]).includes(sandboxValue)
  ) {
    unsupported("Codex argv sandbox value is not an allowed sandbox mode");
  }
  if (
    approvalValue !== undefined &&
    !(APPROVAL_MODES as readonly string[]).includes(approvalValue)
  ) {
    unsupported("Codex argv approval value is not an allowed approval policy");
  }

  if (request.policy.profile === "external-sandbox")
    unsupported("Codex has no external-sandbox mapping");

  const requiredSandbox: CodexSandboxMode =
    request.policy.profile === "read-only" ? "read-only" : "workspace-write";
  const sandboxMode =
    (sandboxValue as CodexSandboxMode | undefined) ?? requiredSandbox;
  if (requiredSandbox === "read-only" && sandboxMode !== "read-only")
    unsupported("Codex sandbox would weaken the requested read-only profile");
  if (
    requiredSandbox === "workspace-write" &&
    sandboxMode === "danger-full-access"
  )
    unsupported(
      "Codex sandbox would weaken the requested workspace-write profile",
    );

  return {
    sandboxMode,
    // With no explicit value the CLI's default applies inside the isolated
    // CODEX_HOME; this adapter does not claim an approval policy it was not
    // given.
    ...(approvalValue === undefined
      ? {}
      : { approvalPolicy: approvalValue as CodexApprovalMode }),
  };
}

const CODEX_CREDENTIAL_NAMES = new Set(["CODEX_API_KEY"]);

/** Host-only credential channel; unrelated GitHub/IDE tokens are refused. */
export function assertCodexCredentialRefs(
  credentialRefs: Readonly<Record<string, string>> | undefined,
  resolveCredential: ((ref: string) => string) | undefined,
): void {
  const entries = Object.entries(credentialRefs ?? {});
  for (const [name] of entries) {
    if (!CODEX_CREDENTIAL_NAMES.has(name)) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "Codex only accepts an explicit CODEX_API_KEY credential reference",
      );
    }
  }
  if (entries.length > 0 && resolveCredential === undefined) {
    throw new ContractValidationError(
      "UNSUPPORTED_POLICY",
      "Codex credential references require a host resolver",
    );
  }
}

export interface CodexEnvironmentOptions {
  readonly host: TrustedHostContext;
  readonly configDir: string;
  readonly credentialRefs?: Readonly<Record<string, string>>;
  readonly resolveCredential?: (ref: string) => string;
  readonly system?: Readonly<Record<string, string | undefined>>;
}

/**
 * Complete replacement environment from the host-authorized builder. It never
 * inherits `process.env`, and the isolated directory supplies HOME/CODEX_HOME
 * and the temp variables.
 */
export function buildCodexEnvironment(
  options: CodexEnvironmentOptions,
): Record<string, string> {
  assertCodexCredentialRefs(options.credentialRefs, options.resolveCredential);
  let env: RuntimeEnvironment;
  try {
    env = buildRuntimeEnvironment({
      host: options.host,
      configDir: options.configDir,
      system: options.system,
      credentialRefs: options.credentialRefs,
      resolveCredential: options.resolveCredential,
    });
  } catch {
    // Host resolver failures may contain credentials; never retain the cause.
    throw new ContractValidationError(
      "UNSUPPORTED_POLICY",
      "Codex runtime environment is not host-authorized",
    );
  }
  return { ...env };
}

/**
 * No native `--config` key is qualified. An empty structured object keeps the
 * SDK's `config` channel exercised without ever using `configOverrides` or
 * accepting request-supplied configuration.
 */
const CONTROLLED_CODEX_CONFIG: Readonly<Record<string, never>> = Object.freeze(
  {},
);

const CLEANUP_TIMEOUT_MS = 2500;

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const remove = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      remove();
      reject(new Error("Codex operation cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    void operation.then(
      (value) => {
        remove();
        resolve(value);
      },
      (error: unknown) => {
        remove();
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === "function"
  );
}

export interface ExecuteCodexOptions {
  readonly request: AgentRunRequest;
  readonly context: BackendContext;
  /** Explicit host transport: fixed loaded module or a structurally typed fake. */
  readonly sdk: CodexSdkModule;
  readonly credentialRefs?: Readonly<Record<string, string>>;
  readonly resolveCredential?: (ref: string) => string;
  readonly system?: Readonly<Record<string, string | undefined>>;
  /**
   * Host-internal test seam (never an Action input): replaces the isolated
   * directory allocation so a test can hold it in flight across cancellation.
   */
  readonly configDirAllocator?: (runDir: string) => Promise<string>;
  readonly emit: (event: BackendEvent) => Promise<void>;
}

/**
 * Host-internal execution composition. This is not a
 * production qualification: the registry gate lives in `createCodexBackend()`.
 * It re-validates the request and every unsupported-control combination, and
 * it never reports an exit code the public SDK does not expose.
 */
export async function executeCodex(
  input: ExecuteCodexOptions,
): Promise<BackendExecutionResult> {
  const { context, emit } = input;
  const signal = context.signal;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  let state = createCodexReduction();
  let configDir: string | undefined;
  let configDirAllocation: Promise<string> | undefined;
  let childStarted = false;
  let lifecycleSettled = false;
  let settleLifecycle!: () => void;
  // Resolves once it is safe to remove the isolated directory: either no child
  // was ever started, or the SDK stream (the only exit observation the public
  // API exposes) has settled.
  const lifecycleStopped = new Promise<void>((resolve) => {
    settleLifecycle = () => {
      if (lifecycleSettled) return;
      lifecycleSettled = true;
      resolve();
    };
  });
  let cleanupPromise: Promise<void> | undefined;

  // Allocation and cleanup converge through this single promise: a cleanup
  // drained while the directory is still in flight joins it instead of
  // resolving early and later leaking what it produced. The allocator seam is
  // host-internal (never an Action input) so tests can hold the allocation open
  // and prove the in-flight convergence deterministically.
  const allocateConfigDir = (): Promise<string> =>
    (configDirAllocation ??= (
      input.configDirAllocator ??
      ((runDir: string) => mkdtemp(join(runDir, "codex-isolated-")))
    )(context.runDir).then((dir) => {
      configDir = dir;
      return dir;
    }));

  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      controller.abort();
      // The public SDK has no close, PID or exit observation. A stream drain
      // that has not settled may still own a live CLI reading CODEX_HOME and
      // credentials, so removing the directory now would both destroy in-use
      // resources and falsely report a verified exit. Wait for the lifecycle to
      // settle first; the critical registration bounds this wait and reports it
      // as an unverified exit.
      await lifecycleStopped;
      if (configDirAllocation !== undefined) {
        try {
          await configDirAllocation;
        } catch {
          // Allocation failed; there is no directory to remove.
        }
      }
      if (configDir !== undefined)
        await rm(configDir, { recursive: true, force: true });
    })());

  try {
    combined.throwIfAborted();
    context.registerCleanup(cleanup, {
      critical: true,
      timeoutMs: CLEANUP_TIMEOUT_MS,
    });
    const { request, paths } = await abortable(
      validateRunRequest(input.request, context.host),
      signal,
    );
    if (request.backend !== "codex") {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "Codex requires a Codex request",
      );
    }
    assertCodexRequestSupported(request, context);
    const controls = resolveCodexControls(request);
    const executable = resolveCodexExecutable(request.installation);

    const blocks: { type: "text"; text: string }[] = [];
    if (paths.contextFile !== undefined) {
      blocks.push({
        type: "text",
        text: await readFile(paths.contextFile, { encoding: "utf8", signal }),
      });
    }
    blocks.push({
      type: "text",
      text: await readFile(paths.requestFile, { encoding: "utf8", signal }),
    });
    const userInput: CodexInput =
      blocks.length === 1 ? blocks[0]!.text : blocks;

    let outputSchema: unknown;
    if (paths.outputSchemaFile !== undefined) {
      const { schema } = await abortable(
        loadJsonSchemaFile(paths.outputSchemaFile),
        signal,
      );
      if (
        schema === null ||
        typeof schema !== "object" ||
        Array.isArray(schema)
      )
        unsupported("Codex output schema must be a JSON object");
      // The pinned SDK serializes this object into its own temp file under the
      // host's os.tmpdir(); the public API has no path override, so that file
      // is not run-isolated. Production stays gated on qualification.
      outputSchema = schema;
    }

    const isolatedConfigDir = await abortable(allocateConfigDir(), signal);
    combined.throwIfAborted();
    const env = buildCodexEnvironment({
      host: context.host,
      configDir: isolatedConfigDir,
      credentialRefs: input.credentialRefs,
      resolveCredential: input.resolveCredential,
      system: input.system,
    });

    let agent: CodexAgentLike;
    try {
      agent = new input.sdk.Codex({
        codexPathOverride: executable.executablePath,
        env,
        config: CONTROLLED_CODEX_CONFIG,
      });
    } catch {
      throw new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "The pinned Codex SDK could not construct an agent",
      );
    }

    const thread = agent.startThread({
      workingDirectory: paths.cwd,
      sandboxMode: controls.sandboxMode,
      ...(controls.approvalPolicy === undefined
        ? {}
        : { approvalPolicy: controls.approvalPolicy }),
      ...(request.model === undefined ? {} : { model: request.model }),
    });

    const streamed = await abortable(
      Promise.resolve().then(() => {
        // Do not start a turn after host/cleanup cancellation.
        combined.throwIfAborted();
        return thread.runStreamed(userInput, {
          ...(outputSchema === undefined ? {} : { outputSchema }),
          signal: combined,
        });
      }),
      signal,
    );
    if (
      !isRecord(streamed) ||
      !isAsyncIterable((streamed as { events?: unknown }).events)
    ) {
      throw new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "The pinned Codex SDK did not return a streamed turn",
      );
    }

    // Drain to EOF: `turn.completed` alone does not let us skip the SDK's
    // post-exit error, and a late throw must still fail the run. The drain is a
    // single shared promise so cleanup can refuse to remove the config
    // directory until the only observable exit signal has fired.
    childStarted = true;
    const drain: Promise<void> = (async () => {
      let terminalSeen = false;
      try {
        for await (const rawEvent of streamed.events) {
          combined.throwIfAborted();
          const reduced = reduceCodexEvent(state, rawEvent);
          state = reduced.state;
          for (const event of reduced.events)
            await abortable(emit(event), signal);
          if (state.terminalUsage !== undefined || state.failure)
            terminalSeen = true;
        }
      } catch (error) {
        if (signal.aborted) throw error;
        if (terminalSeen) {
          // Keep emitted session/text events; the late failure is irreversible.
          state = { ...state, failure: true };
        } else {
          throw error;
        }
      } finally {
        settleLifecycle();
      }
    })();
    await drain;

    combined.throwIfAborted();
    if (
      typeof thread.id === "string" &&
      state.sessionId !== undefined &&
      thread.id !== state.sessionId
    ) {
      state = { ...state, protocolError: true };
    }
    return finishCodexReduction(state, {
      outputSchemaRequested: outputSchema !== undefined,
    });
  } catch (error) {
    const cancelled = signal.aborted;
    const code: RunErrorCode = cancelled
      ? "CANCELLED"
      : error instanceof ContractValidationError ||
          error instanceof JsonSchemaError
        ? error.code
        : "ADAPTER_ERROR";
    return {
      status: cancelled ? "cancelled" : "failure",
      ...(state.sessionId === undefined
        ? {}
        : { session: { backend: "codex" as const, id: state.sessionId } }),
      error: {
        code,
        message: cancelled
          ? "Codex execution was cancelled; descendant exit is unverified"
          : "Codex execution could not complete",
      },
    };
  } finally {
    // The public SDK has no close/interrupt or exit observation. Cleanup aborts
    // the turn signal and removes the isolated config directory only after the
    // lifecycle settles; neither is a verified claim that the CLI process
    // exited. With no child stream there is nothing to observe, so settle the
    // lifecycle and let cleanup join any in-flight allocation. The wait here is
    // bounded: an unverifiable exit is reported by the critical registration,
    // never by blocking the runner forever.
    if (!childStarted) settleLifecycle();
    await settleWithin(cleanup(), CLEANUP_TIMEOUT_MS);
  }
}

export function resolveCodexExecutable(
  installation: InstallationSpec,
): ResolvedExecutable {
  try {
    return resolveExecutable({
      backend: "codex",
      installation,
      entry: { kind: "native" },
    });
  } catch (error) {
    if (error instanceof ExecutableResolutionError) {
      throw new ContractValidationError(
        error.code === "INVALID_EXECUTABLE"
          ? "INVALID_INPUT"
          : "UNSUPPORTED_CAPABILITY",
        "Codex host runtime must be an explicitly confirmed preinstalled native executable",
      );
    }
    throw error;
  }
}
