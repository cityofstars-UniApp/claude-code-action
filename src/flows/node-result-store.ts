import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { canonicalWorkflowPlanJson } from "./workflow-plan";
import {
  NODE_META_FILE_NAME,
  NODE_META_MAX_BYTES,
  NODE_OUTPUT_MAX_BYTES,
  NODE_OUTPUT_TOTAL_MAX_BYTES,
  NODE_TERMINAL_STATUSES,
  nodeIdSchema,
  outputNameSchema,
  parseNodeMeta,
  type NodeActivation,
  type NodeAttemptKind,
  type NodeAttemptRecord,
  type NodeAttemptStatus,
  type NodeDiagnostics,
  type NodeErrorRecord,
  type NodeMeta,
  type NodeMetaErrorCode,
  type NodeOutputRecord,
  type NodeType,
} from "./node-meta";

export const NODE_STATE_DIRECTORY = "state" as const;
export const NODE_NODES_DIRECTORY = "nodes" as const;
export const NODE_TERMINAL_MODE = 0o400;
export const NODE_META_MODE = 0o600;
export const NODE_DIRECTORY_MODE = 0o700;

export interface NodeResultStoreHooks {
  beforeWrite?(path: string, contents: string | Buffer): void | Promise<void>;
  beforeChmod?(path: string, mode: number): void | Promise<void>;
  beforeRename?(temporary: string, destination: string): void | Promise<void>;
  afterMetaRename?(path: string): void | Promise<void>;
  onWarning?(message: string): void;
}

export interface NodeResultStoreOptions {
  readonly runRoot: string;
  readonly workflowRunId: string;
  readonly workflowId: string;
  readonly workflowVersion: number;
  /** Host-only deterministic fault-injection hooks; never supplied by callers. */
  readonly hooks?: NodeResultStoreHooks;
}

export interface CreateNodeInput {
  readonly nodeId: string;
  readonly nodeType: NodeType;
  readonly dependencies?: readonly string[];
}

export interface StartAttemptInput {
  readonly kind: NodeAttemptKind;
  readonly backend?: "codex" | "claude" | "codebuddy" | "fake" | null;
  readonly sessionId?: string | null;
}

export interface FinishAttemptInput {
  readonly status: Exclude<NodeAttemptStatus, "running">;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly errorCode?: string | null;
  readonly durationMs?: number;
  readonly diagnostics?: NodeDiagnostics;
  readonly error?: NodeErrorRecord;
}

export interface NodeOutputInput {
  readonly name: string;
  readonly contract: string;
  readonly canonical: boolean;
  readonly derivedFrom?: string;
  readonly value: unknown;
}

export interface FinalizeSucceededInput {
  readonly outputs: readonly NodeOutputInput[];
  readonly durationMs?: number;
  /** When supplied, finalization must still target this current attempt. */
  readonly attemptIndex?: number;
  /** Host cancellation is observed through the pre-commit finalize stages. */
  readonly signal?: AbortSignal;
}

export interface NodeFailureInput {
  readonly error: NodeErrorRecord;
  readonly durationMs?: number;
  /** Host-owned activation evidence, including evaluated errors. */
  readonly activation?: NodeActivation;
}

export interface NodeOutputRef<T = unknown> {
  readonly name: string;
  readonly contract: string;
  readonly canonical: boolean;
  readonly derivedFrom?: string;
  readonly digest: string;
  readonly bytes: number;
  readonly producedByAttempt: number;
  readonly value?: T;
}

export type NodeResult<T = unknown> =
  | {
      readonly status: "pending" | "ready" | "running" | "skipped";
      readonly meta: NodeMeta;
      readonly outputs: Readonly<Record<string, never>>;
    }
  | {
      readonly status: "failed" | "cancelled";
      readonly meta: NodeMeta;
      readonly outputs: Readonly<Record<string, never>>;
      readonly error: NodeErrorRecord;
    }
  | {
      readonly status: "succeeded";
      readonly meta: NodeMeta;
      readonly canonical: NodeOutputRef<T>;
      readonly outputs: Readonly<Record<string, NodeOutputRef<unknown>>>;
      readOutput<R = unknown>(name: string): Promise<R>;
      readCanonical(): Promise<T>;
    };

export class NodeResultStoreError extends Error {
  readonly code: NodeMetaErrorCode;

  constructor(
    code: NodeMetaErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "NodeResultStoreError";
    this.code = code;
  }
}

function storeError(
  code: NodeMetaErrorCode,
  message: string,
  options?: ErrorOptions,
): never {
  throw new NodeResultStoreError(code, message, options);
}

function now(): string {
  return new Date().toISOString();
}

function elapsedMs(startedAt: string, finishedAt: string): number {
  return Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
}

