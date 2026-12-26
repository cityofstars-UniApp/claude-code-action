import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";

import {
  ResultServiceError,
  type ResultErrorCode,
  type ResultIssue,
} from "./result-contracts";
import type {
  SubmitResultInput,
  SubmitResultReceipt,
  UpdateResultInput,
  UpdateResultReceipt,
} from "./result-draft";

export const RESULT_MCP_SERVER_ID = "result";
export const SUBMIT_RESULT_TOOL_NAME = "submit_result";
export const UPDATE_RESULT_TOOL_NAME = "update_result";
export const RESULT_TOOL_NAMES = Object.freeze([
  SUBMIT_RESULT_TOOL_NAME,
  UPDATE_RESULT_TOOL_NAME,
] as const);
export function qualifiedResultToolName(
  serverId: string,
  toolName: string,
): string {
  return `mcp__${serverId}__${toolName}`;
}
export function qualifiedResultToolNames(
  serverId: string,
  toolNames: readonly string[] = RESULT_TOOL_NAMES,
): readonly string[] {
  return Object.freeze(
    toolNames.map((toolName) => qualifiedResultToolName(serverId, toolName)),
  );
}
export const DEFAULT_MAX_JSONRPC_FRAME_BYTES = 2 * 1024 * 1024;

export interface ResultDraftLike {
  submitResult(input: SubmitResultInput): SubmitResultReceipt;
  updateResult(input: UpdateResultInput): UpdateResultReceipt;
}

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcSuccess {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
}

export interface JsonRpcFailure {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export interface ResultToolError {
  readonly ok: false;
  readonly error: {
    readonly code: ResultErrorCode;
    readonly message: string;
    readonly issues: readonly ResultIssue[];
  };
}

export interface ResultToolSuccess {
  readonly ok: true;
  readonly receipt: SubmitResultReceipt | UpdateResultReceipt;
}

export type ResultJsonRpcHandlerResult = JsonRpcResponse | undefined;

export type ResultMcpBackend = "codex" | "claude" | "codebuddy";

export interface ResultCallerAuthorizationContext {
  readonly trustedMainConnection: boolean;
  readonly turnId?: string;
  readonly epoch?: number;
}

export type ResultCallerAuthorizer = (
  request: JsonRpcRequest,
  context: ResultCallerAuthorizationContext,
) => boolean;

export const UNTRUSTED_RESULT_CALLER_CONTEXT: ResultCallerAuthorizationContext =
  Object.freeze({ trustedMainConnection: false });

function callerThreadSource(request: JsonRpcRequest): string | undefined {
  if (!isRecord(request.params)) return undefined;
  if (!isRecord(request.params._meta)) return undefined;
  const codexMetadata = request.params._meta["x-codex-turn-metadata"];
  if (!isRecord(codexMetadata)) return undefined;
  return typeof codexMetadata.thread_source === "string"
    ? codexMetadata.thread_source
    : undefined;
}

/** v2 authority is only the Host-issued trusted connection lease. */
export function allowTrustedMainResultCaller(
  _request: JsonRpcRequest,
  context: ResultCallerAuthorizationContext,
): boolean {
  return context.trustedMainConnection;
}

/**
 * Temporary v1 compatibility: the legacy Codex flow still enables native
 * subagents, so its main-turn metadata filter remains until the slice 10
 * production cutover.
 */
export function allowLegacyCodexMainResultCaller(
  request: JsonRpcRequest,
  context: ResultCallerAuthorizationContext,
): boolean {
  return (
    context.trustedMainConnection && callerThreadSource(request) === "user"
  );
}

/** Temporary v1 compatibility for backends whose subagents are filtered. */
export function allowLegacyNativeSubagentFilteredResultCaller(
  _request: JsonRpcRequest,
  context: ResultCallerAuthorizationContext,
): boolean {
  return context.trustedMainConnection;
}

/** @deprecated Legacy v1 alias retained until the slice 10 cutover. */
export const allowCodexMainResultCaller = allowLegacyCodexMainResultCaller;

/** @deprecated Legacy v1 alias retained until the slice 10 cutover. */
export const allowNativeSubagentFilteredResultCaller =
  allowLegacyNativeSubagentFilteredResultCaller;

export function createResultCallerAuthorizer(
  backend: ResultMcpBackend,
): ResultCallerAuthorizer {
  return backend === "codex"
    ? allowLegacyCodexMainResultCaller
    : allowLegacyNativeSubagentFilteredResultCaller;
}

export interface ResultToolCallAuditEvent {
  readonly toolName: string;
  readonly requestId?: string;
  readonly resultId?: string;
  readonly operation?: string;
  readonly state?: "accepted" | "replaced" | "withdrawn";
  readonly revision?: number;
  readonly errorCode?: ResultErrorCode;
  readonly issueCount: number;
}

export type ResultToolCallAuditHook = (event: ResultToolCallAuditEvent) => void;

export interface ResultJsonRpcHandlerOptions {
  readonly authorize?: ResultCallerAuthorizer;
  /** Full-mode Host transcript, including arguments and result bodies. */
  readonly observe?: (source: string, data: unknown) => void;
  /** Host-only control-plane observer. Never receives tool arguments or items. */
  readonly onToolCall?: ResultToolCallAuditHook;
}

export class ResultJsonRpcHandler {
  readonly #draft: ResultDraftLike;
  readonly #authorize: ResultCallerAuthorizer;
  readonly #observe: ResultJsonRpcHandlerOptions["observe"];
  readonly #onToolCall: ResultToolCallAuditHook | undefined;

