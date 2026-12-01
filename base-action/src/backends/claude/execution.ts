import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  buildRuntimeEnvironment,
  buildClaudeRuntimeEnvironment,
  isRuntimeEnvironment,
} from "../../runtime/environment";
import {
  resolveExecutable,
  type ResolveExecutableOptions,
} from "../../runtime/resolve-executable";
import { createProcessSupervisor } from "../../runtime/process";
import { boundedMilliseconds } from "../../runtime/cleanup";
import { setTimeout as delay } from "node:timers/promises";
import type {
  Options,
  Query,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ContractValidationError,
  jsonValueSchema,
  validateRunRequest,
  type AgentRunRequest,
  type BackendContext,
  type BackendEvent,
  type BackendExecutionResult,
  type McpServerDefinition,
  type RunErrorCode,
} from "../../contracts";
import type { ClaudeBackendOptions } from "./adapter";
import {
  isClaudeInitializedEnvironment,
  createClaudeInitializer,
  type ClaudeInitializationOptions,
  type ClaudeInitializer,
  type ClaudeInitializationContext,
} from "./initialization";

import {
  isClaudeTerminalSuccess,
  claudeResultExceedsMaxTurns,
} from "./terminal";
export {
  isClaudeTerminalSuccess,
  claudeResultExceedsMaxTurns,
} from "./terminal";
import {
  JsonSchemaError,
  loadJsonSchemaFile,
} from "../../artifacts/schema-validation";

// Re-export the exact base-action SDK identity for hosts in a workspace with
// multiple SDK installs (MCP server instances have nominal private members).
export type {
  Options,
  Query,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  McpServerStatus,
} from "@anthropic-ai/claude-agent-sdk";
export type ClaudeQuery = typeof sdkQuery;

const INITIALIZATION_SOURCES = new WeakMap<
  object,
  ClaudeInitializationContext
>();

/** Read-only provenance check; only executeClaude can register an input env. */
export function isClaudeInitializationSource(
  input: ClaudeInitializationContext,
): boolean {
  const source = INITIALIZATION_SOURCES.get(input.env);
  return (
    source !== undefined &&
    source.context === input.context &&
    source.runDir === input.runDir &&
    source.configDir === input.configDir &&
    source.signal === input.signal &&
    source.executablePath === input.executablePath
  );
}

const CONTROL_TIMEOUT_MS = 100;
const CLEANUP_TIMEOUT_MS = 2500;

