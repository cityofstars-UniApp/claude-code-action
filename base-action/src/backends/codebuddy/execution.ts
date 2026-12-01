/**
 * CodeBuddy executor, pure event reduction and production capability gate.
 *
 * The pinned `@tencent-ai/agent-sdk` is an optional, separately installed
 * runtime. This module never imports it statically: the adapter loads it by the
 * fixed `resolveSdkModule("codebuddy")` path and passes the `query` function in,
 * and offline tests pass a structurally typed fake.
 *
 * Audited facts about the pinned SDK (0.3.308) that shape this module:
 *
 * - The transport spawns the CLI with `{ ...process.env, ...options.env }`, so
 *   an ambient variable that is absent from `options.env` is still inherited.
 *   A caller cannot build a complete replacement environment through the
 *   public options, and this module must not rewrite `process.env`.
 * - `Options.outputFormat` is declared but never rendered into CLI argv, so a
 *   requested JSON schema cannot be transmitted.
 * - `Query` exposes no `close()`, PID or spawn hook. `interrupt()` sends a
 *   control request that ends a turn; its acknowledgement is not a process
 *   exit. `Query.return()` only delegates to `interrupt()`.
 * - The iterator observes `abortController` only when a message arrives
 *   (`if (this.abortController.signal.aborted) break`), so a silent child is
 *   not bounded by an abort.
 *
 * Those are capability gaps, not configuration mistakes. The production
 * composition in `adapter.ts` therefore rejects before resolving or calling the
 * real SDK; `executeCodeBuddy()` is a host-internal offline seam only.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  ContractValidationError,
  jsonValueSchema,
  parseAgentRunRequest,
  validateRunRequest,
  type AgentRunRequest,
  type BackendContext,
  type BackendEvent,
  type BackendExecutionResult,
  type RunErrorCode,
  type TrustedHostContext,
} from "../../contracts";
import { getBackendCandidate } from "../registry";
import {
  buildRuntimeEnvironment,
  type RuntimeEnvironment,
} from "../../runtime/environment";

/* --------------------------------------------------------------------------
 * Structural SDK surface
 *
 * Only keys this adapter sets are declared. None of these types is imported
 * from the optional package, so base-action has no static dependency on it.
 * ------------------------------------------------------------------------ */

export type CodeBuddyPermissionMode = "default";

export interface CodeBuddyOptionsLike {
  readonly abortController?: AbortController;
  readonly pathToCodebuddyCode?: string;
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly model?: string;
  readonly persistSession?: boolean;
  readonly permissionMode?: CodeBuddyPermissionMode;
  readonly tools?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly strictMcpConfig?: boolean;
  readonly settingSources?: readonly string[];
  readonly systemPrompt?: { readonly append: string };
  readonly resume?: string;
  readonly stderr?: (data: string) => void;
}

export interface CodeBuddyQueryLike extends AsyncIterator<unknown> {
  interrupt?(): Promise<void>;
}

export type CodeBuddyQueryFn = (params: {
  readonly prompt?: string;
  readonly options?: CodeBuddyOptionsLike;
}) => unknown;

export interface CodeBuddySdkModule {
  readonly query: CodeBuddyQueryFn;
}

/* --------------------------------------------------------------------------
 * Capability gate
 * ------------------------------------------------------------------------ */

export interface CodeBuddyProductionCapabilities {
  readonly environmentIsolation: boolean;
  readonly boundedCancellation: boolean;
  readonly processSupervision: boolean;
}

/**
 * The public SDK cannot provide any of these controls. Flipping one is a
 * qualification decision backed by real evidence, never a caller option.
 */
export const CODEBUDDY_SDK_CAPABILITIES: CodeBuddyProductionCapabilities =
  Object.freeze({
    environmentIsolation: false,
    boundedCancellation: false,
    processSupervision: false,
  });

/**
 * Rejects a production composition whose required controls the public SDK
 * cannot enforce. Runs before host validation, executable probing, module
 * import or `query()`; there is no parameter a caller can use to skip it.
 */