  constructor(
    draft: ResultDraftLike,
    options: ResultJsonRpcHandlerOptions = {},
  ) {
    this.#draft = draft;
    this.#authorize = options.authorize ?? (() => false);
    if (options.observe)
      this.#observe = (source, data) => {
        try {
          options.observe?.(source, data);
        } catch {
          /* Transcript failures cannot interrupt RPC. */
        }
      };
    this.#onToolCall = options.onToolCall;
  }

  async handle(
    request: unknown,
    context: ResultCallerAuthorizationContext = UNTRUSTED_RESULT_CALLER_CONTEXT,
  ): Promise<ResultJsonRpcHandlerResult> {
    this.#observe?.("mcp.request", request);
    const response = await this.#respond(request, context);
    this.#observe?.("mcp.response", response ?? null);
    return response;
  }
  async #respond(
    request: unknown,
    context: ResultCallerAuthorizationContext,
  ): Promise<ResultJsonRpcHandlerResult> {
    if (!isJsonRpcRequest(request)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }
    const notification = !Object.hasOwn(request, "id");
    const id = request.id ?? null;
    if (
      request.method === "tools/call" &&
      (!context.trustedMainConnection || !this.#authorize(request, context))
    ) {
      const forbidden = new ResultServiceError(
        "forbidden",
        "This caller may not mutate the host result draft.",
      );
      this.#auditRequestError(request, forbidden);
      if (notification) return undefined;
      return {
        jsonrpc: "2.0",
        id,
        result: toolError(forbidden),
      };
    }
    let result: unknown;
    try {
      result = await this.#dispatch(request.method, request.params);
    } catch (error) {
      if (notification) return undefined;
      if (error instanceof JsonRpcMethodError) {
        return jsonRpcError(id, error.code, error.message);
      }
      return jsonRpcError(id, -32603, "Internal error");
    }
    if (notification) return undefined;
    return { jsonrpc: "2.0", id, result };
  }

  async #dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "result-broker", version: "1.0.0" },
        };
      case "notifications/initialized":
      case "notifications/cancelled":
        return undefined;
      case "ping":
        return {};
      case "tools/list":
        return { tools: resultToolDefinitions() };
      case "tools/call":
        return this.#callTool(params);
      default:
        throw new JsonRpcMethodError(-32601, "Method not found");
    }
  }

  #callTool(params: unknown): unknown {
    if (!isRecord(params) || typeof params.name !== "string") {
      throw new JsonRpcMethodError(-32602, "Invalid tools/call params");
    }
    const args = params.arguments ?? {};
    if (!isRecord(args)) {
      throw new JsonRpcMethodError(-32602, "Tool arguments must be an object");
    }

    const auditBase = {
      toolName: params.name,
      requestId: auditText(args.requestId),
      resultId: auditText(args.resultId),
      operation: auditText(args.operation),
    };
    try {
      let receipt: SubmitResultReceipt | UpdateResultReceipt;
      switch (params.name) {
        case SUBMIT_RESULT_TOOL_NAME:
          receipt = this.#draft.submitResult({
            requestId: args.requestId,
            item: args.item,
          });
          break;
        case UPDATE_RESULT_TOOL_NAME:
          receipt = this.#draft.updateResult({
            requestId: args.requestId,
            resultId: args.resultId,
            operation: args.operation,
            ...(Object.hasOwn(args, "item") ? { item: args.item } : {}),
          });
          break;
        default: {
          const error = new ResultServiceError(
            "forbidden",
            `Tool '${params.name}' is not exposed by the result broker.`,
          );
          this.#emitToolAudit({
            ...auditBase,
            errorCode: error.code,
            issueCount: error.issues.length,
          });
          return toolError(error);
        }
      }
      this.#emitToolAudit({
        ...auditBase,
        state: receipt.state,
        revision: receipt.revision,
        issueCount: 0,
      });
      return toolSuccess(receipt);
    } catch (error) {
      const normalized = normalizeToolError(error);
      this.#emitToolAudit({
        ...auditBase,
        errorCode: normalized.code,
        issueCount: normalized.issues.length,
      });
      return toolError(normalized);
    }
  }

  #auditRequestError(request: JsonRpcRequest, error: ResultServiceError): void {
    const params = isRecord(request.params) ? request.params : undefined;
    const args =
      params !== undefined && isRecord(params.arguments)
        ? params.arguments
        : undefined;
    this.#emitToolAudit({
      toolName:
        params !== undefined && typeof params.name === "string"
          ? params.name
          : "unknown",
      requestId: auditText(args?.requestId),
      resultId: auditText(args?.resultId),
      operation: auditText(args?.operation),
      errorCode: error.code,
      issueCount: error.issues.length,
    });
  }

  #emitToolAudit(event: ResultToolCallAuditEvent): void {
    if (this.#onToolCall === undefined) return;
    try {
      this.#onToolCall(Object.freeze({ ...event }));
    } catch {
      // Diagnostics must never change the result operation.
    }
  }
}