/** No process.env spread, personal config, credential or PATH inheritance. */
export function buildClaudeEnvironment(
  configDir: string,
): NonNullable<Options["env"]> {
  return {
    HOME: configDir,
    USERPROFILE: configDir,
    XDG_CONFIG_HOME: configDir,
    CLAUDE_CONFIG_DIR: configDir,
    TMPDIR: configDir,
    TMP: configDir,
    TEMP: configDir,
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_AGENT_VIEW: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

export interface ClaudeReduction {
  sessionId?: string;
  terminal?: SDKResultMessage;
  assistantError: boolean;
  protocolError: boolean;
  readonly tools: Map<string, string>;
}

export function createClaudeReduction(): ClaudeReduction {
  return { assistantError: false, protocolError: false, tools: new Map() };
}

/** Pure SDK-to-contract reduction: no IO, output sinks, or legacy coupling. */
export function reduceClaudeMessage(
  previous: ClaudeReduction,
  message: SDKMessage,
): { state: ClaudeReduction; events: BackendEvent[] } {
  const state: ClaudeReduction = {
    ...previous,
    tools: new Map(previous.tools),
  };
  const events: BackendEvent[] = [];
  if (state.terminal !== undefined) {
    state.protocolError = true;
    return {
      state,
      events: [
        {
          kind: "diagnostic",
          data: {
            severity: "error",
            code: "PROTOCOL_ERROR",
            message: "Claude sent data after its terminal result",
          },
        },
      ],
    };
  }
  if (
    (message.type === "result" ||
      (message.type === "system" && message.subtype === "init")) &&
    !("session_id" in message && validSessionId(message.session_id))
  ) {
    state.protocolError = true;
  }
  if ("session_id" in message && validSessionId(message.session_id)) {
    if (
      state.sessionId !== undefined &&
      state.sessionId !== message.session_id
    ) {
      state.protocolError = true;
    } else if (state.sessionId === undefined) {
      state.sessionId = message.session_id;
      events.push({
        kind: "session.started",
        data: { session: { backend: "claude", id: message.session_id } },
      });
    }
  }
  switch (message.type) {
    case "assistant":
    case "user": {
      if (message.type === "assistant" && message.error !== undefined) {
        state.assistantError = true;
        events.push({
          kind: "diagnostic",
          data: {
            severity: "error",
            code: "BACKEND_ERROR",
            message: "Claude reported an assistant error",
          },
        });
        break;
      }
      const content = message.message.content;
      if (typeof content === "string") {
        events.push({
          kind: "message",
          data: { role: message.type, text: content },
        });
        break;
      }
      for (const block of content) {
        if (block.type === "text") {
          events.push({
            kind: "message",
            data: { role: message.type, text: block.text },
          });
        } else if (block.type === "tool_use") {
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
        } else if (block.type === "tool_result") {
          events.push({
            kind: "tool.finished",
            data: {
              tool: state.tools.get(block.tool_use_id) ?? "unknown",
              nativeId: block.tool_use_id,
              status: !state.tools.has(block.tool_use_id)
                ? "unknown"
                : block.is_error === true
                  ? "failure"
                  : "success",
            },
          });
          state.tools.delete(block.tool_use_id);
        }
      }
      break;
    }
    case "result":
      state.terminal = message;
      if (!isValidClaudeTerminal(message)) {
        state.protocolError = true;
        break;
      }
      // usage is per-turn main-loop usage; do not mislabel it as a session sum.
      events.push({
        kind: "usage.updated",
        data: {
          scope: "turn",
          mode: "snapshot",
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
          cacheReadTokens: message.usage.cache_read_input_tokens,
          cacheWriteTokens: message.usage.cache_creation_input_tokens,
        },
      });
      events.push({
        kind: "usage.updated",
        data: {
          scope: "session",
          mode: "snapshot",
          costUsd: message.total_cost_usd,
        },
      });
      break;
    default:
      if (message.type === "system" && message.subtype === "init") break;
      events.push({
        kind: "diagnostic",
        data: {
          severity: "info",
          code: "CLAUDE_NATIVE_UNMAPPED",
          message: "Unmapped Claude native event",
          nativeKind: "unmapped",
        },
      });
  }
  return { state, events };
}

function validSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !/[\u0000\r\n]/.test(value)
  );
}

function isValidClaudeTerminal(result: SDKResultMessage): boolean {
  const usage = result.usage;
  const tokenCount = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) >= 0;
  return (
    validSessionId(result.session_id) &&
    Number.isSafeInteger(result.num_turns) &&
    result.num_turns >= 0 &&
    typeof result.is_error === "boolean" &&
    [
      "success",
      "error_during_execution",
      "error_max_turns",
      "error_max_budget_usd",
      "error_max_structured_output_retries",
    ].includes(result.subtype) &&
    (result.subtype !== "success" || typeof result.result === "string") &&
    usage !== null &&
    typeof usage === "object" &&
    tokenCount(usage.input_tokens) &&
    tokenCount(usage.output_tokens) &&
    (usage.cache_read_input_tokens == null ||
      tokenCount(usage.cache_read_input_tokens)) &&
    (usage.cache_creation_input_tokens == null ||
      tokenCount(usage.cache_creation_input_tokens)) &&
    typeof result.total_cost_usd === "number" &&
    Number.isFinite(result.total_cost_usd) &&
    result.total_cost_usd >= 0
  );
}