export function assertCodeBuddyProductionCapabilities(): void {
  if (!CODEBUDDY_SDK_CAPABILITIES.environmentIsolation) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "CodeBuddy cannot guarantee complete environment isolation: the SDK merges ambient process.env",
    );
  }
  if (!CODEBUDDY_SDK_CAPABILITIES.boundedCancellation) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "CodeBuddy cannot bound cancellation: abort is observed only between messages and interrupt is an ACK",
    );
  }
  if (!CODEBUDDY_SDK_CAPABILITIES.processSupervision) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "CodeBuddy exposes no public spawn, PID or close control for process supervision",
    );
  }
}

/* --------------------------------------------------------------------------
 * Request rejection set
 * ------------------------------------------------------------------------ */

function unsupported(message: string): never {
  throw new ContractValidationError("UNSUPPORTED_CAPABILITY", message);
}

/**
 * Shared rejection set: capabilities this adapter cannot express through the
 * public SDK. Called before `validateRunRequest()` and again by the executor so
 * a host-internal caller cannot skip it.
 *
 * `readiness` is derived from required MCP servers, so rejecting every MCP
 * configuration also rejects a readiness request. Permission controls are
 * rejected through `requiredControls` and the host's native deny rules; the
 * adapter never accepts a caller-supplied permission mode.
 *
 * Resume is rejected: the mapped options force `persistSession: false`, so the
 * SDK has no persisted session for `resume` to continue. Passing the string
 * through would be a silent no-op that reports a resumed run it never resumed.
 */
export function assertCodeBuddyRequestSupported(
  request: AgentRunRequest,
  context: BackendContext,
): void {
  if (request.captureNativeOutput)
    unsupported("CodeBuddy native output capture is not implemented");
  if (request.resume !== undefined)
    unsupported(
      "CodeBuddy resume is not supported: persistSession is false, so a prior session cannot be continued",
    );
  if (request.outputSchemaFile !== undefined)
    unsupported(
      "CodeBuddy does not transmit outputFormat; a structured-output schema cannot be honored",
    );
  if (
    (request.mcpServers?.length ?? 0) > 0 ||
    context.host.mcpServers.length > 0
  )
    unsupported("CodeBuddy MCP configuration and readiness are not verified");
  if (
    request.policy.requiredControls.length > 0 ||
    context.host.policy.requiredControls.length > 0
  )
    unsupported("CodeBuddy cannot qualify host or request native controls");
  if ((context.host.policy.enforcedNativeDenyRules.codebuddy?.length ?? 0) > 0)
    unsupported("CodeBuddy cannot enforce host native deny rules");
  if (request.argv.length > 0)
    unsupported("CodeBuddy raw argv is not supported");
  if (Object.keys(request.backendOptions).length > 0)
    unsupported("CodeBuddy backend options are not supported");
}

/**
 * The SDK falls back to `resolveCLIPath()` (a PATH search) when
 * `pathToCodebuddyCode` is omitted, so production requires an explicit
 * preinstalled path and the fixed CLI pin. No installer and no discovery.
 */
export function assertCodeBuddyInstallation(
  request: AgentRunRequest,
  cliVersion: string,
): string {
  const executablePath = request.installation.executablePath;
  if (
    request.installation.policy !== "preinstalled" ||
    executablePath === undefined ||
    request.installation.version !== cliVersion
  ) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "CodeBuddy requires an explicit preinstalled executable and the fixed CLI version",
    );
  }
  return executablePath;
}

/* --------------------------------------------------------------------------
 * Public parameter mapping
 * ------------------------------------------------------------------------ */

/** Background tasks stay off for the one-shot `query()` API; host-owned. */
const BACKGROUND_TASKS_KEY = "CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS";

export interface CodeBuddyEnvironmentOptions {
  readonly host: TrustedHostContext;
  /** Host-owned, per-run configuration directory; never the operator's home. */
  readonly configDir: string;
  /** Explicit host input only. No ambient `process.env` fallback. */
  readonly system?: Readonly<Record<string, string | undefined>>;
}