export function resultToolDefinitions(): readonly unknown[] {
  return Object.freeze([
    Object.freeze({
      name: SUBMIT_RESULT_TOOL_NAME,
      description:
        "Submit one validated result item. Retrying with the same requestId and body returns the original receipt.",
      inputSchema: Object.freeze({
        type: "object",
        additionalProperties: false,
        required: ["requestId", "item"],
        properties: Object.freeze({
          requestId: Object.freeze({ type: "string", minLength: 1 }),
          item: Object.freeze({ type: "object", additionalProperties: true }),
        }),
      }),
    }),
    Object.freeze({
      name: UPDATE_RESULT_TOOL_NAME,
      description:
        "Replace or withdraw one previously submitted result by resultId. Replace requires the complete new item.",
      inputSchema: Object.freeze({
        type: "object",
        additionalProperties: false,
        required: ["requestId", "resultId", "operation"],
        properties: Object.freeze({
          requestId: Object.freeze({ type: "string", minLength: 1 }),
          resultId: Object.freeze({ type: "string", minLength: 1 }),
          operation: Object.freeze({ enum: ["replace", "withdraw"] }),
          item: Object.freeze({ type: "object", additionalProperties: true }),
        }),
      }),
    }),
  ]);
}

export async function handleJsonRpcLine(
  handler: ResultJsonRpcHandler,
  line: string,
  context: ResultCallerAuthorizationContext = UNTRUSTED_RESULT_CALLER_CONTEXT,
): Promise<string | undefined> {
  if (line.trim() === "") return undefined;
  let request: unknown;
  try {
    request = JSON.parse(line) as unknown;
  } catch {
    return JSON.stringify(jsonRpcError(null, -32700, "Parse error"));
  }
  const response = await handler.handle(request, context);
  return response === undefined ? undefined : JSON.stringify(response);
}

export interface ResultTrustedConnectionLease {
  readonly turnId: string;
  readonly epoch: number;
}

interface TrustedResultConnection {
  readonly socket: Socket;
  readonly lease: ResultTrustedConnectionLease;
}

export interface ResultUnixSocketBrokerOptions {
  readonly socketPath: string;
  readonly handler: ResultJsonRpcHandler;
  readonly maxFrameBytes?: number;
}