function sha256(bytes: Buffer | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function safeNodeId(nodeId: string): string {
  const parsed = nodeIdSchema.safeParse(nodeId);
  if (!parsed.success)
    storeError("STORE_PATH_INVALID", `Invalid node id ${nodeId}`);
  return parsed.data;
}

function safeOutputName(name: string): string {
  const parsed = outputNameSchema.safeParse(name);
  if (!parsed.success)
    storeError("STORE_OUTPUT_INVALID", `Invalid output name ${name}`);
  return parsed.data;
}

async function assertRealDirectory(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      storeError(
        "STORE_PATH_INVALID",
        "Node state path must be a real directory",
      );
    }
    const canonical = resolve(await realpath(path));
    const expected = resolve(path);
    const samePath =
      process.platform === "win32"
        ? canonical.toLowerCase() === expected.toLowerCase()
        : canonical === expected;
    if (!samePath) {
      storeError(
        "STORE_PATH_INVALID",
        "Node state path must not traverse a symlink",
      );
    }
    return canonical;
  } catch (error) {
    if (error instanceof NodeResultStoreError) throw error;
    storeError("STORE_IO", "Node state directory could not be read", {
      cause: error,
    });
  }
}

async function ensureSafeDirectoryPath(path: string): Promise<string> {
  const target = resolve(path);
  const missing: string[] = [];
  let current = target;
  while (true) {
    try {
      await assertRealDirectory(current);
      break;
    } catch (error) {
      if (
        !(error instanceof NodeResultStoreError) ||
        error.code !== "STORE_IO"
      ) {
        throw error;
      }
      try {
        await lstat(current);
        throw error;
      } catch (inspectionError) {
        if (inspectionError instanceof NodeResultStoreError)
          throw inspectionError;
        if ((inspectionError as NodeJS.ErrnoException).code !== "ENOENT") {
          storeError(
            "STORE_IO",
            "Node directory ancestor could not be inspected",
            {
              cause: inspectionError,
            },
          );
        }
      }
      const parent = dirname(current);
      if (parent === current) {
        storeError(
          "STORE_PATH_INVALID",
          "Node directory path has no valid ancestor",
        );
      }
      missing.unshift(current);
      current = parent;
    }
  }
  for (const segment of missing) {
    try {
      await mkdir(segment, { mode: NODE_DIRECTORY_MODE });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        storeError("STORE_IO", "Node directory could not be created", {
          cause: error,
        });
      }
    }
    await assertRealDirectory(segment);
  }
  return target;
}
async function readRegularFile(
  path: string,
  maximumBytes: number,
): Promise<Buffer> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    storeError("META_OUTPUT_MISSING", "Node state file is missing", {
      cause: error,
    });
  }
  if (info.isSymbolicLink())
    storeError(
      "META_OUTPUT_SYMLINK_REJECTED",
      "Node state file must not be a symlink",
    );
  if (!info.isFile())
    storeError(
      "META_OUTPUT_NOT_REGULAR",
      "Node state path must be a regular file",
    );
  if (info.size > maximumBytes)
    storeError(
      "META_OUTPUT_TOO_LARGE",
      "Node state file exceeds its byte limit",
    );
  try {
    return await readFile(path);
  } catch (error) {
    storeError("STORE_IO", "Node state file could not be read", {
      cause: error,
    });
  }
}

async function stageTemporaryFile(
  path: string,
  contents: string | Buffer,
  mode: number,
  hooks?: NodeResultStoreHooks,
): Promise<string> {
  const parent = resolve(path, "..");
  await assertRealDirectory(parent);
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    await hooks?.beforeWrite?.(temporary, contents);
    await writeFile(temporary, contents, { flag: "wx", mode });
    await hooks?.beforeChmod?.(temporary, mode);
    await chmod(temporary, mode);
    return temporary;
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    if (error instanceof NodeResultStoreError) throw error;
    storeError("STORE_IO", "Node state temporary file could not be prepared", {
      cause: error,
    });
  }
}

async function commitTemporaryFile(
  temporary: string,
  destination: string,
  hooks?: NodeResultStoreHooks,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await hooks?.beforeRename?.(temporary, destination);
    signal?.throwIfAborted();
    await rename(temporary, destination);
  } catch (error) {
    if (error instanceof NodeResultStoreError) throw error;
    if (signal?.aborted) throw signal.reason;
    storeError("STORE_IO", "Node state file could not be committed", {
      cause: error,
    });
  }
}

async function atomicWrite(
  path: string,
  contents: string | Buffer,
  mode: number,
  hooks?: NodeResultStoreHooks,
): Promise<void> {
  const temporary = await stageTemporaryFile(path, contents, mode, hooks);
  try {
    await commitTemporaryFile(temporary, path, hooks);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
function executionDuration(
  attempts: readonly NodeAttemptRecord[],
): number | null {
  if (attempts.some((attempt) => attempt.status === "running")) return null;
  if (attempts.length === 0) return null;
  return attempts.reduce(
    (total, attempt) => total + (attempt.durationMs ?? 0),
    0,
  );
}

function finishAttemptRecord(
  attempt: NodeAttemptRecord,
  input: FinishAttemptInput,
  finishedAt: string,
): NodeAttemptRecord {
  return {
    ...attempt,
    status: input.status,
    finishedAt,
    durationMs: input.durationMs ?? elapsedMs(attempt.startedAt, finishedAt),
    exitCode: input.exitCode ?? null,
    signal: input.signal ?? null,
    errorCode: input.errorCode ?? null,
    ...(input.diagnostics === undefined
      ? {}
      : { diagnostics: input.diagnostics }),
  };
}

function outputRefs(
  meta: NodeMeta,
): Readonly<Record<string, NodeOutputRef<unknown>>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(meta.outputs).map(([name, output]) => [
        name,
        Object.freeze({
          name,
          contract: output.contract,
          canonical: output.canonical,
          ...(output.derivedFrom === undefined
            ? {}
            : { derivedFrom: output.derivedFrom }),
          digest: output.digest,
          bytes: output.bytes,
          producedByAttempt: output.producedByAttempt,
        }),
      ]),
    ),
  );
}