/**
 * Complete replacement environment from the host-authorized builder, with
 * background tasks forced off. `buildRuntimeEnvironment`'s fixed allowlist
 * cannot set the background key, so a host `system` map cannot override it.
 *
 * This is what the adapter passes as `options.env`. The SDK still merges the
 * ambient `process.env` under it, which is exactly why production is rejected
 * by `assertCodeBuddyProductionCapabilities()`.
 */
export function buildCodeBuddyEnvironment(
  options: CodeBuddyEnvironmentOptions,
): Record<string, string> {
  let env: RuntimeEnvironment;
  try {
    env = buildRuntimeEnvironment({
      host: options.host,
      configDir: options.configDir,
      system: options.system,
    });
  } catch {
    // Host resolver failures may contain credentials; never retain the cause.
    throw new ContractValidationError(
      "UNSUPPORTED_POLICY",
      "CodeBuddy runtime environment is not host-authorized",
    );
  }
  const result: Record<string, string> = { ...env };
  result[BACKGROUND_TASKS_KEY] = "1";
  return result;
}

export interface BuildCodeBuddyOptionsInput {
  readonly request: AgentRunRequest;
  readonly executablePath: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly abortController: AbortController;
  readonly appendSystemPrompt?: string;
}

/**
 * Maps only provable public SDK options. The SDK's `outputFormat` is never
 * set, and `extraArgs` is never used: an unverified raw flag is not a mapping.
 * The permission mode is fixed, and no tool grant channel is exposed.
 */
export function buildCodeBuddyOptions(
  input: BuildCodeBuddyOptionsInput,
): CodeBuddyOptionsLike {
  return {
    abortController: input.abortController,
    pathToCodebuddyCode: input.executablePath,
    cwd: input.cwd,
    env: input.env,
    persistSession: false,
    permissionMode: "default",
    tools: [],
    allowedTools: [],
    strictMcpConfig: true,
    settingSources: [],
    stderr: () => {},
    ...(input.request.model === undefined
      ? {}
      : { model: input.request.model }),
    ...(input.request.resume === undefined
      ? {}
      : { resume: input.request.resume.id }),
    ...(input.appendSystemPrompt === undefined
      ? {}
      : { systemPrompt: { append: input.appendSystemPrompt } }),
  };
}

/* --------------------------------------------------------------------------
 * Pure reducer
 * ------------------------------------------------------------------------ */

export type CodeBuddyResultSubtype =
  | "success"
  | "error_during_execution"
  | "error_max_turns"
  | "error_max_budget_usd";

export interface CodeBuddyResultMessageLike {
  readonly type: "result";
  readonly subtype: CodeBuddyResultSubtype;
  readonly session_id?: string;
  readonly is_error?: boolean;
  readonly num_turns?: number;
  readonly result?: string;
  readonly total_cost_usd?: number;
  readonly usage?: unknown;
  readonly structured_output?: unknown;
  readonly errors?: readonly string[];
}

/**
 * Pure reducer state. `terminal` records the first `result` message;
 * `assistantError` records `assistant.error`; `failure` records a standalone
 * `error` message; `protocolError` records a malformed known message or data
 * after the terminal event.
 */
export interface CodeBuddyReduction {
  sessionId?: string;
  terminal?: CodeBuddyResultMessageLike;
  assistantError: boolean;
  failure: boolean;
  protocolError: boolean;
  readonly tools: Map<string, string>;
}

export function createCodeBuddyReduction(): CodeBuddyReduction {
  return {
    assistantError: false,
    failure: false,
    protocolError: false,
    tools: new Map(),
  };
}

const RESULT_SUBTYPES: readonly CodeBuddyResultSubtype[] = [
  "success",
  "error_during_execution",
  "error_max_turns",
  "error_max_budget_usd",
];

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

function validSessionId(value: unknown): value is string {
  return validToken(value);
}