export class ResultUnixSocketBroker {
  readonly socketPath: string;
  readonly #handler: ResultJsonRpcHandler;
  readonly #maxFrameBytes: number;
  #trustedWindow: ResultTrustedConnectionLease | undefined;
  #trustedConnection: TrustedResultConnection | undefined;
  #nextEpoch = 0;
  #idleWaiters: Array<() => void> = [];
  readonly #server: Server;
  readonly #connections = new Set<Socket>();
  #identity: { readonly dev: number; readonly ino: number } | undefined;
  #started = false;
  #startPromise: Promise<void> | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(options: ResultUnixSocketBrokerOptions) {
    assertUnixSocketPath(options.socketPath);
    if (
      options.maxFrameBytes !== undefined &&
      (!Number.isSafeInteger(options.maxFrameBytes) ||
        options.maxFrameBytes <= 0)
    ) {
      throw new ResultServiceError(
        "invalid-request",
        "maxFrameBytes must be a positive safe integer.",
      );
    }
    this.socketPath = options.socketPath;
    this.#handler = options.handler;
    this.#maxFrameBytes =
      options.maxFrameBytes ?? DEFAULT_MAX_JSONRPC_FRAME_BYTES;
    this.#server = createServer((socket) => {
      const lease = this.#trustedWindow;
      if (lease === undefined || this.#trustedConnection !== undefined) {
        socket.destroy();
        return;
      }

      const trusted: TrustedResultConnection = { socket, lease };
      this.#trustedWindow = undefined;
      this.#trustedConnection = trusted;
      this.#connections.add(socket);
      socket.once("close", () => {
        this.#connections.delete(socket);
        if (this.#trustedConnection === trusted) {
          this.#trustedConnection = undefined;
          this.#resolveIdleWaiters();
        }
      });
      attachJsonRpcSocket(socket, this.#handler, this.#maxFrameBytes, () =>
        this.#authorizationContext(socket, lease),
      );
    });
  }

  /**
   * Opens exactly one host-owned connection slot for the next managed turn.
   * Calling this method does not cross the Unix socket boundary.
   */
  openTrustedConnectionWindow(turnId: string): ResultTrustedConnectionLease {
    if (!this.#started) {
      throw new ResultServiceError(
        "request-conflict",
        "The result broker must be listening before opening a trusted window.",
      );
    }
    const normalizedTurnId = turnId.trim();
    if (normalizedTurnId === "" || normalizedTurnId.includes("\0")) {
      throw new ResultServiceError(
        "invalid-request",
        "turnId must be a non-empty trusted turn identifier.",
      );
    }
    if (this.#trustedConnection !== undefined) {
      throw new ResultServiceError(
        "request-conflict",
        "The previous trusted result connection is still active.",
      );
    }

    this.#nextEpoch += 1;
    const lease = Object.freeze({
      turnId: normalizedTurnId,
      epoch: this.#nextEpoch,
    });
    this.#trustedWindow = lease;
    return lease;
  }

  async waitForIdle(timeoutMs = 2_000): Promise<boolean> {
    if (this.#trustedConnection === undefined) return true;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (idle: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = this.#idleWaiters.indexOf(onIdle);
        if (index >= 0) this.#idleWaiters.splice(index, 1);
        resolve(idle);
      };
      const onIdle = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.#idleWaiters.push(onIdle);
    });
  }

  start(): Promise<void> {
    if (this.#started) return this.#startPromise ?? Promise.resolve();
    if (this.#startPromise !== undefined) return this.#startPromise;
    this.#startPromise = this.#listen();
    return this.#startPromise;
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closePromise = (async () => {
      this.#trustedWindow = undefined;
      this.#trustedConnection = undefined;
      for (const connection of this.#connections) connection.destroy();
      this.#connections.clear();
      this.#resolveIdleWaiters();
      if (this.#started) {
        await new Promise<void>((resolve) =>
          this.#server.close(() => resolve()),
        );
      }
      await this.#removeOwnedSocket();
      this.#started = false;
    })();
    return this.#closePromise;
  }

  #resolveIdleWaiters(): void {
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }
  #authorizationContext(
    socket: Socket,
    lease: ResultTrustedConnectionLease,
  ): ResultCallerAuthorizationContext {
    const current = this.#trustedConnection;
    return {
      trustedMainConnection:
        current?.socket === socket &&
        current.lease.epoch === lease.epoch &&
        !socket.destroyed,
      turnId: lease.turnId,
      epoch: lease.epoch,
    };
  }
  async #listen(): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          this.#server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          this.#server.off("error", onError);
          resolve();
        };
        this.#server.once("error", onError);
        this.#server.once("listening", onListening);
        this.#server.listen(this.socketPath);
      });
      await chmod(this.socketPath, 0o600);
      const stats = await lstat(this.socketPath);
      this.#identity = { dev: stats.dev, ino: stats.ino };
      this.#started = true;
    } catch (error) {
      this.#server.close();
      throw new ResultServiceError(
        "internal-error",
        "The result broker could not listen on its Unix socket.",
        [],
        { cause: error },
      );
    }
  }

  async #removeOwnedSocket(): Promise<void> {
    if (this.#identity === undefined) return;
    try {
      const stats = await lstat(this.socketPath);
      if (
        stats.isSocket() &&
        stats.dev === this.#identity.dev &&
        stats.ino === this.#identity.ino
      ) {
        await unlink(this.socketPath);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    } finally {
      this.#identity = undefined;
    }
  }
}
class JsonRpcMethodError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "JsonRpcMethodError";
    this.code = code;
  }
}