export function finishClaudeReduction(
  state: ClaudeReduction,
  maxTurns?: Options["maxTurns"],
): BackendExecutionResult {
  const session =
    state.sessionId === undefined
      ? {}
      : { session: { backend: "claude" as const, id: state.sessionId } };
  if (
    state.protocolError ||
    state.terminal === undefined ||
    !isValidClaudeTerminal(state.terminal) ||
    state.sessionId !== state.terminal.session_id ||
    (maxTurns !== undefined &&
      (!Number.isSafeInteger(maxTurns) || maxTurns <= 0))
  ) {
    return {
      status: "failure",
      ...session,
      error: {
        code: "PROTOCOL_ERROR",
        message: "Claude stream did not contain a valid terminal result",
      },
    };
  }
  const terminal = state.terminal;
  const failed =
    state.assistantError ||
    !isClaudeTerminalSuccess(terminal) ||
    claudeResultExceedsMaxTurns(terminal, maxTurns);
  return {
    status: failed ? "failure" : "success",
    ...session,
    ...(!failed && terminal.subtype === "success"
      ? { finalText: terminal.result }
      : {}),
    ...(terminal.subtype === "success" &&
    Object.prototype.hasOwnProperty.call(terminal, "structured_output")
      ? { structuredOutput: terminal.structured_output }
      : {}),
    ...(failed
      ? {
          error: {
            code: "BACKEND_ERROR" as const,
            message: "Claude reported an execution failure",
          },
        }
      : {}),
    // Neither an SDK result nor interrupt ACK supplies a process exit code.
  };
}

function unsupported(message: string): never {
  throw new ContractValidationError("UNSUPPORTED_CAPABILITY", message);
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const remove = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      remove();
      reject(new Error("Claude operation cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    // Both branches observe the original operation even if abort wins and the
    // operation never settles; the listener lifetime follows the race.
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

async function buildMcpOptions(
  servers: readonly McpServerDefinition[],
  context: BackendContext,
  signal: AbortSignal,
  resolveCredential?: ClaudeBackendOptions["resolveCredential"],
): Promise<{
  mcpServers: NonNullable<Options["mcpServers"]>;
  grants: Set<string>;
}> {
  const mcpServers: NonNullable<Options["mcpServers"]> = Object.create(null);
  const grants = new Set<string>();
  async function resolveRefs(
    refs: Readonly<Record<string, string>>,
    header: boolean,
  ) {
    const values: Record<string, string> = Object.create(null);
    for (const [name, ref] of Object.entries(refs)) {
      const grant = context.host.credentialGrants.get(ref);
      const allowed = header
        ? grant?.headerNames.has(name)
        : grant?.envNames.has(name) &&
          context.host.policy.toolEnvGrants.includes(name);
      if (!allowed)
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          "MCP credential reference is not host-authorized",
        );
      if (resolveCredential === undefined)
        unsupported("MCP credentials require a host resolver");
      const value = await abortable(
        Promise.resolve().then(() => resolveCredential(ref)),
        signal,
      );
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        /[\u0000\r\n]/.test(value)
      ) {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "MCP credential resolver returned an invalid value",
        );
      }
      values[name] = value;
    }
    return values;
  }
  for (const server of servers) {
    // '__' and wildcard rules would make SDK tool-name authorization ambiguous.
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(server.id) || server.id.includes("__"))
      unsupported("MCP server identity cannot be mapped safely");
    for (const tool of server.toolGrants) {
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(tool) || tool.includes("__"))
        unsupported("MCP requires exact unambiguous tool grants");
      grants.add(`mcp__${server.id}__${tool}`);
    }
    if (server.transport.type === "stdio") {
      if (
        server.transport.cwd !== undefined ||
        Object.keys(server.headerRefs ?? {}).length > 0
      )
        unsupported("Claude stdio MCP cwd or headers cannot be mapped");
      // The public SDK cannot replace the inherited stdio server environment;
      // caller-injected PATH/config env refs would undermine the fixed env policy.
      for (const name of Object.keys(server.envRefs)) {
        if (
          /^(?:PATH|HOME|USERPROFILE|XDG_.*|CLAUDE.*|NODE_.*|BUN_.*|LD_.*|DYLD_.*)$/i.test(
            name,
          )
        )
          unsupported("MCP environment reference conflicts with isolation");
      }
      mcpServers[server.id] = {
        type: "stdio",
        command: server.transport.command,
        args: [...server.transport.argv],
        env: await resolveRefs(server.envRefs, false),
      };
    } else {
      if (Object.keys(server.envRefs).length > 0)
        unsupported("HTTP MCP environment references have no SDK mapping");
      mcpServers[server.id] = {
        type: "http",
        url: server.transport.url,
        headers: await resolveRefs(server.headerRefs ?? {}, true),
      };
    }
  }
  return { mcpServers, grants };
}