function diagnostic(
  severity: "info" | "warning" | "error",
  code: string,
  message: string,
): BackendEvent {
  return { kind: "diagnostic", data: { severity, code, message } };
}

function protocolFailure(
  state: CodeBuddyReduction,
  message: string,
): { state: CodeBuddyReduction; events: BackendEvent[] } {
  state.protocolError = true;
  return {
    state,
    events: [diagnostic("error", "PROTOCOL_ERROR", message)],
  };
}

function usageOf(value: unknown):
  | {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
    }
  | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = value.input_tokens;
  const outputTokens = value.output_tokens;
  const cacheReadTokens = value.cache_read_input_tokens;
  const cacheWriteTokens = value.cache_creation_input_tokens;
  if (
    !nonNegativeInteger(inputTokens) ||
    !nonNegativeInteger(outputTokens) ||
    (cacheReadTokens != null && !nonNegativeInteger(cacheReadTokens)) ||
    (cacheWriteTokens != null && !nonNegativeInteger(cacheWriteTokens))
  )
    return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheReadTokens ?? null,
    cacheWriteTokens: cacheWriteTokens ?? null,
  };
}

function isValidCodeBuddyTerminal(result: CodeBuddyResultMessageLike): boolean {
  const usage = usageOf(result.usage);
  return (
    validSessionId(result.session_id) &&
    nonNegativeInteger(result.num_turns) &&
    typeof result.is_error === "boolean" &&
    RESULT_SUBTYPES.includes(result.subtype) &&
    (result.subtype !== "success" || typeof result.result === "string") &&
    usage !== undefined &&
    typeof result.total_cost_usd === "number" &&
    Number.isFinite(result.total_cost_usd) &&
    result.total_cost_usd >= 0
  );
}

/**
 * Maps one already-parsed CodeBuddy message to contract events. Reasoning and
 * raw tool results are never emitted: diagnostics use a fixed message.
 */
export function reduceCodeBuddyMessage(
  previous: CodeBuddyReduction,
  message: unknown,
): { state: CodeBuddyReduction; events: BackendEvent[] } {
  const state: CodeBuddyReduction = {
    ...previous,
    tools: new Map(previous.tools),
  };
  const events: BackendEvent[] = [];

  if (state.terminal !== undefined) {
    return protocolFailure(
      state,
      "CodeBuddy sent data after its terminal result",
    );
  }
  if (!isRecord(message)) {
    return protocolFailure(state, "CodeBuddy sent a non-object message");
  }
  const type = message.type;
  if (typeof type !== "string" || type.length === 0) {
    return protocolFailure(state, "CodeBuddy sent a message without a type");
  }

  if (
    (type === "result" || (type === "system" && message.subtype === "init")) &&
    !validSessionId(message.session_id)
  ) {
    state.protocolError = true;
  }
  if (validSessionId(message.session_id)) {
    const sessionId = message.session_id;
    if (state.sessionId !== undefined && state.sessionId !== sessionId) {
      state.protocolError = true;
    } else if (state.sessionId === undefined) {
      state.sessionId = sessionId;
      events.push({
        kind: "session.started",
        data: { session: { backend: "codebuddy", id: sessionId } },
      });
    }
  }

  switch (type) {
    case "assistant":
    case "user": {
      // `reduceContent` builds its own event list. Merge this message's
      // already-collected session event rather than returning it away: a
      // session first observed on a content message would otherwise be dropped.
      const reduced = reduceContent(state, type, message);
      return { state: reduced.state, events: [...events, ...reduced.events] };
    }
    case "result": {
      const terminal = message as unknown as CodeBuddyResultMessageLike;
      state.terminal = terminal;
      if (!isValidCodeBuddyTerminal(terminal)) {
        state.protocolError = true;
        break;
      }
      const usage = usageOf(terminal.usage)!;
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
      events.push({
        kind: "usage.updated",
        data: {
          scope: "session",
          mode: "snapshot",
          costUsd: terminal.total_cost_usd,
        },
      });
      break;
    }
    case "error":
      state.failure = true;
      events.push(
        diagnostic(
          "error",
          "BACKEND_ERROR",
          "CodeBuddy reported a stream error",
        ),
      );
      break;
    case "system":
      if (message.subtype === "init") break;
      events.push(
        diagnostic(
          "info",
          "CODEBUDDY_NATIVE_UNMAPPED",
          "Unmapped CodeBuddy native message",
        ),
      );
      break;
    default:
      events.push(
        diagnostic(
          "info",
          "CODEBUDDY_NATIVE_UNMAPPED",
          "Unmapped CodeBuddy native message",
        ),
      );
  }

  return { state, events };
}