function registeredOutput(
  meta: NodeMeta,
  name: string,
): NodeOutputRecord | undefined {
  return Object.hasOwn(meta.outputs, name) ? meta.outputs[name] : undefined;
}

function canonicalOutputName(meta: NodeMeta): string {
  const names = Object.entries(meta.outputs)
    .filter(([, output]) => output.canonical)
    .map(([name]) => name);
  if (names.length !== 1)
    storeError(
      "META_CANONICAL_COUNT",
      "A succeeded node must have exactly one canonical output",
    );
  return names[0]!;
}

export class NodeResultStore {
  readonly runRoot: string;
  readonly workflowRunId: string;
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly #hooks: NodeResultStoreHooks | undefined;
  readonly #nodeMutationQueues = new Map<string, Promise<void>>();

  constructor(options: NodeResultStoreOptions) {
    if (!isAbsolute(options.runRoot) || options.runRoot.includes("\0")) {
      storeError("STORE_PATH_INVALID", "runRoot must be an absolute path");
    }
    if (
      !Number.isSafeInteger(options.workflowVersion) ||
      options.workflowVersion <= 0
    ) {
      storeError(
        "STORE_STATE_INVALID",
        "workflowVersion must be a positive safe integer",
      );
    }
    this.runRoot = resolve(options.runRoot);
    this.workflowRunId = options.workflowRunId;
    this.workflowId = options.workflowId;
    this.workflowVersion = options.workflowVersion;
    this.#hooks = options.hooks;
  }

  private async assertNodeDirectory(nodeId: string): Promise<string> {
    return await assertRealDirectory(this.nodeDirectory(nodeId));
  }