function attachJsonRpcSocket(
  socket: Socket,
  handler: ResultJsonRpcHandler,
  maxFrameBytes: number,
  authorizationContext: () => ResultCallerAuthorizationContext,
): void {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let queue = Promise.resolve();
  let frameRejected = false;

  const enqueueLine = (line: string): void => {
    if (line.trim() === "") return;
    queue = queue
      .then(async () => {
        const response = await handleJsonRpcLine(
          handler,
          line,
          authorizationContext(),
        );
        if (response !== undefined && !socket.destroyed) {
          socket.write(`${response}\n`);
        }
      })
      .catch(() => {
        if (!socket.destroyed) {
          socket.end(
            `${JSON.stringify(jsonRpcError(null, -32603, "Internal error"))}\n`,
          );
        }
      });
  };

  const rejectFrame = (): void => {
    if (frameRejected) return;
    frameRejected = true;
    pending = "";
    queue = queue.then(() => {
      if (!socket.destroyed) {
        socket.end(
          `${JSON.stringify(
            jsonRpcError(
              null,
              -32600,
              `JSON-RPC frame exceeds ${maxFrameBytes} bytes`,
            ),
          )}\n`,
        );
      }
    });
  };

  socket.on("data", (chunk: Buffer) => {
    if (frameRejected) return;
    pending += decoder.write(chunk);

    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/, "");
      pending = pending.slice(newline + 1);
      if (utf8Bytes(line) > maxFrameBytes) {
        rejectFrame();
        return;
      }
      enqueueLine(line);
      newline = pending.indexOf("\n");
    }
    if (utf8Bytes(pending) > maxFrameBytes) rejectFrame();
  });

  socket.on("end", () => {
    if (frameRejected) return;
    pending += decoder.end();
    if (utf8Bytes(pending) > maxFrameBytes) {
      rejectFrame();
      return;
    }
    if (pending.trim() !== "") enqueueLine(pending);
    void queue.then(() => socket.end());
  });

  socket.on("error", () => {
    // The client can reconnect while the host-owned draft remains in memory.
  });
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!isRecord(value) || value.jsonrpc !== "2.0") return false;
  if (typeof value.method !== "string") return false;
  if (!Object.hasOwn(value, "id")) return true;
  return (
    value.id === null ||
    typeof value.id === "string" ||
    typeof value.id === "number"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
): JsonRpcFailure {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolSuccess(
  receipt: SubmitResultReceipt | UpdateResultReceipt,
): object {
  const body: ResultToolSuccess = { ok: true, receipt };
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
    isError: false,
  };
}

function toolError(error: ResultServiceError): object {
  const body: ResultToolError = {
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      issues: error.issues,
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
    isError: true,
  };
}

function normalizeToolError(error: unknown): ResultServiceError {
  if (error instanceof ResultServiceError) return error;
  return new ResultServiceError(
    "internal-error",
    "The result operation failed.",
    [],
    { cause: error },
  );
}

function assertUnixSocketPath(socketPath: string): void {
  if (process.platform === "win32") {
    throw new ResultServiceError(
      "invalid-request",
      "The result broker requires a Unix-domain socket path.",
    );
  }
  if (
    typeof socketPath !== "string" ||
    socketPath === "" ||
    socketPath.includes("\0") ||
    !isAbsolute(socketPath)
  ) {
    throw new ResultServiceError(
      "invalid-request",
      "socketPath must be a valid absolute Unix socket path.",
    );
  }
}

function auditText(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value;
}
function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}