function reduceContent(
  state: CodeBuddyReduction,
  role: "assistant" | "user",
  message: Record<string, unknown>,
): { state: CodeBuddyReduction; events: BackendEvent[] } {
  const events: BackendEvent[] = [];
  if (role === "assistant" && message.error !== undefined) {
    state.assistantError = true;
    events.push(
      diagnostic(
        "error",
        "BACKEND_ERROR",
        "CodeBuddy reported an assistant error",
      ),
    );
    return { state, events };
  }
  const body = message.message;
  if (!isRecord(body)) {
    return protocolFailure(state, "CodeBuddy sent a malformed message body");
  }
  const content = body.content;
  if (typeof content === "string") {
    events.push({
      kind: "message",
      data: { role, text: content },
    });
    return { state, events };
  }
  if (!Array.isArray(content)) {
    return protocolFailure(state, "CodeBuddy sent a message without content");
  }

  for (const block of content) {
    if (!isRecord(block) || typeof block.type !== "string") {
      return protocolFailure(state, "CodeBuddy sent a malformed content block");
    }
    switch (block.type) {
      case "text":
        if (typeof block.text !== "string") {
          return protocolFailure(
            state,
            "CodeBuddy sent a malformed text block",
          );
        }
        events.push({ kind: "message", data: { role, text: block.text } });
        break;
      case "tool_use": {
        if (!validToken(block.id) || !validToken(block.name)) {
          return protocolFailure(
            state,
            "CodeBuddy sent a malformed tool-use block",
          );
        }
        state.tools.set(block.id, block.name);
        const parsed = jsonValueSchema.safeParse(block.input);
        events.push({
          kind: "tool.started",
          data: {
            tool: block.name,
            nativeId: block.id,
            ...(parsed.success ? { input: parsed.data } : {}),
          },
        });
        break;
      }
      case "tool_result": {
        if (!validToken(block.tool_use_id)) {
          return protocolFailure(
            state,
            "CodeBuddy sent a malformed tool-result block",
          );
        }
        const known = state.tools.has(block.tool_use_id);
        events.push({
          kind: "tool.finished",
          data: {
            tool: state.tools.get(block.tool_use_id) ?? "unknown",
            nativeId: block.tool_use_id,
            status: !known
              ? "unknown"
              : block.is_error === true
                ? "failure"
                : "success",
          },
        });
        state.tools.delete(block.tool_use_id);
        break;
      }
      case "thinking":
      case "redacted_thinking":
        // Reasoning content is deliberately not recorded.
        events.push(
          diagnostic(
            "info",
            "CODEBUDDY_REASONING_REDACTED",
            "CodeBuddy reasoning content is not recorded",
          ),
        );
        break;
      case "image":
        events.push(
          diagnostic(
            "info",
            "CODEBUDDY_IMAGE_UNMAPPED",
            "CodeBuddy image content is not mapped",
          ),
        );
        break;
      default:
        events.push(
          diagnostic(
            "info",
            "CODEBUDDY_NATIVE_UNMAPPED",
            "Unmapped CodeBuddy content block",
          ),
        );
    }
  }
  return { state, events };
}

/** Legacy truthiness semantics: a missing `is_error` is not an error. */
export function isCodeBuddyTerminalSuccess(
  result: CodeBuddyResultMessageLike,
): boolean {
  return result.subtype === "success" && !result.is_error;
}