  private async withNodeMutation<T>(
    nodeId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = safeNodeId(nodeId);
    const previous = this.#nodeMutationQueues.get(key) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.catch(() => {}).then(() => gate);
    this.#nodeMutationQueues.set(key, queued);
    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (this.#nodeMutationQueues.get(key) === queued) {
        this.#nodeMutationQueues.delete(key);
      }
    }
  }

  nodeDirectory(nodeId: string): string {
    return join(
      this.runRoot,
      NODE_STATE_DIRECTORY,
      NODE_NODES_DIRECTORY,
      safeNodeId(nodeId),
    );
  }

  outputPath(nodeId: string, outputName: string): string {
    return join(
      this.nodeDirectory(nodeId),
      `${safeOutputName(outputName)}.json`,
    );
  }

  metaPath(nodeId: string): string {
    return join(this.nodeDirectory(nodeId), NODE_META_FILE_NAME);
  }

  async createNode(input: CreateNodeInput): Promise<NodeMeta> {
    const nodeId = safeNodeId(input.nodeId);
    const directory = this.nodeDirectory(nodeId);
    const nodesRoot = join(
      this.runRoot,
      NODE_STATE_DIRECTORY,
      NODE_NODES_DIRECTORY,
    );
    const timestamp = now();
    const meta = {
      format: "node-meta@1",
      workflowRunId: this.workflowRunId,
      workflowId: this.workflowId,
      workflowVersion: this.workflowVersion,
      nodeId,
      nodeType: input.nodeType,
      revision: 1,
      status: "pending",
      dependencies: Object.freeze([...(input.dependencies ?? [])]),
      activation: {
        evaluated: false,
        result: null,
        evaluatedAt: null,
        reason: null,
        conditionDigest: null,
      },
      enteredAt: timestamp,
      readyAt: null,
      startedAt: null,
      finishedAt: null,
      updatedAt: timestamp,
      timing: { totalMs: null, executionMs: null },
      outputs: {},
      error: null,
      currentAttempt: 0,
      attempts: [],
    };
    const parsed = parseNodeMeta(meta);
    const bytes = Buffer.from(JSON.stringify(parsed), "utf8");
    if (bytes.byteLength > NODE_META_MAX_BYTES) {
      storeError("META_TOO_LARGE", "meta.json exceeds the 256 KiB limit");
    }
    await ensureSafeDirectoryPath(nodesRoot);
    try {
      await mkdir(directory, { mode: NODE_DIRECTORY_MODE });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        storeError(
          "STORE_EXISTS",
          `Node directory already exists for ${nodeId}`,
        );
      }
      storeError(
        "STORE_IO",
        "Node directory could not be created exclusively",
        {
          cause: error,
        },
      );
    }
    try {
      await atomicWrite(
        this.metaPath(nodeId),
        bytes,
        NODE_META_MODE,
        this.#hooks,
      );
      return parsed;
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
  async readMeta(nodeId: string): Promise<NodeMeta> {
    const directory = await this.assertNodeDirectory(nodeId);
    const path = join(directory, NODE_META_FILE_NAME);
    const bytes = await readRegularFile(path, NODE_META_MAX_BYTES);
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8")) as unknown;
    } catch (error) {
      storeError("META_SCHEMA_INVALID", "meta.json is not valid JSON", {
        cause: error,
      });
    }
    const meta = parseNodeMeta(value, path);
    if (meta.nodeId !== nodeId)
      storeError(
        "META_SCHEMA_INVALID",
        "meta.json nodeId does not match its directory",
      );
    return meta;
  }

  async markReady(
    nodeId: string,
    activation: NodeActivation,
  ): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      if (meta.status !== "pending")
        storeError(
          "STORE_TRANSITION_INVALID",
          "Only pending nodes can become ready",
        );
      return await this.writeMeta(nodeId, {
        ...meta,
        status: "ready",
        activation,
        readyAt: now(),
      });
    });
  }

  async skip(nodeId: string, activation?: NodeActivation): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      if (meta.status !== "pending")
        storeError(
          "STORE_TRANSITION_INVALID",
          "Only pending nodes can be skipped",
        );
      const finishedAt = now();
      const resolvedActivation = activation ?? {
        evaluated: true,
        result: false,
        evaluatedAt: finishedAt,
        reason: "when",
        conditionDigest: null,
      };
      return await this.writeMeta(nodeId, {
        ...meta,
        status: "skipped",
        activation: resolvedActivation,
        readyAt: null,
        startedAt: null,
        finishedAt,
        timing: {
          totalMs: elapsedMs(meta.enteredAt, finishedAt),
          executionMs: null,
        },
        outputs: {},
        error: null,
        currentAttempt: 0,
        attempts: [],
      });
    });
  }

  async beginAttempt(
    nodeId: string,
    input: StartAttemptInput,
  ): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      const retrying = meta.status === "failed" || meta.status === "cancelled";
      const hasAttempts = meta.attempts.length > 0;
      if (meta.status !== "ready" && !retrying)
        storeError(
          "STORE_ATTEMPT_INVALID",
          "Attempts require a ready or retryable failed/cancelled node",
        );
      if (retrying && !hasAttempts)
        storeError(
          "STORE_ATTEMPT_INVALID",
          "Zero-attempt failed/cancelled nodes must use prepareRetry first",
        );
      if (input.kind === "initial" && meta.status !== "ready")
        storeError(
          "STORE_ATTEMPT_INVALID",
          "Initial attempts require a ready node",
        );
      if (retrying && hasAttempts && input.kind !== "retry")
        storeError(
          "STORE_ATTEMPT_INVALID",
          "Recovered nodes with attempts require a retry attempt",
        );
      if (input.kind === "retry" && !retrying)
        storeError(
          "STORE_ATTEMPT_INVALID",
          "Retry attempts require a failed or cancelled node",
        );
      if (retrying) await this.cleanupBusinessOutputFiles(nodeId);
      const startedAt = now();
      const attempt: NodeAttemptRecord = {
        index: meta.currentAttempt + 1,
        kind: input.kind,
        status: "running",
        startedAt,
        finishedAt: null,
        backend: input.backend ?? null,
        sessionId: input.sessionId ?? null,
        resumeCount: 0,
        durationMs: null,
        exitCode: null,
        signal: null,
        errorCode: null,
      };
      const next = {
        ...meta,
        status: "running" as const,
        readyAt: meta.readyAt ?? startedAt,
        startedAt,
        finishedAt: null,
        timing: { totalMs: null, executionMs: null },
        outputs: {},
        error: null,
        currentAttempt: attempt.index,
        attempts: [...meta.attempts, attempt],
      };
      if (retrying) {
        await this.assertNodeDirectory(nodeId);
        await chmod(this.metaPath(nodeId), NODE_META_MODE).catch(() => {});
      }
      return await this.writeMeta(nodeId, next);
    });
  }

  async prepareRetry(
    nodeId: string,
    activation: NodeActivation,
  ): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      if (meta.status !== "failed" && meta.status !== "cancelled")
        storeError(
          "STORE_TRANSITION_INVALID",
          "Only failed or cancelled nodes can prepare a retry",
        );
      if (meta.attempts.length > 0)
        storeError(
          "STORE_ATTEMPT_INVALID",
          "Nodes with attempts must use beginAttempt(kind=retry)",
        );
      await this.assertNodeDirectory(nodeId);
      await chmod(this.metaPath(nodeId), NODE_META_MODE).catch(() => {});
      return await this.writeMeta(nodeId, {
        ...meta,
        status: "ready",
        activation,
        readyAt: now(),
        startedAt: null,
        finishedAt: null,
        timing: { totalMs: null, executionMs: null },
        outputs: {},
        error: null,
        currentAttempt: 0,
        attempts: [],
      });
    });
  }
  async startAttempt(
    nodeId: string,
    input: StartAttemptInput,
  ): Promise<NodeMeta> {
    return await this.beginAttempt(nodeId, input);
  }

  async recordResume(nodeId: string): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      if (meta.status !== "running")
        storeError("STORE_ATTEMPT_INVALID", "Only running nodes can resume");
      const attempt = meta.attempts.at(-1);
      if (attempt === undefined || attempt.status !== "running")
        storeError(
          "STORE_ATTEMPT_INVALID",
          "A running attempt is required to resume",
        );
      if (attempt.resumeCount >= 1)
        storeError(
          "STORE_ATTEMPT_INVALID",
          "A Result MCP attempt may resume at most once",
        );
      const attempts = [...meta.attempts];
      attempts[attempts.length - 1] = {
        ...attempt,
        resumeCount: attempt.resumeCount + 1,
      };
      await this.assertNodeDirectory(nodeId);
      return await this.writeMeta(nodeId, { ...meta, attempts });
    });
  }

  async finishAttempt(
    nodeId: string,
    input: FinishAttemptInput,
  ): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      if (meta.status !== "running")
        storeError(
          "STORE_ATTEMPT_INVALID",
          "Only running nodes can finish an attempt",
        );
      const attempt = meta.attempts.at(-1);
      if (attempt === undefined || attempt.status !== "running")
        storeError(
          "STORE_ATTEMPT_INVALID",
          "A running attempt is required to finish",
        );
      const finishedAt = now();
      const attempts = [...meta.attempts];
      attempts[attempts.length - 1] = finishAttemptRecord(
        attempt,
        input,
        finishedAt,
      );
      if (input.status === "succeeded") {
        await this.assertNodeDirectory(nodeId);
        return await this.writeMeta(nodeId, { ...meta, attempts });
      }
      const error =
        input.error ??
        ({
          code: input.status === "cancelled" ? "NODE_CANCELLED" : "NODE_FAILED",
          phase: "execution",
          message:
            input.status === "cancelled"
              ? "The node attempt was cancelled."
              : "The node attempt failed.",
          retryable: input.status === "failed",
          issues: [],
        } satisfies NodeErrorRecord);
      await this.assertNodeDirectory(nodeId);
      return await this.writeMeta(nodeId, {
        ...meta,
        status: input.status,
        finishedAt,
        timing: {
          totalMs: elapsedMs(meta.enteredAt, finishedAt),
          executionMs: executionDuration(attempts),
        },
        outputs: {},
        error,
        attempts,
      });
    });
  }

  async fail(nodeId: string, input: NodeFailureInput): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      if (
        meta.status === "succeeded" ||
        meta.status === "skipped" ||
        meta.status === "failed" ||
        meta.status === "cancelled"
      )
        storeError(
          "STORE_TRANSITION_INVALID",
          "Only pending, ready or running nodes can fail",
        );
      const finishedAt = now();
      const attempts = [...meta.attempts];
      if (meta.status === "running") {
        const current = attempts.at(-1);
        if (current?.status === "running")
          attempts[attempts.length - 1] = finishAttemptRecord(
            current,
            {
              status: "failed",
              errorCode: input.error.code,
              ...(input.durationMs === undefined
                ? {}
                : { durationMs: input.durationMs }),
            },
            finishedAt,
          );
      }
      await this.assertNodeDirectory(nodeId);
      return await this.writeMeta(nodeId, {
        ...meta,
        status: "failed",
        ...(input.activation === undefined
          ? {}
          : { activation: input.activation }),
        finishedAt,
        timing: {
          totalMs: elapsedMs(meta.enteredAt, finishedAt),
          executionMs: executionDuration(attempts),
        },
        outputs: {},
        error: input.error,
        attempts,
      });
    });
  }

  async cancel(nodeId: string, input: NodeFailureInput): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      if (
        meta.status === "succeeded" ||
        meta.status === "skipped" ||
        meta.status === "failed" ||
        meta.status === "cancelled"
      )
        storeError(
          "STORE_TRANSITION_INVALID",
          "Only pending, ready or running nodes can be cancelled",
        );
      const finishedAt = now();
      const attempts = [...meta.attempts];
      if (meta.status === "running") {
        const current = attempts.at(-1);
        if (current?.status === "running")
          attempts[attempts.length - 1] = finishAttemptRecord(
            current,
            {
              status: "cancelled",
              errorCode: input.error.code,
              ...(input.durationMs === undefined
                ? {}
                : { durationMs: input.durationMs }),
            },
            finishedAt,
          );
      }
      const activation =
        meta.status === "pending"
          ? {
              evaluated: false,
              result: null,
              evaluatedAt: null,
              reason: "cancelled-before-evaluation",
              conditionDigest: null,
            }
          : meta.activation;
      await this.assertNodeDirectory(nodeId);
      return await this.writeMeta(nodeId, {
        ...meta,
        status: "cancelled",
        activation,
        finishedAt,
        timing: {
          totalMs: elapsedMs(meta.enteredAt, finishedAt),
          executionMs: executionDuration(attempts),
        },
        outputs: {},
        error: input.error,
        attempts,
      });
    });
  }

  async finalizeSucceeded(
    nodeId: string,
    input: FinalizeSucceededInput,
  ): Promise<NodeMeta> {
    return await this.withNodeMutation(nodeId, async () => {
      const meta = await this.readMeta(nodeId);
      if (
        input.attemptIndex !== undefined &&
        (!Number.isSafeInteger(input.attemptIndex) ||
          input.attemptIndex <= 0 ||
          meta.currentAttempt !== input.attemptIndex)
      ) {
        storeError(
          "STORE_ATTEMPT_INVALID",
          "The finalizing attempt is not the current node attempt",
        );
      }
      input.signal?.throwIfAborted();
      if (meta.status !== "running")
        storeError(
          "STORE_TRANSITION_INVALID",
          "Only running nodes can finalize successfully",
        );
      const names = new Set<string>();
      const serialized = input.outputs.map((output) => {
        const name = safeOutputName(output.name);
        if (names.has(name))
          storeError("STORE_OUTPUT_INVALID", `Duplicate output name ${name}`);
        names.add(name);
        let json: string;
        try {
          json = canonicalWorkflowPlanJson(output.value);
          if (typeof json !== "string") {
            storeError("STORE_OUTPUT_INVALID", `Output ${name} is not JSON`);
          }
        } catch (error) {
          if (error instanceof NodeResultStoreError) throw error;
          storeError(
            "STORE_OUTPUT_INVALID",
            `Output ${name} is not canonical JSON`,
            { cause: error },
          );
        }
        const bytes = Buffer.byteLength(json, "utf8");
        if (bytes > NODE_OUTPUT_MAX_BYTES)
          storeError(
            "META_OUTPUT_TOO_LARGE",
            `Output ${name} exceeds the 5 MiB limit`,
          );
        return { ...output, name, json, bytes, digest: sha256(json) };
      });
      const totalBytes = serialized.reduce(
        (total, output) => total + output.bytes,
        0,
      );
      if (totalBytes > NODE_OUTPUT_TOTAL_MAX_BYTES)
        storeError(
          "META_OUTPUT_TOTAL_TOO_LARGE",
          "Node outputs exceed the 16 MiB limit",
        );
      const canonical = serialized.filter((output) => output.canonical);
      if (canonical.length !== 1)
        storeError(
          "META_CANONICAL_COUNT",
          "Succeeded nodes require exactly one canonical output",
        );
      for (const output of serialized) {
        if (!output.canonical && output.derivedFrom === undefined)
          storeError(
            "META_DERIVED_INVALID",
            "Derived outputs require derivedFrom",
          );
        if (output.canonical && output.derivedFrom !== undefined)
          storeError(
            "META_DERIVED_INVALID",
            "Canonical outputs cannot declare derivedFrom",
          );
      }
      const attempt = meta.attempts.at(-1);
      if (
        attempt === undefined ||
        (attempt.status !== "running" && attempt.status !== "succeeded")
      )
        storeError(
          "STORE_ATTEMPT_INVALID",
          "A running or completed attempt is required to finalize",
        );
      const records: Record<string, NodeOutputRecord> = Object.fromEntries(
        serialized.map((output) => [
          output.name,
          {
            contract: output.contract,
            canonical: output.canonical,
            ...(output.derivedFrom === undefined
              ? {}
              : { derivedFrom: output.derivedFrom }),
            digest: output.digest,
            bytes: output.bytes,
            producedByAttempt: meta.currentAttempt,
          },
        ]),
      );
      const finishedAt = now();
      const attempts = [...meta.attempts];
      attempts[attempts.length - 1] =
        attempt.status === "succeeded"
          ? attempt
          : finishAttemptRecord(
              attempt,
              {
                status: "succeeded",
                ...(input.durationMs === undefined
                  ? {}
                  : { durationMs: input.durationMs }),
              },
              finishedAt,
            );
      const parsed = parseNodeMeta({
        ...meta,
        revision: meta.revision + 1,
        status: "succeeded",
        finishedAt,
        updatedAt: finishedAt,
        timing: {
          totalMs: elapsedMs(meta.enteredAt, finishedAt),
          executionMs: executionDuration(attempts),
        },
        outputs: records,
        error: null,
        attempts,
      });
      const metaBytes = Buffer.from(JSON.stringify(parsed), "utf8");
      if (metaBytes.byteLength > NODE_META_MAX_BYTES)
        storeError("META_TOO_LARGE", "meta.json exceeds the 256 KiB limit");

      const staged: Array<{ temporary: string; destination: string }> = [];
      let metaTemporary: string | undefined;
      let metaCommitted = false;
      try {
        for (const output of serialized) {
          await this.assertNodeDirectory(nodeId);
          const destination = this.outputPath(nodeId, output.name);
          try {
            await lstat(destination);
            storeError(
              "STORE_OUTPUT_INVALID",
              `Output ${output.name} already exists`,
            );
          } catch (error) {
            if (error instanceof NodeResultStoreError) throw error;
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              storeError("STORE_IO", "Output path could not be inspected", {
                cause: error,
              });
            }
          }
          const temporary = await stageTemporaryFile(
            destination,
            output.json,
            NODE_TERMINAL_MODE,
            this.#hooks,
          );
          staged.push({ temporary, destination });
        }
        await this.assertNodeDirectory(nodeId);
        input.signal?.throwIfAborted();
        metaTemporary = await stageTemporaryFile(
          this.metaPath(nodeId),
          metaBytes,
          NODE_TERMINAL_MODE,
          this.#hooks,
        );
        input.signal?.throwIfAborted();
        for (const item of staged) {
          await commitTemporaryFile(
            item.temporary,
            item.destination,
            this.#hooks,
            input.signal,
          );
          item.temporary = "";
        }
        input.signal?.throwIfAborted();
        await commitTemporaryFile(
          metaTemporary,
          this.metaPath(nodeId),
          this.#hooks,
          input.signal,
        );
        metaTemporary = undefined;
        metaCommitted = true;
      } catch (error) {
        if (metaTemporary !== undefined) {
          await rm(metaTemporary, { force: true }).catch(() => {});
        }
        for (const item of staged) {
          if (item.temporary)
            await rm(item.temporary, { force: true }).catch(() => {});
          if (!metaCommitted)
            await rm(item.destination, { force: true }).catch(() => {});
        }
        if (metaCommitted) {
          this.#warn(
            "Workflow node finalized, but post-commit cleanup failed.",
          );
          return parsed;
        }
        throw error;
      }

      try {
        await this.#hooks?.afterMetaRename?.(this.metaPath(nodeId));
      } catch {
        this.#warn("Workflow node finalized, but post-commit hook failed.");
      }
      return parsed;
    });
  }

  #warn(message: string): void {
    try {
      this.#hooks?.onWarning?.(message);
    } catch {
      // Diagnostics must not change the committed business result.
    }
  }
  async readResult<T = unknown>(nodeId: string): Promise<NodeResult<T>> {
    const meta = await this.readMeta(nodeId);
    if (meta.status === "succeeded") {
      const outputs = outputRefs(meta);
      const canonicalName = canonicalOutputName(meta);
      const canonical = outputs[canonicalName]!;
      const readOutput = async <R = unknown>(name: string): Promise<R> => {
        safeOutputName(name);
        if (registeredOutput(meta, name) === undefined)
          storeError("META_OUTPUT_MISSING", `Output ${name} is not registered`);
        await this.assertNodeDirectory(nodeId);
        const bytes = await readRegularFile(
          this.outputPath(nodeId, name),
          NODE_OUTPUT_MAX_BYTES,
        );
        try {
          return JSON.parse(bytes.toString("utf8")) as R;
        } catch (error) {
          storeError(
            "META_SCHEMA_INVALID",
            `Output ${name} is not valid JSON`,
            { cause: error },
          );
        }
      };
      return Object.freeze({
        status: "succeeded" as const,
        meta,
        canonical: canonical as NodeOutputRef<T>,
        outputs,
        readOutput,
        readCanonical: () => readOutput<T>(canonicalName),
      });
    }
    if (meta.status === "failed" || meta.status === "cancelled") {
      if (meta.error === null)
        storeError(
          "META_SCHEMA_INVALID",
          "Failed or cancelled nodes require an error",
        );
      return Object.freeze({
        status: meta.status,
        meta,
        outputs: Object.freeze({}),
        error: meta.error,
      });
    }
    return Object.freeze({
      status: meta.status,
      meta,
      outputs: Object.freeze({}),
    });
  }

  async verifyNodeOutputs(
    nodeId: string,
  ): Promise<Readonly<Record<string, NodeOutputRef<unknown>>>> {
    const meta = await this.readMeta(nodeId);
    return await verifyNodeOutputs(meta, this.nodeDirectory(nodeId));
  }

  private async cleanupBusinessOutputFiles(nodeId: string): Promise<void> {
    const directory = await this.assertNodeDirectory(nodeId);
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === NODE_META_FILE_NAME) continue;
      if (!entry.name.endsWith(".json")) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory())
        storeError(
          "STORE_OUTPUT_INVALID",
          "A business output path is a directory",
        );
      await this.assertNodeDirectory(nodeId);
      await unlink(path);
    }
  }

  private async writeMeta(
    nodeId: string,
    value: unknown,
    initial = false,
  ): Promise<NodeMeta> {
    const path = this.metaPath(nodeId);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      storeError("META_SCHEMA_INVALID", "Node meta must be an object");
    }
    const record = value as Record<string, unknown>;
    const revision = initial
      ? Number(record["revision"])
      : (await this.readMeta(nodeId)).revision + 1;
    const next = parseNodeMeta({ ...record, revision, updatedAt: now() });
    const bytes = Buffer.from(JSON.stringify(next), "utf8");
    if (bytes.byteLength > NODE_META_MAX_BYTES)
      storeError("META_TOO_LARGE", "meta.json exceeds the 256 KiB limit");
    try {
      const mode = NODE_TERMINAL_STATUSES.includes(next.status as never)
        ? NODE_TERMINAL_MODE
        : NODE_META_MODE;
      await atomicWrite(path, bytes, mode, this.#hooks);
    } catch (error) {
      if (error instanceof NodeResultStoreError) throw error;
      storeError("STORE_IO", "meta.json could not be persisted", {
        cause: error,
      });
    }
    return next;
  }
}