export interface ClaudeMcpReadinessOptions {
  /** Host-only bounds: 1..5000 ms (default 1000). */
  readonly timeoutMs?: number;
  /** Host-only polling interval: 1..1000 ms (default 25). */
  readonly pollMs?: number;
}

async function waitForRequiredMcp(
  stream: Query,
  required: readonly McpServerDefinition[],
  signal: AbortSignal,
  options: ClaudeMcpReadinessOptions = {},
): Promise<void> {
  if (
    Object.keys(options).some((key) => key !== "timeoutMs" && key !== "pollMs")
  )
    unsupported("Unsupported MCP readiness option");
  const timeoutMs = options.timeoutMs ?? 1000;
  const pollMs = options.pollMs ?? 25;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 5000 ||
    !Number.isSafeInteger(pollMs) ||
    pollMs < 1 ||
    pollMs > 1000
  ) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "MCP readiness bounds are invalid",
    );
  }
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const waiting = AbortSignal.any([signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    while (true) {
      waiting.throwIfAborted();
      const statuses = await abortable(stream.mcpServerStatus(), waiting);
      const selected = required.map((server) =>
        statuses.find((status) => status.name === server.id),
      );
      if (
        selected.some(
          (status) =>
            status !== undefined &&
            status.status !== "connected" &&
            status.status !== "pending",
        )
      ) {
        unsupported("Required Claude MCP server cannot become ready");
      }
      if (selected.every((status) => status?.status === "connected")) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        unsupported("Required Claude MCP readiness timed out");
      await delay(Math.min(pollMs, remaining), undefined, { signal: waiting });
    }
  } catch (error) {
    if (!signal.aborted && controller.signal.aborted)
      unsupported("Required Claude MCP readiness timed out");
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Host-internal transport/reducer harness; not production qualification or Action input. */
export interface ExecuteClaudeOptions {
  readonly request: AgentRunRequest;
  readonly context: BackendContext;
  readonly sdkOptions?: Pick<Options, "maxTurns">;
  readonly mcpReadiness?: ClaudeMcpReadinessOptions;
  /** Host-only preparation; never accepted from request.backendOptions. */
  readonly initialize?: ClaudeInitializer;
  /** Explicit host-owned runtime; does not qualify any production profile. */
  readonly runtime?: {
    readonly entry?: ResolveExecutableOptions["entry"];
    readonly hostNode?: ResolveExecutableOptions["hostNode"];
    readonly initialization: Omit<ClaudeInitializationOptions, "execute">;
    readonly pluginTimeoutMs?: number;
  };
  readonly query?: typeof sdkQuery;
  readonly resolveCredential?: ClaudeBackendOptions["resolveCredential"];
  readonly appendNative?: (message: SDKMessage) => Promise<void>;
  readonly emit: (event: BackendEvent) => Promise<void>;
}

class ClaudeInstallationError extends Error {
  readonly code = "INSTALL_ERROR";
  constructor() {
    super("Claude plugin installation failed");
  }
}

/** Controlled failure only: never retain SDK errors or claim descendant exit. */
export class ClaudeCleanupError extends Error {
  readonly code = "CLEANUP_ERROR";
  constructor(
    readonly failedControls: readonly ("interrupt" | "close" | "process")[],
  ) {
    super(
      "Claude cleanup control failed or timed out; descendant exit is unverified",
    );
    this.name = "ClaudeCleanupError";
  }
}

export async function executeClaude(
  input: ExecuteClaudeOptions,
): Promise<BackendExecutionResult> {
  const { context, emit } = input;
  let state = createClaudeReduction();
  let stream: Query | undefined;
  let releasePrompt = () => {};
  let releaseReadiness: (ready: boolean) => void = () => {};
  let cleanupPromise: Promise<void> | undefined;
  let querySettled: Promise<void> = Promise.resolve();
  const scopes: ReturnType<typeof createProcessSupervisor>[] = [];
  const controller = new AbortController();
  // The runner owns the total deadline and disposes its timer.
  const signal = context.signal;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      releasePrompt();
      releaseReadiness(false);
      // An abort may fire synchronously inside query before its return value
      // is assigned. Wait for that allocation boundary before closing it.
      await querySettled;
      const failedControls: ("interrupt" | "close" | "process")[] = [];
      if (
        stream !== undefined &&
        !(await bounded(() => stream!.interrupt(), CONTROL_TIMEOUT_MS))
      )
        failedControls.push("interrupt");
      controller.abort();
      if (
        stream !== undefined &&
        !(await bounded(() => stream!.close(), CONTROL_TIMEOUT_MS))
      )
        failedControls.push("close");
      const stopped = await Promise.allSettled(
        scopes.map((scope) => scope.dispose()),
      );
      if (stopped.some((result) => result.status === "rejected"))
        failedControls.push("process");
      if (failedControls.length > 0)
        throw new ClaudeCleanupError(failedControls);
    })());
  const onAbort = () => {
    // Observe now; the registered critical cleanup rethrows the same controlled
    // failure to the runner without replacing a cancelled execution result.
    void cleanup().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    if (input.query === undefined)
      unsupported(
        "Low-level Claude execution requires an explicit host transport; production requires process supervision",
      );
    if (Object.keys(input.sdkOptions ?? {}).some((key) => key !== "maxTurns"))
      unsupported("Unsupported internal Claude SDK option");
    const maxTurns = input.sdkOptions?.maxTurns;
    if (
      maxTurns !== undefined &&
      (!Number.isSafeInteger(maxTurns) || maxTurns <= 0)
    ) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "Claude maxTurns must be a positive safe integer",
      );
    }
    const { request, paths } = await abortable(
      validateRunRequest(input.request, context.host),
      signal,
    );
    if (
      request.backend !== "claude" ||
      request.argv.length > 0 ||
      Object.keys(request.backendOptions).length > 0
    )
      unsupported("Claude raw arguments and backend options are not supported");
    if (
      context.host.policy.requiredControls.length > 0 ||
      request.policy.requiredControls.length > 0 ||
      (context.host.policy.enforcedNativeDenyRules.claude?.length ?? 0) > 0
    )
      unsupported(
        "Claude low-level harness cannot qualify native policy controls",
      );
    if (input.runtime !== undefined && input.initialize !== undefined)
      unsupported("Claude runtime owns initialization");
    const pluginTimeoutMs = boundedMilliseconds(
      input.runtime?.pluginTimeoutMs ?? 30_000,
    );
    const executable =
      input.runtime === undefined
        ? undefined
        : resolveExecutable({
            backend: "claude",
            installation: request.installation,
            entry: input.runtime.entry,
            hostNode: input.runtime.hostNode,
          });
    // The pinned SDK classifies only these lowercase JavaScript extensions.
    if (
      executable?.requiresNode &&
      !/\.(?:js|mjs)$/.test(executable.executablePath)
    )
      unsupported("Claude SDK JavaScript entry extension is unsupported");
    const read = (path: string) => readFile(path, { encoding: "utf8", signal });
    const blocks: { type: "text"; text: string }[] = [];
    if (request.prompt.contextFile !== undefined)
      blocks.push({
        type: "text",
        text: await read(request.prompt.contextFile),
      });
    blocks.push({ type: "text", text: await read(request.prompt.requestFile) });
    const append =
      request.prompt.appendSystemPromptFile === undefined
        ? undefined
        : await read(request.prompt.appendSystemPromptFile);
    let outputFormat: Options["outputFormat"];
    if (request.outputSchemaFile !== undefined) {
      const { schema } = await abortable(
        loadJsonSchemaFile(request.outputSchemaFile),
        signal,
      );
      if (
        schema === null ||
        typeof schema !== "object" ||
        Array.isArray(schema)
      )
        unsupported("Claude SDK requires an object JSON schema");
      outputFormat = {
        type: "json_schema",
        schema: schema as Record<string, unknown>,
      };
    }
    const servers = [...context.host.mcpServers, ...(request.mcpServers ?? [])];
    const { mcpServers, grants } = await buildMcpOptions(
      servers,
      context,
      signal,
      input.resolveCredential,
    );
    signal.throwIfAborted();
    const configDir = await mkdtemp(join(context.runDir, "claude-isolated-"));
    context.registerCleanup(
      async () => {
        // Attempt deletion after stream controls, including failed controls.
        // The stream callback still reports its controlled critical failure.
        try {
          await cleanup();
        } finally {
          await rm(configDir, { recursive: true, force: true });
        }
      },
      { critical: true, timeoutMs: CLEANUP_TIMEOUT_MS },
    );
    // LIFO runners must close the stream before deleting its configuration.
    // Register after the directory, but before query can allocate a stream.
    context.registerCleanup(cleanup, {
      critical: true,
      timeoutMs: CLEANUP_TIMEOUT_MS,
    });
    let env: Readonly<Record<string, string | undefined>> =
      buildClaudeRuntimeEnvironment(
        buildRuntimeEnvironment({ host: context.host, configDir }),
      );
    let pluginScope: ReturnType<typeof createProcessSupervisor> | undefined;
    const initialize =
      input.runtime === undefined
        ? input.initialize
        : createClaudeInitializer({
            ...input.runtime.initialization,
            execute: async (command) => {
              signal.throwIfAborted();
              if (
                !executable ||
                command.executable !== request.installation.executablePath ||
                command.cwd !== configDir ||
                !isRuntimeEnvironment(command.env)
              )
                unsupported("Claude plugin runtime is not authorized");
              if (!pluginScope) {
                pluginScope = createProcessSupervisor({
                  context,
                  cwd: configDir,
                  env: command.env,
                });
                scopes.push(pluginScope);
              }
              const child = pluginScope.spawn(
                executable,
                command.args,
                command.signal,
              );
              child.process.stdout.resume();
              child.process.stdin.end();
              const result = await child.wait(pluginTimeoutMs);
              signal.throwIfAborted();
              if (result.code !== 0 || result.signal !== null || result.failed)
                throw new ClaudeInstallationError();
            },
          });
    signal.throwIfAborted();
    if (initialize !== undefined) {
      const initializationContext: ClaudeInitializationContext = Object.freeze({
        runDir: context.runDir,
        configDir,
        executablePath: request.installation.executablePath,
        env,
        signal,
        context: Object.freeze({
          ...context,
          registerCleanup: (
            callback: Parameters<BackendContext["registerCleanup"]>[0],
            options: Parameters<BackendContext["registerCleanup"]>[1],
          ) =>
            context.registerCleanup(
              async () => {
                // Initializer resources (notably WIF) outlive stream shutdown,
                // regardless of the runner's LIFO registration order.
                try {
                  await cleanup();
                } finally {
                  await callback();
                }
              },
              { ...options, timeoutMs: options.timeoutMs + CLEANUP_TIMEOUT_MS },
            ),
        }),
      });
      INITIALIZATION_SOURCES.set(env, initializationContext);
      let initializedEnv;
      try {
        initializedEnv = await initialize(initializationContext);
      } finally {
        INITIALIZATION_SOURCES.delete(env);
      }
      signal.throwIfAborted();
      if (initializedEnv !== undefined) {
        if (
          !isClaudeInitializedEnvironment(
            initializedEnv,
            initializationContext,
          ) ||
          Object.entries(buildClaudeEnvironment(configDir)).some(
            ([name, value]) => initializedEnv[name] !== value,
          ) ||
          Object.keys(initializedEnv).some((name) =>
            /^ACTIONS_ID_TOKEN_/i.test(name),
          )
        )
          unsupported("Claude initializer returned an unsafe environment");
        env = initializedEnv;
      }
    }
    signal.throwIfAborted();
    let spawnClaudeCodeProcess: Options["spawnClaudeCodeProcess"];
    if (executable !== undefined) {
      if (!isRuntimeEnvironment(env))
        unsupported("Claude runtime environment is not authorized");
      // Host abort enters cleanup first; give interrupt its bounded control
      // window before controller.abort/close and direct-child disposal.
      const scope = createProcessSupervisor({
        context: { ...context, signal: new AbortController().signal },
        cwd: paths.cwd,
        env,
      });
      scopes.push(scope);
      const spawn = scope.createSdkSpawn(executable);
      spawnClaudeCodeProcess = (request) => {
        signal.throwIfAborted();
        if (cleanupPromise !== undefined)
          unsupported("Claude runtime has already begun cleanup");
        return spawn(request);
      };
    }
    const held = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const ready = new Promise<boolean>((resolve) => {
      releaseReadiness = resolve;
    });
    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      // query returns before the SDK requests input. Gate the first model turn
      // on required MCP readiness, while keeping streaming input open to result.
      if (!(await ready)) return;
      signal.throwIfAborted();
      yield {
        type: "user",
        session_id: "",
        parent_tool_use_id: null,
        message: { role: "user", content: blocks },
      };
      await held;
    })();
    const options: Options = {
      cwd: paths.cwd,
      pathToClaudeCodeExecutable:
        executable?.executablePath ?? request.installation.executablePath,
      ...(spawnClaudeCodeProcess === undefined
        ? {}
        : {
            spawnClaudeCodeProcess,
            executable: "node" as const,
            executableArgs: [],
          }),
      env,
      settingSources: [],
      strictMcpConfig: true,
      stderr: () => {},
      persistSession: false,
      permissionMode: "default",
      tools: [],
      allowedTools: [],
      canUseTool: async (tool, toolInput) =>
        grants.has(tool)
          ? { behavior: "allow", updatedInput: toolInput }
          : { behavior: "deny", message: "Tool is not host-authorized" },
      mcpServers,
      abortController: controller,
      ...(maxTurns === undefined ? {} : { maxTurns }),
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.resume === undefined ? {} : { resume: request.resume.id }),
      ...(append === undefined
        ? {}
        : { systemPrompt: { type: "preset", preset: "claude_code", append } }),
      ...(outputFormat === undefined ? {} : { outputFormat }),
    };
    signal.throwIfAborted();
    let finishQuery = () => {};
    querySettled = new Promise<void>((resolve) => {
      finishQuery = resolve;
    });
    try {
      stream = input.query({ prompt, options });
    } finally {
      finishQuery();
    }
    // Resource already covered by registered cleanup; handle an abort inside query.
    if (signal.aborted) {
      await cleanup();
      signal.throwIfAborted();
    }
    const required = servers.filter((server) => server.required);
    if (required.length > 0) {
      await waitForRequiredMcp(stream, required, signal, input.mcpReadiness);
    }
    releaseReadiness(true);
    while (true) {
      const next = await abortable(stream.next(), signal);
      if (next.done) break;
      const reduced = reduceClaudeMessage(state, next.value);
      state = reduced.state;
      if (request.captureNativeOutput && input.appendNative !== undefined)
        await abortable(input.appendNative(next.value), signal);
      for (const event of reduced.events) await abortable(emit(event), signal);
      if (state.terminal !== undefined) {
        // Terminal result ends this single-request stream; only now release input.
        releasePrompt();
        break;
      }
    }
    signal.throwIfAborted();
    return finishClaudeReduction(state, maxTurns);
  } catch (error) {
    const cancelled = signal.aborted;
    const code: RunErrorCode = cancelled
      ? "CANCELLED"
      : error instanceof ContractValidationError ||
          error instanceof JsonSchemaError ||
          error instanceof ClaudeInstallationError
        ? error.code
        : "ADAPTER_ERROR";
    return {
      status: cancelled ? "cancelled" : "failure",
      ...(state.sessionId === undefined
        ? {}
        : { session: { backend: "claude", id: state.sessionId } }),
      error: {
        code,
        message: cancelled
          ? "Claude execution was cancelled; descendant exit is unverified"
          : "Claude execution could not complete",
      },
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    // Explicitly finish stream controls on the first terminal (no EOF wait).
    // The runner separately observes failures through registered critical
    // cleanup; do not replace cancelled/partial results with a cleanup throw.
    await cleanup().catch(() => {});
  }
}