/**
 * Finishes a reduction. A missing or malformed terminal result, a missing
 * session or a session mismatch is a protocol failure. `assistant.error`, a
 * standalone `error` message, `is_error: true` and every non-success subtype
 * (including `error_max_turns`) are backend failures.
 *
 * `structuredOutput` is kept by property presence, so `false`, `0` and `null`
 * survive. No process exit code is reported: the public SDK exposes none.
 */
export function finishCodeBuddyReduction(
  state: CodeBuddyReduction,
): BackendExecutionResult {
  const session =
    state.sessionId === undefined
      ? {}
      : { session: { backend: "codebuddy" as const, id: state.sessionId } };

  if (
    state.protocolError ||
    state.terminal === undefined ||
    !isValidCodeBuddyTerminal(state.terminal) ||
    state.sessionId !== state.terminal.session_id
  ) {
    return {
      status: "failure",
      ...session,
      error: {
        code: "PROTOCOL_ERROR",
        message: "CodeBuddy stream did not contain a valid terminal result",
      },
    };
  }

  const terminal = state.terminal;
  const failed =
    state.assistantError ||
    state.failure ||
    !isCodeBuddyTerminalSuccess(terminal);

  return {
    status: failed ? "failure" : "success",
    ...session,
    ...(!failed &&
    terminal.subtype === "success" &&
    typeof terminal.result === "string"
      ? { finalText: terminal.result }
      : {}),
    ...(terminal.subtype === "success" &&
    Object.hasOwn(terminal, "structured_output")
      ? { structuredOutput: terminal.structured_output }
      : {}),
    ...(failed
      ? {
          error: {
            code: "BACKEND_ERROR" as const,
            message: "CodeBuddy reported an execution failure",
          },
        }
      : {}),
  };
}

/* --------------------------------------------------------------------------
 * Host-internal offline seam
 * ------------------------------------------------------------------------ */

const CONTROL_TIMEOUT_MS = 100;
const CLEANUP_TIMEOUT_MS = 2500;

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const remove = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      remove();
      reject(new Error("CodeBuddy operation cancelled"));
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