export interface VerifiedNodeOutputs {
  readonly meta: NodeMeta;
  readonly outputs: Readonly<Record<string, NodeOutputRef<unknown>>>;
}

export async function verifyNodeOutputs(
  meta: NodeMeta,
  nodeDirectory: string,
): Promise<Readonly<Record<string, NodeOutputRef<unknown>>>> {
  const canonicalMeta = parseNodeMeta(meta);
  const directory = await assertRealDirectory(nodeDirectory);
  const directoryNodeId = basename(directory);
  const sameNodeIdentity =
    process.platform === "win32"
      ? directoryNodeId.toLowerCase() === canonicalMeta.nodeId.toLowerCase()
      : directoryNodeId === canonicalMeta.nodeId;
  if (!sameNodeIdentity)
    storeError(
      "STORE_PATH_INVALID",
      "Node directory basename does not match meta.nodeId",
    );
  const metaPath = join(directory, NODE_META_FILE_NAME);
  const metaBytes = await readRegularFile(metaPath, NODE_META_MAX_BYTES);
  let onDiskMeta: unknown;
  try {
    onDiskMeta = JSON.parse(metaBytes.toString("utf8")) as unknown;
  } catch (error) {
    storeError("META_SCHEMA_INVALID", "meta.json is not valid JSON", {
      cause: error,
    });
  }
  const diskMeta = parseNodeMeta(onDiskMeta, metaPath);
  if (diskMeta.nodeId !== canonicalMeta.nodeId) {
    storeError(
      "META_SCHEMA_INVALID",
      "Supplied meta does not match the on-disk node identity",
    );
  }
  if (diskMeta.revision !== canonicalMeta.revision) {
    storeError(
      "META_REVISION_INVALID",
      "Supplied meta revision does not match meta.json",
    );
  }
  for (const name of new Set([
    ...Object.keys(diskMeta.outputs),
    ...Object.keys(canonicalMeta.outputs),
  ])) {
    if (
      !Object.hasOwn(diskMeta.outputs, name) ||
      !Object.hasOwn(canonicalMeta.outputs, name)
    ) {
      storeError(
        "META_OUTPUT_MISSING",
        `Supplied meta output ${name} is not on disk`,
      );
    }
    const diskOutput = diskMeta.outputs[name]!;
    const suppliedOutput = canonicalMeta.outputs[name]!;
    if (diskOutput.bytes !== suppliedOutput.bytes) {
      storeError(
        "META_OUTPUT_BYTES_MISMATCH",
        `Supplied meta output ${name} byte count does not match meta.json`,
      );
    }
    if (diskOutput.digest !== suppliedOutput.digest) {
      storeError(
        "META_OUTPUT_DIGEST_MISMATCH",
        `Supplied meta output ${name} digest does not match meta.json`,
      );
    }
  }
  if (
    canonicalWorkflowPlanJson(diskMeta) !==
    canonicalWorkflowPlanJson(canonicalMeta)
  ) {
    storeError(
      "META_SCHEMA_INVALID",
      "Supplied meta does not match on-disk meta.json",
    );
  }
  const directoryEntries = await readdir(directory);
  if (canonicalMeta.status === "succeeded") {
    const registeredFiles = new Set(
      Object.keys(canonicalMeta.outputs).map((name) => `${name}.json`),
    );
    const unregistered = directoryEntries.find(
      (name) =>
        name !== NODE_META_FILE_NAME &&
        name.endsWith(".json") &&
        !registeredFiles.has(name),
    );
    if (unregistered !== undefined)
      storeError(
        "META_NONTERMINAL_RESIDUAL",
        `Succeeded node contains unregistered business output ${unregistered}`,
      );
  } else if (Object.keys(canonicalMeta.outputs).length === 0) {
    if (
      directoryEntries.some(
        (name) => name !== NODE_META_FILE_NAME && name.endsWith(".json"),
      )
    )
      storeError(
        "META_NONTERMINAL_RESIDUAL",
        "Non-succeeded node contains a business output",
      );
  }
  let totalBytes = 0;
  const outputs: Record<string, NodeOutputRef<unknown>> = {};
  for (const [name, output] of Object.entries(canonicalMeta.outputs)) {
    const path = join(directory, `${name}.json`);
    const info = await lstat(path).catch((error: unknown) =>
      storeError("META_OUTPUT_MISSING", `Output ${name} is missing`, {
        cause: error,
      }),
    );
    if (info.isSymbolicLink())
      storeError("META_OUTPUT_SYMLINK_REJECTED", `Output ${name} is a symlink`);
    if (!info.isFile())
      storeError(
        "META_OUTPUT_NOT_REGULAR",
        `Output ${name} is not a regular file`,
      );
    if (info.size > NODE_OUTPUT_MAX_BYTES)
      storeError("META_OUTPUT_TOO_LARGE", `Output ${name} exceeds 5 MiB`);
    if (info.size !== output.bytes)
      storeError(
        "META_OUTPUT_BYTES_MISMATCH",
        `Output ${name} byte count does not match`,
      );
    const bytes = await readFile(path);
    if (sha256(bytes) !== output.digest)
      storeError(
        "META_OUTPUT_DIGEST_MISMATCH",
        `Output ${name} digest does not match`,
      );
    if (
      process.platform !== "win32" &&
      (info.mode & 0o777) !== NODE_TERMINAL_MODE
    )
      storeError(
        "META_OUTPUT_NOT_READ_ONLY",
        `Output ${name} is not terminal read-only`,
      );
    totalBytes += bytes.byteLength;
    outputs[name] = Object.freeze({
      name,
      contract: output.contract,
      canonical: output.canonical,
      ...(output.derivedFrom === undefined
        ? {}
        : { derivedFrom: output.derivedFrom }),
      digest: output.digest,
      bytes: output.bytes,
      producedByAttempt: output.producedByAttempt,
    });
  }
  if (totalBytes > NODE_OUTPUT_TOTAL_MAX_BYTES)
    storeError("META_OUTPUT_TOTAL_TOO_LARGE", "Node outputs exceed 16 MiB");
  if (process.platform !== "win32") {
    const info = await lstat(metaPath);
    if (
      NODE_TERMINAL_STATUSES.includes(canonicalMeta.status as never) &&
      (info.mode & 0o777) !== NODE_TERMINAL_MODE
    )
      storeError(
        "META_OUTPUT_NOT_READ_ONLY",
        "meta.json is not terminal read-only",
      );
  }
  return Object.freeze(outputs);
}