async function bounded(
  operation: () => void | Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(operation)
        .then(
          () => true,
          () => false,
        ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function asCodeBuddyQuery(value: unknown): CodeBuddyQueryLike | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as {
    [Symbol.asyncIterator]?: unknown;
    next?: unknown;
  };
  if (
    typeof candidate[Symbol.asyncIterator] !== "function" ||
    typeof candidate.next !== "function"
  ) {
    return undefined;
  }
  return value as CodeBuddyQueryLike;
}

/**
 * Sends the SDK's turn `interrupt()` and waits a bounded time for the control
 * request to settle. `true` means the acknowledgement arrived; it never means
 * the CLI process exited, because the public `Query` exposes no `close()`.
 */
export async function interruptCodeBuddyTurn(
  query: CodeBuddyQueryLike,
  timeoutMs: number = CONTROL_TIMEOUT_MS,
): Promise<boolean> {
  if (typeof query.interrupt !== "function") return false;
  return bounded(() => query.interrupt!(), timeoutMs);
}

export interface ExecuteCodeBuddyOptions {
  readonly request: AgentRunRequest;
  readonly context: BackendContext;
  /**
   * Explicit host transport: a loaded fixed module or a structurally typed
   * fake. There is deliberately no default, so production cannot silently use
   * an unverified real transport.
   */
  readonly query: CodeBuddyQueryFn;
  /** Explicit system allowlist; `buildRuntimeEnvironment` filters it. */
  readonly system?: Readonly<Record<string, string | undefined>>;
  /**
   * Host-internal test seam (never an Action input): replaces the isolated
   * directory allocation so a test can hold it in flight across cancellation.
   */
  readonly configDirAllocator?: (runDir: string) => Promise<string>;
  readonly emit: (event: BackendEvent) => Promise<void>;
}

/**
 * Host-internal offline seam, like `executeClaude()`. It makes no production
 * qualification: the capability gate lives in `createCodeBuddyBackend()` and
 * `prepareCodeBuddyExecution()`. It re-validates the request and every
 * unsupported-control combination, maps only provable SDK options, and never
 * reports an exit code the public SDK does not expose.
 *
 * Cancellation returns `cancelled` with `exitCode` unset. The bounded
 * `interrupt()` ACK is best effort; it is not treated as a process exit.
 * Cleanup waits for the stream to settle before removing the isolated directory,
 * so an iterator that ignores abort never has its in-use credentials deleted nor
 * a stop reported as verified. The seam's own wait is bounded; the critical
 * cleanup registration reports the unverified release.
 */
export async function executeCodeBuddy(
  input: ExecuteCodeBuddyOptions,
): Promise<BackendExecutionResult> {
  const { context, emit } = input;
  const signal = context.signal;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  let state = createCodeBuddyReduction();
  let stream: CodeBuddyQueryLike | undefined;
  let configDir: string | undefined;
  let configDirAllocation: Promise<string> | undefined;
  let streamStarted = false;
  let streamSettled = false;
  let lifecycleSettled = false;
  let settleLifecycle!: () => void;
  // Resolves once it is safe to remove the isolated directory: either no query
  // was started, or the only stop observation the public API exposes (the async
  // stream reaching `done` or throwing) has actually happened.
  const lifecycleStopped = new Promise<void>((resolve) => {
    settleLifecycle = () => {
      if (lifecycleSettled) return;
      lifecycleSettled = true;
      resolve();
    };
  });
  let cleanupPromise: Promise<void> | undefined;

  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });

  // Allocation and cleanup converge through this single promise: a cleanup
  // drained while mkdtemp is still in flight joins it instead of resolving
  // early and later leaking the directory it produced. The allocator seam is
  // host-internal (never an Action input) so tests can hold the allocation open
  // and prove the in-flight convergence deterministically.
  const allocateConfigDir = (): Promise<string> =>
    (configDirAllocation ??= (
      input.configDirAllocator ??
      ((runDir: string) => mkdtemp(join(runDir, "codebuddy-isolated-")))
    )(context.runDir).then((dir) => {
      configDir = dir;
      return dir;
    }));

  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      controller.abort();
      if (stream !== undefined) {
        // Best-effort ACK only; a timeout is not a process exit claim.
        await interruptCodeBuddyTurn(stream, CONTROL_TIMEOUT_MS);
      }
      if (configDirAllocation !== undefined) {
        try {
          await configDirAllocation;
        } catch {
          // Allocation failed; there is no directory to remove.
        }
      }
      // The public SDK has no close, PID or exit observation, and its iterator
      // observes abort only when a message arrives. A stream that has not
      // settled may still own a live CLI reading this directory and its
      // credentials, so removing it now would destroy in-use resources and
      // falsely claim a verified stop. Wait for the observed stop; the critical
      // registration bounds this wait and reports it as unverified.
      await lifecycleStopped;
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
      (async () => {
        const parsed = parseAgentRunRequest(input.request);
        if (parsed.backend !== "codebuddy") {
          throw new ContractValidationError(
            "INVALID_INPUT",
            "CodeBuddy requires a CodeBuddy request",
          );
        }
        // Reject unsupported schema/MCP/argv/policy controls before any
        // request-owned path is resolved or read.
        assertCodeBuddyRequestSupported(parsed, context);
        return validateRunRequest(parsed, context.host);
      })(),
      signal,
    );
    assertCodeBuddyRequestSupported(request, context);
    assertCodeBuddyInstallation(
      request,
      getBackendCandidate("codebuddy").cliVersion,
    );
    if (paths.executablePath === undefined) {
      throw new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "CodeBuddy requires an explicit preinstalled executable and the fixed CLI version",
      );
    }

    const blocks: string[] = [];
    if (paths.contextFile !== undefined) {
      blocks.push(
        await readFile(paths.contextFile, { encoding: "utf8", signal }),
      );
    }
    blocks.push(
      await readFile(paths.requestFile, { encoding: "utf8", signal }),
    );
    const appendSystemPrompt =
      paths.appendSystemPromptFile === undefined
        ? undefined
        : await readFile(paths.appendSystemPromptFile, {
            encoding: "utf8",
            signal,
          });
    combined.throwIfAborted();

    const isolatedConfigDir = await abortable(allocateConfigDir(), signal);
    combined.throwIfAborted();
    const env = buildCodeBuddyEnvironment({
      host: context.host,
      configDir: isolatedConfigDir,
      system: input.system,
    });
    const options = buildCodeBuddyOptions({
      request,
      executablePath: paths.executablePath,
      cwd: paths.cwd,
      env,
      abortController: controller,
      ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
    });
    combined.throwIfAborted();

    let raw: unknown;
    try {
      raw = input.query({ prompt: blocks.join("\n\n"), options });
    } catch {
      throw new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "The pinned CodeBuddy SDK could not start a query",
      );
    }
    // The returned query may already own a live CLI before the first read, so
    // the lifecycle is open as soon as a stream handle exists.
    stream = asCodeBuddyQuery(raw);
    streamStarted = stream !== undefined;
    combined.throwIfAborted();
    if (stream === undefined) {
      throw new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "The pinned CodeBuddy SDK did not return an async message stream",
      );
    }

    let terminalSeen = false;
    const settleStream = () => {
      streamSettled = true;
      settleLifecycle();
    };
    const drain = async () => {
      while (true) {
        combined.throwIfAborted();
        const read = stream!.next();
        // Observe the transport's own completion independently of the abort
        // race: a read that reports `done` or throws has stopped (and may
        // release the directory later), while a read still pending has not. The
        // abort race only bounds this seam's wait; it is not a stop claim.
        void read.then(
          (result) => {
            if (result.done) settleStream();
          },
          () => settleStream(),
        );
        const next = await abortable(read, signal);
        if (next.done) {
          settleStream();
          break;
        }
        const reduced = reduceCodeBuddyMessage(state, next.value);
        state = reduced.state;
        for (const event of reduced.events)
          await abortable(emit(event), signal);
        if (state.terminal !== undefined || state.failure) terminalSeen = true;
      }
    };
    try {
      await drain();
    } catch (error) {
      // The pinned iterator can throw a late ExecutionError after yielding a
      // failed result. Keep the observed session/terminal; that late failure is
      // a backend failure, not a protocol or adapter error.
      if (signal.aborted || !terminalSeen) throw error;
      state = { ...state, failure: true };
    } finally {
      if (streamSettled) settleLifecycle();
    }
    combined.throwIfAborted();
    return finishCodeBuddyReduction(state);
  } catch (error) {
    const cancelled = signal.aborted;
    const code: RunErrorCode = cancelled
      ? "CANCELLED"
      : error instanceof ContractValidationError
        ? error.code
        : "ADAPTER_ERROR";
    return {
      status: cancelled ? "cancelled" : "failure",
      ...(state.sessionId === undefined
        ? {}
        : { session: { backend: "codebuddy" as const, id: state.sessionId } }),
      error: {
        code,
        message: cancelled
          ? "CodeBuddy execution was cancelled; process exit is unverified"
          : "CodeBuddy execution could not complete",
      },
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!streamStarted) {
      // No transport handle exists, so nothing can still be using the isolated
      // directory. Release the lifecycle immediately; cleanup itself joins a
      // still-in-flight allocation, and both waits are bounded by the callers of
      // the shared cleanup promise rather than by an unbounded await here.
      settleLifecycle();
    }
    // Bounded so the offline seam never hangs when the transport cannot confirm
    // a stop; the critical registration reports the unverified cleanup.
    await bounded(cleanup, CLEANUP_TIMEOUT_MS);
  }
}
