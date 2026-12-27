import { createHash } from "node:crypto";
import { chmod, lstat, readdir, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import type { ResumeHandle } from "../../base-action/src/contracts";
import {
  ResultServiceError,
  type ResultContract,
} from "../mcp/result-contracts";
import type { ResultDraftLimits } from "../mcp/result-draft";
import type { LineRange, LineRangeIndex } from "../shared/line-ranges";
import type { AgentBackend } from "./schema";
import type { AgentResumeErrorCode } from "./workflow-schema";
import {
  NODE_TERMINAL_STATUSES,
  type NodeActivation,
  type NodeAttemptKind,
  type NodeErrorRecord,
  type NodeMeta,
  type NodeStatus,
} from "./node-meta";
import {
  NodeResultMcpLifecycle,
  resultResumeCode,
  resumeEligibility,
  type NodeResultMcpDiagnosticEvent,
  type NodeResultMcpTransportFactory,
  type NodeResultMcpTurnOutcome,
  type NodeResultMcpValidationBinding,
} from "./node-result-mcp";
import {
  NodeResultStore,
  NodeResultStoreError,
  type NodeOutputInput,
} from "./node-result-store";
import type { NodeExecutionContextPlan } from "./node-environment";
import {
  WORKFLOW_CONTEXT_TARGETS,
  type ResolvedWorkflowOutput,
  type WorkflowRunSnapshot,
} from "./context-materializer";
import {
  ReviewTransformError,
  type ResolvedTransformResult,
  type ReviewTransformContext,
} from "./review-transform-contracts";
import { resolveTransformResult } from "./review-transform-inputs";
import { REVIEW_SPECIALIST_ROLES } from "./review-stage-contracts";
import {
  TRANSFORM_REGISTRY,
  type TransformRegistry,
} from "./transform-registry";
import { WORKFLOW_TIMEOUT_LIMITS } from "./registry";
import {
  canonicalWorkflowPlanJson,
  conditionNodeStatuses,
  conditionResultReferences,
  deepFreezeWorkflowPlan,
  type CompiledCondition,
  type CompiledInputBinding,
  type CompiledResultReference,
  type WorkflowAgentNodePlan,
  type WorkflowNodePlan,
  type WorkflowPlan,
  type WorkflowPublishNodePlan,
  type WorkflowReduceNodePlan,
} from "./workflow-plan";

const WORKFLOW_DEADLINE_EXPIRED = Symbol("workflow deadline expired");

export type WorkflowRunStatus = "succeeded" | "failed" | "cancelled";

export interface WorkflowRunRoute {
  readonly backend: AgentBackend;
  readonly model: string | null;
}

export interface WorkflowContextManifestReference {
  readonly manifestPath: string;
  readonly manifestDigest: string;
  readonly snapshotId: string;
  readonly totalBytes: number;
}

export interface WorkflowRuntimeTimer {
  cancel(): void;
}

export interface WorkflowRuntimeClock {
  now(): number;
  nowIso(): string;
  schedule(callback: () => void, delayMs: number): WorkflowRuntimeTimer;
}

export interface WorkflowRuntimeDeadline {
  readonly workflowDeadlineAt: number;
  readonly timeoutMs: number;
}

export interface WorkflowAgentEnvironmentRequest {
  readonly plan: WorkflowPlan;
  readonly node: WorkflowAgentNodePlan;
  readonly attemptIndex: number;
  readonly attemptKind: NodeAttemptKind;
  readonly backend: AgentBackend;
  readonly runRoot: string;
  readonly runtimeRoot: string;
  readonly snapshot: WorkflowRunSnapshot;
  readonly resolvedOutputs: readonly ResolvedWorkflowOutput[];
  readonly deadline: WorkflowRuntimeDeadline;
  readonly signal: AbortSignal;
}

export interface WorkflowAgentEnvironmentPreparation {
  readonly environment: NodeExecutionContextPlan;
  readonly contextManifest: WorkflowContextManifestReference | null;
}

/** Host-owned factory. If preparation rejects, it must clean any resources it created. */
export type WorkflowAgentEnvironmentFactory = (
  input: WorkflowAgentEnvironmentRequest,
) => Promise<WorkflowAgentEnvironmentPreparation>;

export interface WorkflowAgentResultBinding {
  readonly contract: ResultContract<unknown, unknown, unknown, unknown>;
  readonly binding: NodeResultMcpValidationBinding<unknown, unknown>;
  readonly limits?: Partial<ResultDraftLimits>;
}

export interface WorkflowAgentResultResolverInput {
  readonly plan: WorkflowPlan;
  readonly node: WorkflowAgentNodePlan;
  readonly outputName: string;
  readonly contractId: string;
}

export type WorkflowAgentResultResolver = (
  input: WorkflowAgentResultResolverInput,
) => WorkflowAgentResultBinding | Promise<WorkflowAgentResultBinding>;

export interface WorkflowAgentExecutionRequest {
  readonly plan: WorkflowPlan;
  readonly node: WorkflowAgentNodePlan;
  readonly route: WorkflowRunRoute;
  readonly attemptIndex: number;
  readonly attemptKind: NodeAttemptKind;
  readonly environment: NodeExecutionContextPlan;
  readonly contextManifest: WorkflowContextManifestReference | null;
  readonly resolvedOutputs: readonly ResolvedWorkflowOutput[];
  readonly lifecycle: NodeResultMcpLifecycle<
    unknown,
    unknown,
    unknown,
    unknown
  >;
  readonly store: NodeResultStore;
  readonly resume: ResumeHandle | undefined;
  readonly correction?: {
    readonly code: AgentResumeErrorCode;
    readonly prompt: { readonly id: string; readonly path: string };
    readonly issuePaths: readonly string[];
  };
  readonly signal: AbortSignal;
  readonly deadline: WorkflowRuntimeDeadline;
}

/** Runs exactly one turn. It may submit through lifecycle or the socket, but must not finalize or mutate NodeMeta. */
export interface WorkflowAgentExecutor {
  execute(
    input: WorkflowAgentExecutionRequest,
  ): Promise<NodeResultMcpTurnOutcome>;
  validateTurn?(input: WorkflowAgentExecutionRequest): Promise<void>;
}

export interface WorkflowReduceExecutionRequest {
  readonly plan: WorkflowPlan;
  readonly node: WorkflowReduceNodePlan;
  readonly route: WorkflowRunRoute;
  readonly attemptIndex: number;
  readonly attemptKind: NodeAttemptKind;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly deadline: WorkflowRuntimeDeadline;
}

/** Returns every declared node output; runtime validates before committing. */
export interface WorkflowReduceExecutor {
  execute(
    input: WorkflowReduceExecutionRequest,
  ): Promise<readonly NodeOutputInput[]>;
}

export interface WorkflowPublishExecutionRequest {
  readonly plan: WorkflowPlan;
  readonly node: WorkflowPublishNodePlan;
  readonly route: WorkflowRunRoute;
  readonly attemptIndex: number;
  readonly attemptKind: NodeAttemptKind;
  readonly input: ResolvedTransformResult;
  readonly signal: AbortSignal;
  readonly deadline: WorkflowRuntimeDeadline;
}

/** Injected publication boundary. It must not access production routing directly. */
export interface WorkflowPublishExecutor {
  execute(
    input: WorkflowPublishExecutionRequest,
  ): Promise<readonly NodeOutputInput[]>;
}

export interface WorkflowRetryRequest {
  readonly node: WorkflowNodePlan;
  readonly attemptIndex: number;
  readonly error: NodeErrorRecord;
}

export type WorkflowRetryPolicy = (
  input: WorkflowRetryRequest,
) => boolean | Promise<boolean>;

export interface WorkflowRuntimeHooks {
  /** Deterministic seam after the parent cancellation listener is attached. */
  readonly afterCancellationListenerAttached?: (parent: AbortSignal) => void;
  /** Deterministic seam after ready evidence commits and before attempts start. */
  readonly afterNodeReady?: (nodeId: string) => void;
}

export interface WorkflowRuntimeOptions {
  readonly runRoot: string;
  readonly workflowRunId: string;
  readonly runtimeRoot: string;
  readonly snapshot: WorkflowRunSnapshot;
  readonly signal: AbortSignal;
  readonly route: WorkflowRunRoute;
  readonly store?: NodeResultStore;
  readonly prepareAgentEnvironment?: WorkflowAgentEnvironmentFactory;
  readonly resolveAgentResult?: WorkflowAgentResultResolver;
  readonly agentExecutor?: WorkflowAgentExecutor;
  readonly reduceExecutor?: WorkflowReduceExecutor;
  readonly publishExecutor?: WorkflowPublishExecutor;
  readonly transformRegistry?: TransformRegistry;
  readonly diffLineIndex?: LineRangeIndex;
  readonly sessionObserver?: (
    nodeId: string,
    attempt: number,
  ) => import("../diagnostics/full-session").ObserveSession;
  readonly agentTransportFactory?: NodeResultMcpTransportFactory;
  readonly agentIdleTimeoutMs?: number;
  readonly clock?: WorkflowRuntimeClock;
  readonly retryPolicy?: WorkflowRetryPolicy;
  readonly maxAttempts?: number;
  readonly cleanupContext?: (
    manifest: WorkflowContextManifestReference,
  ) => Promise<void>;
  readonly environmentSourceRoots?: readonly string[];
  readonly runtimeHooks?: WorkflowRuntimeHooks;
  /** Repository timeout override, always clamped by the registered workflow cap. */
  readonly workflowTimeoutSeconds?: number;
  readonly onInvocationAbort?: () => void;
  /** Maximum simultaneously running nodes. Defaults to one for compatibility. */
  readonly maxParallelNodes?: number;
}

export interface WorkflowRunResult {
  readonly version: 1;
  readonly workflowRunId: string;
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly planDigest: string;
  readonly status: WorkflowRunStatus;
  readonly serial: boolean;
  readonly maxParallelNodes: number;
  readonly route: WorkflowRunRoute;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly executedNodeIds: readonly string[];
  readonly unstartedNodeIds: readonly string[];
  readonly contextManifest: WorkflowContextManifestReference | null;
  readonly nodes: readonly NodeMeta[];
  readonly failure: NodeErrorRecord | null;
  readonly warnings: readonly string[];
  readonly cleanupErrors: readonly NodeErrorRecord[];
}

const DEFAULT_CLOCK: WorkflowRuntimeClock = Object.freeze({
  now: () => performance.now(),
  nowIso: () => new Date().toISOString(),
  schedule(callback: () => void, delayMs: number): WorkflowRuntimeTimer {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    return Object.freeze({ cancel: () => clearTimeout(handle) });
  },
});

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    path.length === 0 ||
    (path !== ".." && !path.startsWith(`..${separator()}`) && !isAbsolute(path))
  );
}

function separator(): string {
  return process.platform === "win32" ? "\\" : "/";
}

function samePath(left: string, right: string): boolean {
  const leftPath = resolve(left);
  const rightPath = resolve(right);
  return process.platform === "win32"
    ? leftPath.toLowerCase() === rightPath.toLowerCase()
    : leftPath === rightPath;
}

function environmentFailure(message: string): never {
  throw new NodeExecutionFailure(
    runtimeError("WF_ENVIRONMENT_INVALID", "context", message),
  );
}

async function canonicalPathWithin(
  path: string,
  kind: "directory" | "file",
  roots: readonly string[],
): Promise<string> {
  if (!isAbsolute(path) || path.includes("\0")) {
    environmentFailure("An injected environment path must be absolute.");
  }
  const expected = resolve(path);
  let info;
  try {
    info = await lstat(expected);
  } catch {
    environmentFailure("An injected environment path is unavailable.");
  }
  if (
    info.isSymbolicLink() ||
    (kind === "directory" ? !info.isDirectory() : !info.isFile())
  ) {
    environmentFailure("An injected environment path is not a real path.");
  }
  let canonical: string;
  try {
    canonical = resolve(await realpath(expected));
  } catch {
    environmentFailure("An injected environment path cannot be canonicalized.");
  }
  if (!samePath(canonical, expected)) {
    environmentFailure("An injected environment path traverses a link.");
  }
  if (!roots.some((root) => isWithin(resolve(root), canonical))) {
    environmentFailure("An injected environment path escaped its owned roots.");
  }
  return canonical;
}

async function canonicalDirectory(path: string): Promise<string> {
  return await canonicalPathWithin(path, "directory", [path]);
}

function runtimeError(
  code: string,
  phase: NodeErrorRecord["phase"],
  message: string,
  retryable = false,
): NodeErrorRecord {
  return Object.freeze({
    code,
    phase,
    message,
    retryable,
    issues: [],
  });
}

function cancelledError(
  message = "The workflow was cancelled.",
): NodeErrorRecord {
  return runtimeError("WORKFLOW_CANCELLED", "host", message, false);
}

function normalizeError(
  error: unknown,
  phase: NodeErrorRecord["phase"],
): NodeErrorRecord {
  if (error instanceof ReviewTransformError) {
    return Object.freeze({
      code: error.code,
      phase,
      message: "The deterministic transform failed.",
      retryable: false,
      issues: error.issues.map((issue) => ({
        code: error.code,
        path: issue.path,
        message: issue.message,
      })),
    });
  }
  if (error instanceof NodeResultStoreError) {
    return runtimeError(
      error.code,
      phase,
      "The node result store rejected the operation.",
    );
  }
  if (error instanceof ResultServiceError) {
    return runtimeError(
      `RESULT_${error.code.replaceAll("-", "_").toUpperCase()}`,
      phase,
      "Result validation or finalization failed.",
    );
  }
  return runtimeError(
    "NODE_EXECUTION_FAILED",
    phase,
    "The node executor failed.",
  );
}

export function computeWorkflowDeadline(
  plan: WorkflowPlan,
  startedAt: number,
  overrideSeconds?: number,
): number {
  if (
    overrideSeconds !== undefined &&
    (!Number.isSafeInteger(overrideSeconds) || overrideSeconds <= 0)
  ) {
    throw new WorkflowRuntimeError(
      "RUNTIME_DEADLINE_INVALID",
      "host",
      "The workflow timeout override is invalid.",
    );
  }
  const seconds = Math.min(
    WORKFLOW_TIMEOUT_LIMITS.workflowSeconds,
    overrideSeconds ?? plan.limits.workflowTimeoutSeconds,
  );
  return startedAt + seconds * 1_000;
}

export function computeAttemptDeadline(
  attemptStartedAt: number,
  workflowDeadlineAt: number,
): WorkflowRuntimeDeadline {
  return Object.freeze({
    workflowDeadlineAt,
    timeoutMs: Math.max(0, workflowDeadlineAt - attemptStartedAt),
  });
}

interface ReferenceResolution {
  readonly exists: boolean;
  readonly value: unknown;
}

function resolveJsonPath(
  value: unknown,
  path: readonly (string | number)[],
): ReferenceResolution {
  let current = value;
  for (const segment of path) {
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) {
        return Object.freeze({ exists: false, value: undefined });
      }
      current = current[segment];
      continue;
    }
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current)
    ) {
      return Object.freeze({ exists: false, value: undefined });
    }
    if (!Object.hasOwn(current, segment)) {
      return Object.freeze({ exists: false, value: undefined });
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return Object.freeze({ exists: true, value: current });
}

function jsonEqual(left: unknown, right: unknown): boolean {
  try {
    return canonicalWorkflowPlanJson(left) === canonicalWorkflowPlanJson(right);
  } catch {
    return false;
  }
}

class RuntimeResultReader {
  readonly #store: NodeResultStore;
  readonly #nodes: ReadonlyMap<string, WorkflowNodePlan>;

  constructor(
    store: NodeResultStore,
    nodes: ReadonlyMap<string, WorkflowNodePlan>,
  ) {
    this.#store = store;
    this.#nodes = nodes;
  }

  async nodeStatus(nodeId: string): Promise<NodeStatus> {
    if (!this.#nodes.has(nodeId)) {
      throw new NodeExecutionFailure(
        runtimeError(
          "ACTIVATION_INVALID",
          "activation",
          "A condition references an unknown node.",
        ),
      );
    }
    return (await this.#store.readMeta(nodeId)).status;
  }

  async resolveReference(
    reference: CompiledResultReference,
  ): Promise<ReferenceResolution> {
    let result;
    try {
      result = await this.#store.readResult(reference.nodeId);
    } catch {
      activationFailure(
        "ACTIVATION_UNAVAILABLE",
        "activation",
        "A referenced node result is unavailable.",
      );
    }
    if (result.status !== "succeeded") {
      activationFailure(
        "ACTIVATION_UNAVAILABLE",
        "activation",
        "A referenced node did not produce a readable result.",
      );
    }
    if (!Object.hasOwn(result.outputs, reference.outputName)) {
      activationFailure(
        "ACTIVATION_INVARIANT",
        "activation",
        "A succeeded node is missing its referenced output.",
      );
    }
    if (
      result.outputs[reference.outputName]!.contract !== reference.contractId
    ) {
      activationFailure(
        "ACTIVATION_INVARIANT",
        "activation",
        "A referenced output has an unexpected contract.",
      );
    }
    let value: unknown;
    try {
      value = await result.readOutput(reference.outputName);
    } catch {
      activationFailure(
        "ACTIVATION_UNAVAILABLE",
        "activation",
        "A referenced output could not be read.",
      );
    }
    const resolution = resolveJsonPath(value, reference.path);
    if (!resolution.exists && reference.path.length === 0) {
      activationFailure(
        "ACTIVATION_INVARIANT",
        "activation",
        "A referenced output was empty.",
      );
    }
    return resolution;
  }

  async evaluate(condition: CompiledCondition): Promise<boolean> {
    switch (condition.operator) {
      case "all": {
        const values: boolean[] = [];
        for (const child of condition.conditions)
          values.push(await this.evaluate(child));
        return values.every(Boolean);
      }
      case "any": {
        const values: boolean[] = [];
        for (const child of condition.conditions)
          values.push(await this.evaluate(child));
        return values.some(Boolean);
      }
      case "not":
        return !(await this.evaluate(condition.condition));
      case "nodeStatus": {
        const status = await this.nodeStatus(condition.nodeId);
        if (condition.equals !== undefined) return status === condition.equals;
        return condition.in?.includes(status as never) ?? false;
      }
      case "exists": {
        const resolution = await this.resolveReference(condition.ref);
        return resolution.exists === condition.value;
      }
      case "equals":
      case "notEquals": {
        const resolution = await this.resolveReference(condition.ref);
        if (!resolution.exists) {
          activationFailure(
            "ACTIVATION_UNAVAILABLE",
            "activation",
            "A condition referenced a missing result field.",
          );
        }
        const equal = jsonEqual(resolution.value, condition.value);
        return condition.operator === "equals" ? equal : !equal;
      }
      case "contains": {
        const resolution = await this.resolveReference(condition.ref);
        if (!resolution.exists || !Array.isArray(resolution.value)) {
          activationFailure(
            "ACTIVATION_INVALID",
            "activation",
            "A contains condition requires a readable array field.",
          );
        }
        return resolution.value.some((entry) =>
          jsonEqual(entry, condition.value),
        );
      }
    }
  }
}

function timeoutRecord(): NodeErrorRecord {
  return runtimeError(
    "WORKFLOW_TIMEOUT",
    "execution",
    "The workflow deadline was exhausted.",
  );
}

async function runAbortable(input: {
  readonly parent: AbortSignal;
  readonly afterCancellationListenerAttached?: (parent: AbortSignal) => void;
  readonly operation: (signal: AbortSignal) => Promise<void>;
}): Promise<boolean> {
  if (input.parent.aborted) return false;

  let onAbort: () => void = () => {};
  const aborted = new Promise<false>((resolveAbort) => {
    onAbort = () => resolveAbort(false);
    input.parent.addEventListener("abort", onAbort, { once: true });
  });
  try {
    input.afterCancellationListenerAttached?.(input.parent);
    if (input.parent.aborted) return false;
    return await Promise.race([
      aborted,
      input.operation(input.parent).then(() => true),
    ]);
  } catch (error) {
    if (error instanceof PostCommitIntegrityFailure) throw error;
    if (input.parent.aborted) return false;
    throw error;
  } finally {
    input.parent.removeEventListener("abort", onAbort);
  }
}

export class WorkflowRuntimeError extends Error {
  readonly code: string;
  readonly phase: NodeErrorRecord["phase"];
  readonly retryable: boolean;
  readonly dirtyPaths?: readonly string[];

  constructor(
    code: string,
    phase: NodeErrorRecord["phase"],
    message: string,
    retryable = false,
    dirtyPaths?: readonly string[],
  ) {
    super(message);
    if (dirtyPaths !== undefined) this.dirtyPaths = dirtyPaths;
    this.name = "WorkflowRuntimeError";
    this.code = code;
    this.phase = phase;
    this.retryable = retryable;
  }
}

class NodeExecutionFailure extends Error {
  readonly error: NodeErrorRecord;

  constructor(error: NodeErrorRecord) {
    super(error.message);
    this.name = "NodeExecutionFailure";
    this.error = error;
  }
}

function activationFailure(
  code: string,
  phase: NodeErrorRecord["phase"],
  message: string,
): never {
  throw new NodeExecutionFailure(runtimeError(code, phase, message));
}

class PostCommitIntegrityFailure extends Error {
  readonly error: NodeErrorRecord;

  constructor(error: NodeErrorRecord) {
    super(error.message);
    this.name = "PostCommitIntegrityFailure";
    this.error = error;
  }
}

class AttemptCancelled extends Error {
  constructor() {
    super("The node attempt was cancelled.");
    this.name = "AttemptCancelled";
  }
}

interface NodeAttemptOutcome {
  readonly status: "succeeded" | "failed" | "cancelled" | "integrity-failed";
  readonly error: NodeErrorRecord | null;
  readonly cleanupError?: NodeErrorRecord;
}

function isTerminalStatus(status: NodeStatus): boolean {
  return (NODE_TERMINAL_STATUSES as readonly NodeStatus[]).includes(status);
}

function canonicalOutput(node: WorkflowNodePlan) {
  const entries = Object.entries(node.outputs).filter(
    ([, output]) => output.canonical,
  );
  if (entries.length !== 1) {
    throw new NodeExecutionFailure(
      runtimeError(
        "MISSING_CANONICAL_OUTPUT",
        "host",
        "A node must declare exactly one canonical output.",
      ),
    );
  }
  return Object.freeze({ name: entries[0]![0], output: entries[0]![1] });
}

function validateDeclaredOutputs(
  node: WorkflowNodePlan,
  values: readonly NodeOutputInput[],
): readonly NodeOutputInput[] {
  if (!Array.isArray(values)) {
    throw new NodeExecutionFailure(
      runtimeError(
        "INVALID_EXECUTOR_OUTPUT",
        "host",
        "An executor returned invalid outputs.",
      ),
    );
  }
  const byName = new Map<string, NodeOutputInput>();
  for (const value of values) {
    if (
      typeof value !== "object" ||
      value === null ||
      typeof value.name !== "string" ||
      typeof value.contract !== "string" ||
      typeof value.canonical !== "boolean"
    ) {
      throw new NodeExecutionFailure(
        runtimeError(
          "INVALID_EXECUTOR_OUTPUT",
          "host",
          "An executor returned a malformed output.",
        ),
      );
    }
    if (byName.has(value.name)) {
      throw new NodeExecutionFailure(
        runtimeError(
          "INVALID_EXECUTOR_OUTPUT",
          "host",
          "An executor returned duplicate outputs.",
        ),
      );
    }
    byName.set(value.name, value);
  }
  const declaredNames = Object.keys(node.outputs);
  if (byName.size !== declaredNames.length) {
    const missing = declaredNames.some((name) => !byName.has(name));
    throw new NodeExecutionFailure(
      runtimeError(
        missing ? "MISSING_NODE_OUTPUT" : "UNEXPECTED_NODE_OUTPUT",
        "host",
        missing
          ? "An executor did not return every declared output."
          : "An executor returned an undeclared output.",
      ),
    );
  }
  const ordered: NodeOutputInput[] = [];
  for (const name of declaredNames) {
    const declared = node.outputs[name]!;
    const output = byName.get(name);
    if (output === undefined) {
      throw new NodeExecutionFailure(
        runtimeError(
          "MISSING_NODE_OUTPUT",
          "host",
          "A required node output is missing.",
        ),
      );
    }
    if (output.contract !== declared.contractId) {
      throw new NodeExecutionFailure(
        runtimeError(
          "NODE_OUTPUT_CONTRACT_MISMATCH",
          "host",
          "A node output has an unexpected contract.",
        ),
      );
    }
    if (output.canonical !== declared.canonical) {
      throw new NodeExecutionFailure(
        runtimeError(
          "INVALID_EXECUTOR_OUTPUT",
          "host",
          "A node output changed canonical status.",
        ),
      );
    }
    if (output.derivedFrom !== declared.derivedFrom) {
      throw new NodeExecutionFailure(
        runtimeError(
          "INVALID_EXECUTOR_OUTPUT",
          "host",
          "A node output changed derived provenance.",
        ),
      );
    }
    ordered.push(Object.freeze({ ...output }));
  }
  return Object.freeze(ordered);
}

function assertSingleCanonicalOutput(node: WorkflowAgentNodePlan) {
  const canonical = canonicalOutput(node);
  if (Object.keys(node.outputs).length !== 1) {
    throw new NodeExecutionFailure(
      runtimeError(
        "UNSUPPORTED_DERIVED_OUTPUT",
        "host",
        "Agent Result MCP output derivation is not implemented in this slice.",
      ),
    );
  }
  return canonical;
}

async function makeTreeRemovable(path: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) return;
  if (!info.isDirectory()) {
    await chmod(path, 0o600).catch(() => {});
    return;
  }
  await chmod(path, 0o700).catch(() => {});
  for (const entry of await readdir(path).catch(() => [])) {
    await makeTreeRemovable(resolve(path, entry));
  }
}

async function removeOwnedContextManifest(
  runRoot: string,
  manifest: WorkflowContextManifestReference,
): Promise<void> {
  if (!isAbsolute(manifest.manifestPath)) {
    throw new WorkflowRuntimeError(
      "CONTEXT_CLEANUP_FAILED",
      "host",
      "Context manifest path is not absolute.",
    );
  }
  const root = dirname(resolve(manifest.manifestPath));
  const ownedRoot = resolve(runRoot);
  if (root === ownedRoot || !isWithin(ownedRoot, root)) {
    throw new WorkflowRuntimeError(
      "CONTEXT_CLEANUP_FAILED",
      "host",
      "Context cleanup escaped the run root.",
    );
  }
  await makeTreeRemovable(root);
  await rm(root, { recursive: true, force: true });
}
class ActivationFailure extends Error {
  readonly activation: NodeActivation;
  readonly error: NodeErrorRecord;

  constructor(activation: NodeActivation, error: NodeErrorRecord) {
    super(error.message);
    this.name = "ActivationFailure";
    this.activation = activation;
    this.error = error;
  }
}

interface NodeTaskCompletion {
  readonly nodeId: string;
  readonly failure: NodeErrorRecord | null;
  readonly cancelled: boolean;
}

class RuntimeExecution {
  readonly #options: WorkflowRuntimeOptions;
  readonly #clock: WorkflowRuntimeClock;
  readonly #nodes: ReadonlyMap<string, WorkflowNodePlan>;
  readonly #reader: RuntimeResultReader;
  readonly #store: NodeResultStore;
  readonly #transformRegistry: TransformRegistry;
  readonly #diffLineIndex: LineRangeIndex;
  readonly #route: WorkflowRunRoute;
  readonly #snapshot: WorkflowRunSnapshot;
  readonly #warnings: string[] = [];
  readonly #cleanupErrors: NodeErrorRecord[] = [];
  readonly #resolvedOutputsByNode = new Map<
    string,
    readonly ResolvedWorkflowOutput[]
  >();
  readonly #resolvedOutputKeys = new Set<string>();
  readonly #executedNodeIds = new Set<string>();
  readonly #seenStageRoots = new Set<string>();
  readonly #seenResultSockets = new Set<string>();
  readonly #maxParallelNodes: number;
  readonly #failFastController = new AbortController();
  readonly #deadlineController = new AbortController();
  readonly #signal: AbortSignal;
  #contextManifest: WorkflowContextManifestReference | null = null;
  #workflowDeadlineAt = 0;
  #currentPlan: WorkflowPlan | undefined;

  constructor(plan: WorkflowPlan, options: WorkflowRuntimeOptions) {
    this.#options = options;
    this.#clock = options.clock ?? DEFAULT_CLOCK;
    this.#nodes = new Map(plan.nodes.map((node) => [node.id, node]));
    this.#maxParallelNodes = options.maxParallelNodes ?? 1;
    this.#signal = AbortSignal.any([
      options.signal,
      this.#failFastController.signal,
      this.#deadlineController.signal,
    ]);
    this.#store =
      options.store ??
      new NodeResultStore({
        runRoot: options.runRoot,
        workflowRunId: options.workflowRunId,
        workflowId: plan.workflowId,
        workflowVersion: plan.workflowVersion,
      });
    this.#reader = new RuntimeResultReader(this.#store, this.#nodes);
    this.#transformRegistry = options.transformRegistry ?? TRANSFORM_REGISTRY;
    this.#route = Object.freeze({
      backend: options.route.backend,
      model: options.route.model,
    });
    this.#snapshot = Object.freeze({ ...options.snapshot });
    const sourceDiffIndex =
      options.diffLineIndex ?? new Map<string, readonly LineRange[]>();
    this.#diffLineIndex = new Map(
      [...sourceDiffIndex.entries()].map(([path, ranges]) => [
        path,
        Object.freeze(ranges.map((range) => Object.freeze({ ...range }))),
      ]),
    );
  }

  async run(plan: WorkflowPlan): Promise<WorkflowRunResult> {
    this.validatePlan(plan);
    if (
      this.#store.workflowId !== plan.workflowId ||
      this.#store.workflowVersion !== plan.workflowVersion ||
      this.#store.workflowRunId !== this.#options.workflowRunId
    ) {
      throw new WorkflowRuntimeError(
        "RUNTIME_STORE_MISMATCH",
        "host",
        "The supplied store does not match the workflow.",
      );
    }
    this.#currentPlan = plan;
    const startedAt = this.#clock.now();
    const startedAtIso = this.#clock.nowIso();
    this.#workflowDeadlineAt = computeWorkflowDeadline(
      plan,
      startedAt,
      this.#options.workflowTimeoutSeconds,
    );
    await this.createPendingNodes(plan);
    let failure: NodeErrorRecord | null = null;
    let cancelled = false;

    const timer = this.#clock.schedule(
      () => this.#deadlineController.abort(WORKFLOW_DEADLINE_EXPIRED),
      Math.max(0, this.#workflowDeadlineAt - this.#clock.now()),
    );
    const onInvocationAbort = this.#options.onInvocationAbort;
    if (onInvocationAbort) {
      if (this.#signal.aborted) onInvocationAbort();
      else
        this.#signal.addEventListener("abort", onInvocationAbort, {
          once: true,
        });
    }
    const pending = new Set(plan.evaluationOrder);
    const active = new Map<string, Promise<NodeTaskCompletion>>();
    try {
      while (pending.size > 0 || active.size > 0) {
        if (this.#options.signal.aborted) {
          cancelled = true;
          failure ??= cancelledError();
          this.#failFastController.abort();
        }

        if (
          !cancelled &&
          failure === null &&
          active.size < this.#maxParallelNodes
        ) {
          if (
            this.#deadlineController.signal.aborted ||
            this.#clock.now() >= this.#workflowDeadlineAt
          ) {
            failure = timeoutRecord();
            this.#deadlineController.abort(WORKFLOW_DEADLINE_EXPIRED);
          } else {
            const next = await this.nextReadyNode(pending);
            if (this.#signal.aborted) continue;
            if (next.failure !== null) {
              failure ??= next.failure;
              this.#failFastController.abort();
            } else if (next.node !== null && next.activation !== null) {
              const node = next.node;
              try {
                await this.#store.markReady(node.id, next.activation);
                this.#executedNodeIds.add(node.id);
                this.#options.runtimeHooks?.afterNodeReady?.(node.id);
                pending.delete(node.id);
                active.set(node.id, this.runNodeTask(node));
                continue;
              } catch (error) {
                pending.delete(node.id);
                const record = await this.failNodeError(node.id, error);
                this.logTerminal(await this.readMetaOrThrow(node.id));
                failure ??= record;
                this.#failFastController.abort();
              }
            }
          }
        }

        if (active.size === 0) {
          if (failure === null && !cancelled && pending.size > 0) {
            failure = runtimeError(
              "DEPENDENCY_DEADLOCK",
              "host",
              "No pending node became ready in the compiled workflow.",
            );
          }
          break;
        }

        const completion = await Promise.race(active.values());
        active.delete(completion.nodeId);
        if (completion.failure !== null) {
          failure ??=
            this.#signal.reason === WORKFLOW_DEADLINE_EXPIRED
              ? timeoutRecord()
              : completion.failure;
          this.#failFastController.abort();
        }
        if (completion.cancelled && this.#options.signal.aborted) {
          cancelled = true;
          failure ??= completion.failure ?? cancelledError();
        }
      }
    } finally {
      timer.cancel();
      if (onInvocationAbort)
        this.#signal.removeEventListener("abort", onInvocationAbort);
    }
    if (this.#contextManifest !== null) {
      try {
        await (
          this.#options.cleanupContext ??
          ((manifest) =>
            removeOwnedContextManifest(this.#options.runRoot, manifest))
        )(this.#contextManifest);
      } catch {
        const cleanupError = runtimeError(
          "CONTEXT_CLEANUP_FAILED",
          "host",
          "Run-owned context cleanup failed.",
        );
        this.#cleanupErrors.push(cleanupError);
        this.#warnings.push("Run-owned context cleanup failed.");
        if (failure === null) failure = cleanupError;
      }
    }

    const nodes = await Promise.all(
      plan.evaluationOrder.map((nodeId) => this.#store.readMeta(nodeId)),
    );
    const failedNode = nodes.find(({ status }) => status === "failed");
    const cancelledNode = nodes.find(({ status }) => status === "cancelled");
    const pendingNodes = nodes.filter(
      ({ status }) => !isTerminalStatus(status),
    );
    if (
      this.#options.signal.aborted ||
      (failure === null && cancelledNode !== undefined)
    ) {
      cancelled = true;
    }
    if (
      failure === null &&
      failedNode?.error !== null &&
      failedNode?.error !== undefined
    ) {
      failure = failedNode.error;
    }
    const status: WorkflowRunStatus = cancelled
      ? "cancelled"
      : failure !== null || failedNode !== undefined || pendingNodes.length > 0
        ? "failed"
        : "succeeded";
    if (status === "cancelled" && failure === null) failure = cancelledError();
    const finishedAt = this.#clock.now();
    const result: WorkflowRunResult = {
      version: 1,
      workflowRunId: this.#options.workflowRunId,
      workflowId: plan.workflowId,
      workflowVersion: plan.workflowVersion,
      planDigest: plan.digest,
      status,
      serial: this.#maxParallelNodes === 1,
      route: this.#route,
      startedAt: startedAtIso,
      finishedAt: this.#clock.nowIso(),
      durationMs: Math.max(0, finishedAt - startedAt),
      executedNodeIds: Object.freeze(
        plan.evaluationOrder.filter((nodeId) =>
          this.#executedNodeIds.has(nodeId),
        ),
      ),
      maxParallelNodes: this.#maxParallelNodes,
      unstartedNodeIds: Object.freeze(
        nodes
          .filter(({ status: nodeStatus }) => nodeStatus === "pending")
          .map(({ nodeId }) => nodeId),
      ),
      contextManifest: this.#contextManifest,
      nodes: Object.freeze(nodes),
      failure,
      warnings: Object.freeze([...this.#warnings]),
      cleanupErrors: Object.freeze([...this.#cleanupErrors]),
    };
    return deepFreezeWorkflowPlan(result);
  }

  private validatePlan(plan: WorkflowPlan): void {
    if (
      plan.execution.mode !== "serial-topological" ||
      plan.execution.failFast !== true
    ) {
      throw new WorkflowRuntimeError(
        "UNSUPPORTED_EXECUTION_MODE",
        "host",
        "Only serial fail-fast workflows are supported.",
      );
    }
    for (const node of plan.nodes) {
      if (
        node.type !== "agent" &&
        node.type !== "reduce" &&
        node.type !== "publish"
      ) {
        throw new WorkflowRuntimeError(
          "UNSUPPORTED_NODE_TYPE",
          "host",
          "The workflow contains an unsupported node type.",
        );
      }
    }
    if (plan.evaluationOrder.length !== plan.nodes.length) {
      throw new WorkflowRuntimeError(
        "RUNTIME_PLAN_INVALID",
        "host",
        "The evaluation order does not cover every node.",
      );
    }
    const ids = new Set(plan.nodes.map(({ id }) => id));
    if (
      new Set(plan.evaluationOrder).size !== plan.evaluationOrder.length ||
      plan.evaluationOrder.some((id) => !ids.has(id))
    ) {
      throw new WorkflowRuntimeError(
        "RUNTIME_PLAN_INVALID",
        "host",
        "The evaluation order contains duplicate or unknown nodes.",
      );
    }
    for (const node of plan.nodes) {
      const dependencies = new Set(node.dependencies);
      if (
        dependencies.size !== node.dependencies.length ||
        node.dependencies.some(
          (dependency) => dependency === node.id || !ids.has(dependency),
        )
      ) {
        throw new WorkflowRuntimeError(
          "RUNTIME_PLAN_INVALID",
          "host",
          "A node dependency is duplicate, self-targeting, or unknown.",
        );
      }
      if (node.when === undefined) continue;
      const referenced = [
        ...conditionResultReferences(node.when).map(({ nodeId }) => nodeId),
        ...conditionNodeStatuses(node.when),
      ];
      if (
        referenced.some(
          (referenceNode) =>
            referenceNode === node.id ||
            !ids.has(referenceNode) ||
            !dependencies.has(referenceNode),
        )
      ) {
        throw new WorkflowRuntimeError(
          "RUNTIME_PLAN_INVALID",
          "host",
          "A node condition reference is self-targeting, unknown, or not declared as a dependency.",
        );
      }
    }
    if (
      !Number.isSafeInteger(plan.limits.workflowTimeoutSeconds) ||
      plan.limits.workflowTimeoutSeconds <= 0
    ) {
      throw new WorkflowRuntimeError(
        "RUNTIME_PLAN_INVALID",
        "host",
        "The workflow timeout limit is invalid.",
      );
    }
    if (
      !Number.isSafeInteger(this.#maxParallelNodes) ||
      this.#maxParallelNodes < 1 ||
      this.#maxParallelNodes > 8
    ) {
      throw new WorkflowRuntimeError(
        "RUNTIME_PLAN_INVALID",
        "host",
        "The maximum parallel node count must be from 1 to 8.",
      );
    }
    if (
      this.#options.maxAttempts !== undefined &&
      (!Number.isSafeInteger(this.#options.maxAttempts) ||
        this.#options.maxAttempts <= 0)
    ) {
      throw new WorkflowRuntimeError(
        "RUNTIME_PLAN_INVALID",
        "host",
        "The maximum attempt count is invalid.",
      );
    }
    if (
      !this.#route.backend ||
      (this.#route.model !== null && typeof this.#route.model !== "string")
    ) {
      throw new WorkflowRuntimeError(
        "RUNTIME_ROUTE_INVALID",
        "host",
        "The run-level backend route is invalid.",
      );
    }
  }

  private async createPendingNodes(plan: WorkflowPlan): Promise<void> {
    for (const nodeId of plan.evaluationOrder) {
      const node = this.#nodes.get(nodeId)!;
      try {
        await this.#store.createNode({
          nodeId,
          nodeType: node.type,
          dependencies: node.dependencies,
        });
      } catch (error) {
        throw new WorkflowRuntimeError(
          "RUNTIME_STORE_ERROR",
          "host",
          error instanceof NodeResultStoreError
            ? `Node state could not be created: ${error.code}.`
            : "Node state could not be created.",
        );
      }
    }
  }
  private async nextReadyNode(pending: Set<string>): Promise<{
    readonly node: WorkflowNodePlan | null;
    readonly activation: NodeActivation | null;
    readonly failure: NodeErrorRecord | null;
  }> {
    for (const nodeId of pending) {
      if (this.#signal.aborted) break;
      const node = this.#nodes.get(nodeId)!;
      try {
        const dependencies = await Promise.all(
          node.dependencies.map(async (dependency) => {
            try {
              return await this.#store.readMeta(dependency);
            } catch {
              throw new NodeExecutionFailure(
                runtimeError(
                  "DEPENDENCY_UNAVAILABLE",
                  "activation",
                  "A node dependency is unavailable.",
                ),
              );
            }
          }),
        );
        if (dependencies.some(({ status }) => !isTerminalStatus(status))) {
          continue;
        }
        if (
          dependencies.some(
            ({ status }) => status === "failed" || status === "cancelled",
          )
        ) {
          const record = runtimeError(
            "DEPENDENCY_UNAVAILABLE",
            "activation",
            "A node dependency did not succeed.",
          );
          await this.failNode(node.id, record);
          this.logTerminal(await this.readMetaOrThrow(node.id));
          pending.delete(node.id);
          return { node: null, activation: null, failure: record };
        }
        const activation = await this.evaluateActivation(node);
        if (this.#signal.aborted) break;
        if (!activation.result) {
          const skipped = await this.#store.skip(
            node.id,
            activation.activation,
          );
          this.logTerminal(skipped);
          pending.delete(node.id);
          continue;
        }
        return {
          node,
          activation: activation.activation,
          failure: null,
        };
      } catch (error) {
        const record = await this.failNodeError(node.id, error);
        this.logTerminal(await this.readMetaOrThrow(node.id));
        pending.delete(node.id);
        return { node: null, activation: null, failure: record };
      }
    }
    return { node: null, activation: null, failure: null };
  }

  private async runNodeTask(
    node: WorkflowNodePlan,
  ): Promise<NodeTaskCompletion> {
    try {
      const outcome = await this.runAttempts(node);
      if (outcome.status === "integrity-failed") {
        return {
          nodeId: node.id,
          failure: outcome.error,
          cancelled: false,
        };
      }
      if (outcome.status === "cancelled") {
        return {
          nodeId: node.id,
          failure: outcome.error ?? cancelledError(),
          cancelled: true,
        };
      }
      if (outcome.status === "failed") {
        return {
          nodeId: node.id,
          failure:
            outcome.error ??
            runtimeError(
              "NODE_EXECUTION_FAILED",
              "execution",
              "The node failed without a structured error.",
            ),
          cancelled: false,
        };
      }
      if (outcome.cleanupError !== undefined) {
        return {
          nodeId: node.id,
          failure: outcome.cleanupError,
          cancelled: false,
        };
      }
      await this.collectResolvedOutputs(node.id);
      return { nodeId: node.id, failure: null, cancelled: false };
    } catch (error) {
      return {
        nodeId: node.id,
        failure: await this.failNodeError(node.id, error),
        cancelled: false,
      };
    } finally {
      this.logTerminal(await this.readMetaOrThrow(node.id));
    }
  }

  private logTerminal(meta: NodeMeta): void {
    if (!isTerminalStatus(meta.status)) return;
    const duration =
      meta.timing.executionMs !== null
        ? ` duration_ms=${meta.timing.executionMs}`
        : "";
    const error =
      meta.error === null
        ? ""
        : ` error=${/^[A-Z][A-Z0-9_]{0,79}$/.test(meta.error.code) ? meta.error.code : "UNKNOWN"} phase=${meta.error.phase}`;
    const reason = meta.status === "skipped" ? " reason=when" : "";
    console.log(
      `[workflow] node=${meta.nodeId} type=${meta.nodeType} event=${meta.status} attempt=${meta.currentAttempt}${duration}${error}${reason}`,
    );
  }

  private cancellationRecord(): NodeErrorRecord {
    return this.#signal.reason === WORKFLOW_DEADLINE_EXPIRED
      ? timeoutRecord()
      : cancelledError();
  }

  private async failNodeError(
    nodeId: string,
    error: unknown,
  ): Promise<NodeErrorRecord> {
    if (error instanceof ActivationFailure) {
      await this.failNode(nodeId, error.error, error.activation);
      return error.error;
    }
    if (error instanceof NodeExecutionFailure) {
      await this.failNode(nodeId, error.error);
      return error.error;
    }
    if (error instanceof WorkflowRuntimeError) {
      const record = runtimeError(
        error.code,
        error.phase,
        error.message,
        error.retryable,
      );
      await this.failNode(nodeId, record);
      return record;
    }
    const record = normalizeError(error, "host");
    await this.failNode(nodeId, record);
    return record;
  }

  private async evaluateActivation(node: WorkflowNodePlan): Promise<{
    readonly activation: NodeActivation;
    readonly result: boolean;
  }> {
    if (node.when === undefined) {
      return Object.freeze({
        activation: Object.freeze({
          evaluated: true,
          result: true,
          evaluatedAt: this.#clock.nowIso(),
          reason: "always",
          conditionDigest: null,
        }),
        result: true,
      });
    }
    const evaluatedAt = this.#clock.nowIso();
    const conditionDigest = sha256(canonicalWorkflowPlanJson(node.when));
    try {
      const result = await this.#reader.evaluate(node.when);
      return Object.freeze({
        activation: Object.freeze({
          evaluated: true,
          result,
          evaluatedAt,
          reason: "when",
          conditionDigest,
        }),
        result,
      });
    } catch (error) {
      const record =
        error instanceof NodeExecutionFailure
          ? error.error
          : error instanceof WorkflowRuntimeError
            ? runtimeError(
                error.code,
                "activation",
                error.message,
                error.retryable,
              )
            : runtimeError(
                "ACTIVATION_INVALID",
                "activation",
                "The node activation failed.",
              );
      throw new ActivationFailure(
        Object.freeze({
          evaluated: true,
          result: null,
          evaluatedAt,
          reason: "when",
          conditionDigest,
        }),
        record,
      );
    }
  }

  private async runAttempts(
    node: WorkflowNodePlan,
  ): Promise<NodeAttemptOutcome> {
    let attemptKind: NodeAttemptKind = "initial";
    while (true) {
      if (this.#signal.aborted) {
        return await this.cancelNode(node.id, this.cancellationRecord());
      }
      const started = this.#clock.now();
      const deadline = computeAttemptDeadline(
        started,
        this.#workflowDeadlineAt,
      );
      if (deadline.timeoutMs <= 0) {
        this.#deadlineController.abort(WORKFLOW_DEADLINE_EXPIRED);
        return await this.cancelNode(node.id, this.cancellationRecord());
      }
      let attemptIndex: number;
      try {
        const meta = await this.#store.beginAttempt(node.id, {
          kind: attemptKind,
          backend: node.type === "agent" ? this.#route.backend : null,
        });
        attemptIndex = meta.currentAttempt;
        if (attemptKind === "initial") {
          console.log(
            `[workflow] node=${node.id} type=${node.type} event=started attempt=${attemptIndex}`,
          );
        }
      } catch (error) {
        const record = normalizeError(error, "execution");
        await this.failNode(node.id, record);
        return Object.freeze({ status: "failed", error: record });
      }

      let outcome: NodeAttemptOutcome;
      try {
        outcome =
          node.type === "agent"
            ? await this.runAgentAttempt(
                node,
                attemptIndex,
                attemptKind,
                deadline,
              )
            : node.type === "reduce"
              ? await this.runReduceAttempt(
                  node,
                  attemptIndex,
                  attemptKind,
                  deadline,
                )
              : await this.runPublishAttempt(
                  node,
                  attemptIndex,
                  attemptKind,
                  deadline,
                );
      } catch (error) {
        if (error instanceof PostCommitIntegrityFailure) {
          return Object.freeze({
            status: "integrity-failed" as const,
            error: error.error,
          });
        }
        const record =
          error instanceof NodeExecutionFailure
            ? error.error
            : error instanceof WorkflowRuntimeError
              ? runtimeError(
                  error.code,
                  error.phase,
                  error.message,
                  error.retryable,
                )
              : normalizeError(error, "execution");
        if (this.#signal.aborted) {
          return await this.cancelNode(node.id, this.cancellationRecord());
        }
        outcome = await this.failNode(node.id, record);
      }
      if (
        outcome.status !== "failed" ||
        this.#signal.aborted ||
        this.#options.maxAttempts === undefined
      ) {
        return outcome;
      }
      if (
        attemptIndex >= this.#options.maxAttempts ||
        this.#options.retryPolicy === undefined
      ) {
        return outcome;
      }
      const { retryPolicy } = this.#options;
      const error =
        outcome.error ??
        runtimeError("NODE_EXECUTION_FAILED", "execution", "The node failed.");
      if (
        error.code === "RESULT_MISSING_RESULT" ||
        error.code === "RESULT_INVALID_ITEM" ||
        error.code === "UNCOMMITTED_CHANGES"
      ) {
        return outcome;
      }
      let retry = false;
      try {
        const decided = await runAbortable({
          parent: this.#signal,
          operation: async () => {
            retry = await retryPolicy({ node, attemptIndex, error });
          },
        });
        if (!decided || !retry) return outcome;
      } catch {
        return outcome;
      }
      attemptKind = "retry";
    }
  }
  private async runAgentAttempt(
    node: WorkflowAgentNodePlan,
    attemptIndex: number,
    attemptKind: NodeAttemptKind,
    deadline: WorkflowRuntimeDeadline,
  ): Promise<NodeAttemptOutcome> {
    const canonical = assertSingleCanonicalOutput(node);
    const resolver = this.#options.resolveAgentResult;
    const environmentFactory = this.#options.prepareAgentEnvironment;
    const executor = this.#options.agentExecutor;
    if (
      resolver === undefined ||
      environmentFactory === undefined ||
      executor === undefined
    ) {
      throw new NodeExecutionFailure(
        runtimeError(
          "UNSUPPORTED_NODE_EXECUTOR",
          "host",
          "The agent node executor is not configured.",
        ),
      );
    }
    let environment: NodeExecutionContextPlan | undefined;
    let lifecycle:
      | NodeResultMcpLifecycle<unknown, unknown, unknown, unknown>
      | undefined;
    let cleanupError: NodeErrorRecord | undefined;
    let resourceSetup: Promise<unknown> | undefined;
    let completed: boolean;
    try {
      completed = await runAbortable({
        parent: this.#signal,
        ...(this.#options.runtimeHooks?.afterCancellationListenerAttached ===
        undefined
          ? {}
          : {
              afterCancellationListenerAttached:
                this.#options.runtimeHooks.afterCancellationListenerAttached,
            }),
        operation: async (signal) => {
          const resultBinding = await resolver({
            plan: this.#currentPlan!,
            node,
            outputName: canonical.name,
            contractId: canonical.output.contractId,
          });
          if (resultBinding.contract.id !== canonical.output.contractId) {
            throw new NodeExecutionFailure(
              runtimeError(
                "NODE_OUTPUT_CONTRACT_MISMATCH",
                "host",
                "The agent result contract does not match the compiled output.",
              ),
            );
          }

          signal.throwIfAborted();
          const setup = (async () => {
            const preparation = await environmentFactory({
              plan: this.#currentPlan!,
              node,
              attemptIndex,
              attemptKind,
              backend: this.#route.backend,
              runRoot: this.#options.runRoot,
              runtimeRoot: this.#options.runtimeRoot,
              snapshot: this.#snapshot,
              resolvedOutputs: this.orderedResolvedOutputs(),
              deadline,
              signal,
            });
            environment = preparation.environment;
            await this.validateEnvironment(environment, node, attemptIndex);
            this.acceptContextManifest(preparation.contextManifest);
            signal.throwIfAborted();
            lifecycle = new NodeResultMcpLifecycle<
              unknown,
              unknown,
              unknown,
              unknown
            >({
              store: this.#store,
              nodeId: node.id,
              attemptIndex,
              observe: this.#options.sessionObserver?.(node.id, attemptIndex),
              socketPath: environment.resultSocket,
              outputName: canonical.name,
              contract: resultBinding.contract,
              binding: resultBinding.binding,
              ...(resultBinding.limits === undefined
                ? {}
                : { limits: resultBinding.limits }),
              ...(this.#options.agentTransportFactory === undefined
                ? {}
                : { transportFactory: this.#options.agentTransportFactory }),
              ...(this.#options.agentIdleTimeoutMs === undefined
                ? {}
                : { idleTimeoutMs: this.#options.agentIdleTimeoutMs }),
              now: () => this.#clock.nowIso(),
            });
            await lifecycle.start();
            signal.throwIfAborted();
            await lifecycle.openTrustedTurn("initial");
            return { environment, lifecycle };
          })();
          resourceSetup = setup;
          const prepared = await setup;
          signal.throwIfAborted();
          const {
            environment: executionEnvironment,
            lifecycle: resultLifecycle,
          } = prepared;
          const request: WorkflowAgentExecutionRequest = {
            plan: this.#currentPlan!,
            node,
            route: this.#route,
            attemptIndex,
            attemptKind,
            environment: executionEnvironment,
            contextManifest: this.#contextManifest,
            resolvedOutputs: this.orderedResolvedOutputs(),
            lifecycle: resultLifecycle,
            store: this.#store,
            resume: undefined,
            signal,
            deadline,
          };
          const validateAndFinalize = async (
            turnRequest: WorkflowAgentExecutionRequest,
          ): Promise<void> => {
            signal.throwIfAborted();
            await executor.validateTurn?.(turnRequest);
            try {
              await resultLifecycle.finalize(signal);
            } catch (error) {
              if (resultResumeCode(error) !== undefined) throw error;
              await this.throwFinalizeFailure(node.id, attemptIndex, error);
            }
          };
          const turn = await executor.execute(request);
          this.assertTurnOutcome(turn);
          try {
            await validateAndFinalize(request);
          } catch (error) {
            const dirty =
              error instanceof WorkflowRuntimeError &&
              error.code === "UNCOMMITTED_CHANGES";
            const code: AgentResumeErrorCode | undefined = dirty
              ? "UNCOMMITTED_CHANGES"
              : resultResumeCode(error);
            if (code === undefined) throw error;
            const prompt = node.agent.resume?.prompts[code];
            const decision = resumeEligibility({
              remaining: node.agent.resume?.maxResumes ?? 0,
              configured: prompt !== undefined,
              session: turn.session,
              backend: request.route.backend,
              expired: this.#clock.now() >= deadline.workflowDeadlineAt,
              signal,
            });
            const event: Omit<
              NodeResultMcpDiagnosticEvent,
              "type" | "at" | "phase" | "resumeCount"
            > = {
              errorCode: code,
              originalErrorCode: dirty
                ? code
                : (error as ResultServiceError).code,
              ...(prompt === undefined ? {} : { promptId: prompt.id }),
              ...(dirty && error.dirtyPaths !== undefined
                ? { dirtyPaths: error.dirtyPaths }
                : {}),
            };
            if (
              decision !== "eligible" ||
              prompt === undefined ||
              turn.session === undefined
            ) {
              resultLifecycle.recordResumeEvent({
                ...event,
                decision,
                phase: "skipped",
                resumeCount: 0,
              });
              if (dirty) throw error;
              return await this.throwFinalizeFailure(
                node.id,
                attemptIndex,
                error,
              );
            }
            const correction = {
              code,
              prompt,
              // Never promote validator messages or user-supplied keys to Host instructions.
              issuePaths:
                error instanceof ResultServiceError
                  ? error.issues
                      .map((i) => i.path)
                      .filter((path) =>
                        /^(?:items?|item\.(?:prTitle|prBody|summary|report|plan|body))$/.test(
                          path,
                        ),
                      )
                      .slice(0, 10)
                  : [],
            };
            const resumeRequest: WorkflowAgentExecutionRequest = {
              ...request,
              resume: turn.session,
              correction,
            };
            await this.#store.recordResume(node.id);
            resultLifecycle.recordResumeEvent({
              ...event,
              phase: "started",
              resumeCount: 1,
            });
            try {
              await resultLifecycle.openTrustedTurn("resume");
              signal.throwIfAborted();
              this.assertTurnOutcome(await executor.execute(resumeRequest));
              await validateAndFinalize(resumeRequest);
              resultLifecycle.recordResumeEvent({
                ...event,
                phase: "succeeded",
                resumeCount: 1,
              });
            } catch (resumeError) {
              const secondCode = resultResumeCode(resumeError);
              const secondDirty =
                resumeError instanceof WorkflowRuntimeError &&
                resumeError.code === "UNCOMMITTED_CHANGES";
              resultLifecycle.recordResumeEvent({
                ...event,
                phase: "failed",
                resumeCount: 1,
                ...(secondCode === undefined && !secondDirty
                  ? {}
                  : {
                      decision: "budget-exhausted",
                      errorCode: secondDirty ? resumeError.code : secondCode!,
                      originalErrorCode: (
                        resumeError as ResultServiceError | WorkflowRuntimeError
                      ).code,
                    }),
                ...(secondDirty && resumeError.dirtyPaths !== undefined
                  ? { dirtyPaths: resumeError.dirtyPaths }
                  : {}),
              });
              if (secondCode !== undefined)
                await this.throwFinalizeFailure(
                  node.id,
                  attemptIndex,
                  resumeError,
                );
              throw resumeError;
            }
          }
          return undefined;
        },
      });
    } finally {
      await resourceSetup?.catch(() => undefined);
      if (lifecycle !== undefined) await lifecycle.close().catch(() => {});
      if (environment !== undefined) {
        try {
          await environment.cleanup();
        } catch {
          cleanupError = runtimeError(
            "NODE_CLEANUP_FAILED",
            "host",
            "Attempt environment cleanup failed.",
          );
          this.#cleanupErrors.push(cleanupError);
          this.#warnings.push(
            `${node.id} attempt ${attemptIndex} cleanup failed.`,
          );
        }
      }
    }
    const outcome = await this.completeAttempt(
      node.id,
      attemptIndex,
      completed,
    );
    return cleanupError === undefined
      ? outcome
      : Object.freeze({ ...outcome, cleanupError });
  }

  private async throwFinalizeFailure(
    nodeId: string,
    attemptIndex: number,
    cause: unknown,
  ): Promise<never> {
    const meta = await this.readMetaOrThrow(nodeId);
    if (meta.status === "succeeded" && meta.currentAttempt === attemptIndex) {
      throw new PostCommitIntegrityFailure(
        runtimeError(
          "NODE_POST_COMMIT_INTEGRITY_FAILED",
          "finalize",
          "The node committed succeeded meta but failed post-commit output verification.",
        ),
      );
    }
    throw new NodeExecutionFailure(normalizeError(cause, "finalize"));
  }

  private assertTurnOutcome(turn: NodeResultMcpTurnOutcome): void {
    if (turn.status === "cancelled") throw new AttemptCancelled();
    if (turn.status === "timed_out") {
      throw new NodeExecutionFailure(timeoutRecord());
    }
    if (turn.status !== "success") {
      throw new NodeExecutionFailure(
        runtimeError(
          "RESULT_EXECUTION_FAILED",
          "execution",
          "The agent turn did not complete successfully.",
          true,
        ),
      );
    }
  }

  private async validateEnvironment(
    environment: NodeExecutionContextPlan,
    node: WorkflowAgentNodePlan,
    attemptIndex: number,
  ): Promise<void> {
    if (
      environment.status !== "ready" ||
      environment.nodeId !== node.id ||
      environment.attempt !== attemptIndex ||
      environment.backend !== this.#route.backend ||
      typeof environment.cleanup !== "function"
    ) {
      environmentFailure("The attempt environment identity is invalid.");
    }
    const runRoot = await canonicalDirectory(this.#options.runRoot);
    const expectedRuntimeRoot = await canonicalPathWithin(
      this.#options.runtimeRoot,
      "directory",
      [runRoot],
    );
    if (!samePath(environment.runtimeRoot, expectedRuntimeRoot)) {
      environmentFailure("The runtime root does not match the Host root.");
    }
    const expectedStageRoot = join(
      runRoot,
      "stages",
      node.id,
      `attempt-${attemptIndex}`,
    );
    const stageRoot = await canonicalPathWithin(
      environment.stageRoot,
      "directory",
      [runRoot],
    );
    if (
      this.#seenStageRoots.has(stageRoot) ||
      this.#seenResultSockets.has(environment.resultSocket)
    ) {
      throw new NodeExecutionFailure(
        runtimeError(
          "ATTEMPT_RESOURCE_CONFLICT",
          "context",
          "Attempt resources must be unique.",
        ),
      );
    }
    if (!samePath(stageRoot, expectedStageRoot)) {
      environmentFailure(
        "The stage root does not match the owned attempt path.",
      );
    }
    const expectedDirectories = {
      homeRoot: join(stageRoot, "home"),
      tempRoot: join(stageRoot, "temp"),
      ipcDirectory: join(stageRoot, "ipc"),
      worktreeRoot: join(stageRoot, "worktree"),
      diagnosticsDirectory: join(stageRoot, "diagnostics"),
    } as const;
    for (const [name, expected] of Object.entries(expectedDirectories)) {
      const actual = await canonicalPathWithin(
        environment[name as keyof typeof expectedDirectories],
        "directory",
        [stageRoot],
      );
      if (!samePath(actual, expected)) {
        environmentFailure(`The ${name} does not match its owned stage path.`);
      }
    }
    const expectedSocket = join(environment.ipcDirectory, "result.sock");
    if (
      !isAbsolute(environment.resultSocket) ||
      !samePath(resolve(environment.resultSocket), expectedSocket)
    ) {
      environmentFailure(
        "The Result MCP socket is outside its owned IPC directory.",
      );
    }
    const allowedSourceRoots = [runRoot];
    for (const sourceRoot of this.#options.environmentSourceRoots ?? []) {
      allowedSourceRoots.push(await canonicalDirectory(sourceRoot));
    }
    try {
      if (
        canonicalWorkflowPlanJson(environment.mounts) !==
        canonicalWorkflowPlanJson(environment.context.mounts)
      ) {
        environmentFailure("The Agent mounts do not match the context view.");
      }
    } catch (error) {
      if (error instanceof NodeExecutionFailure) throw error;
      environmentFailure("The Agent mounts are not canonical JSON.");
    }
    const mountedTargets = new Set<string>();
    const writable = node.agent.sandbox === "workspace-write";
    if (environment.sandbox !== node.agent.sandbox) {
      environmentFailure(
        "The Agent environment does not match the planned sandbox.",
      );
    }
    const resultFileTargets = new Set(
      environment.context.resultFiles.map(({ target }) => target),
    );
    for (const mount of environment.context.mounts) {
      if (!mount.readOnly) {
        environmentFailure("An injected Agent mount must be read-only.");
      }
      const fixedDirectoryTarget =
        mount.kind === "directory" &&
        (mount.scope === "head" ||
          mount.scope === "base" ||
          mount.scope === "diff")
          ? WORKFLOW_CONTEXT_TARGETS[mount.scope]
          : writable &&
              mount.kind === "directory" &&
              mount.scope === "context" &&
              samePath(mount.source, join(runRoot, "issue-context"))
            ? WORKFLOW_CONTEXT_TARGETS.context
            : undefined;
      if (writable && mount.scope !== "context") {
        environmentFailure(
          "Worktree environments only accept Host issue context mounts.",
        );
      }
      const resultFileTarget =
        mount.kind === "file" &&
        mount.scope === "context" &&
        resultFileTargets.has(mount.target);
      if (
        (fixedDirectoryTarget === undefined && !resultFileTarget) ||
        (fixedDirectoryTarget !== undefined &&
          mount.target !== fixedDirectoryTarget) ||
        mountedTargets.has(mount.target)
      ) {
        environmentFailure("An injected Agent mount target is invalid.");
      }
      mountedTargets.add(mount.target);
      await canonicalPathWithin(mount.source, mount.kind, allowedSourceRoots);
    }
    for (const file of environment.context.resultFiles) {
      await canonicalPathWithin(file.source, "file", allowedSourceRoots);
      const relativeTarget = posix.relative(
        `${WORKFLOW_CONTEXT_TARGETS.context}/nodes`,
        file.target,
      );
      const targetSegments = relativeTarget.split("/");
      if (
        !file.target.startsWith(`${WORKFLOW_CONTEXT_TARGETS.context}/nodes/`) ||
        targetSegments.length !== 2 ||
        targetSegments[0] === "." ||
        targetSegments[0] === ".." ||
        targetSegments[1] === "." ||
        targetSegments[1] === ".." ||
        !targetSegments[1]?.endsWith(".json") ||
        targetSegments[1] === "meta.json" ||
        !mountedTargets.has(file.target)
      ) {
        environmentFailure("An injected result mount target is invalid.");
      }
      mountedTargets.add(file.target);
    }
    for (const skill of environment.skills) {
      await canonicalPathWithin(skill.sourcePath, "file", allowedSourceRoots);
      const segments = skill.relativePath.split("/");
      if (
        segments.length < 4 ||
        segments[0] !== ".agents" ||
        segments[1] !== "skills" ||
        segments.some(
          (segment) =>
            segment.length === 0 ||
            segment === "." ||
            segment === ".." ||
            segment.includes("\\") ||
            segment.includes("\0"),
        )
      ) {
        environmentFailure("An installed skill path is invalid.");
      }
      const installedPath = join(environment.homeRoot, ...segments);
      await canonicalPathWithin(installedPath, "file", [environment.homeRoot]);
    }
    const cwdMatchesMount =
      environment.context.mounts.some(
        ({ kind, target }) =>
          kind === "directory" && target === environment.cwd,
      ) ||
      (writable && environment.cwd === "/agent/workspace");
    if (isWithin(runRoot, environment.cwd)) {
      await canonicalPathWithin(environment.cwd, "directory", [runRoot]);
    } else if (!isAbsolute(environment.cwd) || !cwdMatchesMount) {
      environmentFailure(
        "The Agent cwd is neither run-owned nor a declared mount target.",
      );
    }
    this.#seenStageRoots.add(stageRoot);
    this.#seenResultSockets.add(environment.resultSocket);
  }
  private acceptContextManifest(
    manifest: WorkflowContextManifestReference | null,
  ): void {
    if (manifest === null) return;
    if (
      !isAbsolute(manifest.manifestPath) ||
      !/^sha256:[a-f0-9]{64}$/.test(manifest.manifestDigest) ||
      manifest.snapshotId !== this.#snapshot.id ||
      !Number.isSafeInteger(manifest.totalBytes) ||
      manifest.totalBytes < 0
    ) {
      throw new NodeExecutionFailure(
        runtimeError(
          "CONTEXT_MANIFEST_INVALID",
          "context",
          "The materialized context manifest is invalid.",
        ),
      );
    }
    const frozen = Object.freeze({ ...manifest });
    if (this.#contextManifest === null) {
      this.#contextManifest = frozen;
      return;
    }
    if (
      canonicalWorkflowPlanJson(this.#contextManifest) !==
      canonicalWorkflowPlanJson(frozen)
    ) {
      throw new NodeExecutionFailure(
        runtimeError(
          "CONTEXT_MANIFEST_CONFLICT",
          "context",
          "The run-level context changed during execution.",
        ),
      );
    }
  }
  private async runReduceAttempt(
    node: WorkflowReduceNodePlan,
    attemptIndex: number,
    attemptKind: NodeAttemptKind,
    deadline: WorkflowRuntimeDeadline,
  ): Promise<NodeAttemptOutcome> {
    const executor = this.#options.reduceExecutor ?? {
      execute: async (input: WorkflowReduceExecutionRequest) =>
        this.defaultReduce(input),
    };
    const completed = await runAbortable({
      parent: this.#signal,
      ...(this.#options.runtimeHooks?.afterCancellationListenerAttached ===
      undefined
        ? {}
        : {
            afterCancellationListenerAttached:
              this.#options.runtimeHooks.afterCancellationListenerAttached,
          }),
      operation: async (signal) => {
        const inputs = await this.resolveReduceInputs(node);
        signal.throwIfAborted();
        const values = await executor.execute({
          plan: this.#currentPlan!,
          node,
          route: this.#route,
          attemptIndex,
          attemptKind,
          inputs,
          signal,
          deadline,
        });
        signal.throwIfAborted();
        const outputs = validateDeclaredOutputs(node, values);
        await this.#store.finalizeSucceeded(node.id, {
          attemptIndex,
          outputs,
          signal,
        });
      },
    });
    return await this.completeAttempt(node.id, attemptIndex, completed);
  }

  private async runPublishAttempt(
    node: WorkflowPublishNodePlan,
    attemptIndex: number,
    attemptKind: NodeAttemptKind,
    deadline: WorkflowRuntimeDeadline,
  ): Promise<NodeAttemptOutcome> {
    const executor = this.#options.publishExecutor;
    if (executor === undefined) {
      throw new NodeExecutionFailure(
        runtimeError(
          "UNSUPPORTED_NODE_EXECUTOR",
          "publication",
          "The publish node executor is not configured.",
        ),
      );
    }
    const completed = await runAbortable({
      parent: this.#signal,
      ...(this.#options.runtimeHooks?.afterCancellationListenerAttached ===
      undefined
        ? {}
        : {
            afterCancellationListenerAttached:
              this.#options.runtimeHooks.afterCancellationListenerAttached,
          }),
      operation: async (signal) => {
        if (node.publish.input.path.length > 0) {
          throw new NodeExecutionFailure(
            runtimeError(
              "WF_OUTPUT_PATH_INVALID",
              "publication",
              "Publisher inputs must be whole named outputs.",
            ),
          );
        }
        const input = await this.verifyPublishInput(node.publish.input);
        signal.throwIfAborted();
        const values = await executor.execute({
          plan: this.#currentPlan!,
          node,
          route: this.#route,
          attemptIndex,
          attemptKind,
          input,
          signal,
          deadline,
        });
        signal.throwIfAborted();
        const outputs = validateDeclaredOutputs(node, values);
        await this.#store.finalizeSucceeded(node.id, {
          attemptIndex,
          outputs,
          signal,
        });
      },
    });
    return await this.completeAttempt(node.id, attemptIndex, completed);
  }

  private async verifyPublishInput(
    reference: CompiledResultReference,
  ): Promise<ResolvedTransformResult> {
    const source = await this.#store.readResult(reference.nodeId).catch(() => {
      throw new NodeExecutionFailure(
        runtimeError(
          "PUBLICATION_INPUT_INTEGRITY",
          "publication",
          "The publisher input metadata is unavailable.",
        ),
      );
    });
    if (source.status !== "succeeded") {
      throw new NodeExecutionFailure(
        runtimeError(
          "MISSING_NODE_OUTPUT",
          "publication",
          "The publisher input is unavailable.",
        ),
      );
    }
    const expected = Object.hasOwn(source.outputs, reference.outputName)
      ? source.outputs[reference.outputName]
      : undefined;
    if (expected === undefined) {
      throw new NodeExecutionFailure(
        runtimeError(
          "MISSING_NODE_OUTPUT",
          "publication",
          "The publisher input output is not registered.",
        ),
      );
    }
    let input: ResolvedTransformResult;
    try {
      input = await resolveTransformResult(
        this.#store,
        reference.raw,
        reference.contractId,
      );
    } catch {
      throw new NodeExecutionFailure(
        runtimeError(
          "PUBLICATION_INPUT_INTEGRITY",
          "publication",
          "The publisher input could not be read safely.",
        ),
      );
    }
    if (input.status !== "succeeded") {
      throw new NodeExecutionFailure(
        runtimeError(
          "MISSING_NODE_OUTPUT",
          "publication",
          "The publisher input is unavailable.",
        ),
      );
    }
    let verified;
    try {
      verified = await this.#store.verifyNodeOutputs(reference.nodeId);
    } catch {
      throw new NodeExecutionFailure(
        runtimeError(
          "PUBLICATION_INPUT_INTEGRITY",
          "publication",
          "The publisher input failed integrity verification.",
        ),
      );
    }
    const actual = Object.hasOwn(verified, reference.outputName)
      ? verified[reference.outputName]
      : undefined;
    if (
      actual === undefined ||
      actual.contract !== expected.contract ||
      actual.canonical !== expected.canonical ||
      actual.derivedFrom !== expected.derivedFrom ||
      actual.digest !== expected.digest ||
      actual.bytes !== expected.bytes ||
      actual.producedByAttempt !== expected.producedByAttempt ||
      actual.contract !== reference.contractId
    ) {
      throw new NodeExecutionFailure(
        runtimeError(
          "PUBLICATION_INPUT_INTEGRITY",
          "publication",
          "The publisher input descriptor changed before publication.",
        ),
      );
    }
    return input;
  }

  private async resolveReduceInputs(
    node: WorkflowReduceNodePlan,
  ): Promise<Readonly<Record<string, unknown>>> {
    const inputs: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (const [name, binding] of Object.entries(node.reduce.inputs)) {
      inputs[name] = await this.resolveInputBinding(node, binding);
    }
    return Object.freeze(inputs);
  }

  private async resolveInputBinding(
    node: WorkflowReduceNodePlan,
    binding: CompiledInputBinding,
  ): Promise<unknown> {
    if (
      binding.kind !== "ref" &&
      (binding.kind !== "list" || !Array.isArray(binding.items))
    ) {
      throw new NodeExecutionFailure(
        runtimeError(
          "RUNTIME_PLAN_INVALID",
          "execution",
          "A reduce input binding is malformed.",
        ),
      );
    }
    if (binding.kind === "ref") {
      if (binding.path.length > 0) {
        throw new NodeExecutionFailure(
          runtimeError(
            "WF_OUTPUT_PATH_INVALID",
            "execution",
            "Reduce inputs must be whole named outputs.",
          ),
        );
      }
      const resolved = await resolveTransformResult(
        this.#store,
        binding.raw,
        binding.contractId,
      );
      if (resolved.status !== "succeeded") {
        throw new NodeExecutionFailure(
          runtimeError(
            "MISSING_NODE_OUTPUT",
            "execution",
            "A required reduce input is unavailable.",
          ),
        );
      }
      return resolved;
    }
    const values: ResolvedTransformResult[] = [];
    for (const reference of binding.items) {
      if (reference.path.length > 0) {
        throw new NodeExecutionFailure(
          runtimeError(
            "WF_OUTPUT_PATH_INVALID",
            "execution",
            "Reduce inputs must be whole named outputs.",
          ),
        );
      }
      const resolved = await resolveTransformResult(
        this.#store,
        reference.raw,
        reference.contractId,
      );
      values.push(this.reviewInputWithRole(node, reference, resolved));
    }
    return Object.freeze(values);
  }

  private reviewInputWithRole(
    node: WorkflowReduceNodePlan,
    reference: CompiledResultReference,
    resolved: ResolvedTransformResult,
  ):
    | ResolvedTransformResult
    | (ResolvedTransformResult & { readonly role: string }) {
    if (node.reduce.handler !== "review-normalizer@1") return resolved;
    const source = this.#nodes.get(reference.nodeId);
    if (source?.type !== "agent") return resolved;
    const role = source.agent.agentName;
    if (!(REVIEW_SPECIALIST_ROLES as readonly string[]).includes(role))
      return resolved;
    return Object.freeze({ ...resolved, role });
  }

  private async defaultReduce(
    input: WorkflowReduceExecutionRequest,
  ): Promise<readonly NodeOutputInput[]> {
    const value = await this.#transformRegistry.execute(
      input.node.reduce.handler,
      input.inputs,
      { diffLineIndex: this.#diffLineIndex } satisfies ReviewTransformContext,
    );
    const canonical = canonicalOutput(input.node);
    if (Object.keys(input.node.outputs).length !== 1) {
      throw new NodeExecutionFailure(
        runtimeError(
          "UNSUPPORTED_DERIVED_OUTPUT",
          "execution",
          "Transform output derivation is not implemented in this slice.",
        ),
      );
    }
    return Object.freeze([
      Object.freeze({
        name: canonical.name,
        contract: canonical.output.contractId,
        canonical: true,
        value,
      }),
    ]);
  }
  private async completeAttempt(
    nodeId: string,
    attemptIndex: number,
    completed: boolean,
  ): Promise<NodeAttemptOutcome> {
    const meta = await this.readMetaOrThrow(nodeId);
    if (meta.status === "succeeded" && meta.currentAttempt === attemptIndex) {
      return Object.freeze({ status: "succeeded", error: null });
    }
    if (!completed) {
      return await this.cancelNode(nodeId, this.cancellationRecord());
    }
    const error = runtimeError(
      "ATTEMPT_FINALIZE_INVARIANT",
      "finalize",
      "A successful executor did not commit a succeeded node result.",
    );
    return await this.failNode(nodeId, error);
  }

  private async failNode(
    nodeId: string,
    error: NodeErrorRecord,
    activation?: NodeActivation,
  ): Promise<NodeAttemptOutcome> {
    const meta = await this.readMetaOrThrow(nodeId);
    if (meta.status === "succeeded") {
      return Object.freeze({ status: "succeeded", error: null });
    }
    if (meta.status === "failed" || meta.status === "cancelled") {
      return Object.freeze({
        status: meta.status === "failed" ? "failed" : "cancelled",
        error: meta.error ?? error,
      });
    }
    try {
      const failed = await this.#store.fail(nodeId, {
        error,
        ...(activation === undefined ? {} : { activation }),
      });
      return Object.freeze({
        status: failed.status === "cancelled" ? "cancelled" : "failed",
        error: failed.error ?? error,
      });
    } catch (storeError) {
      const current = await this.readMetaOrThrow(nodeId);
      if (current.status === "succeeded") {
        return Object.freeze({ status: "succeeded", error: null });
      }
      if (current.status === "failed" || current.status === "cancelled") {
        return Object.freeze({
          status: current.status === "failed" ? "failed" : "cancelled",
          error: current.error ?? error,
        });
      }
      throw new WorkflowRuntimeError(
        "RUNTIME_STORE_ERROR",
        "host",
        storeError instanceof NodeResultStoreError
          ? `Node failure could not be committed: ${storeError.code}.`
          : "Node failure could not be committed.",
      );
    }
  }

  private async cancelNode(
    nodeId: string,
    error: NodeErrorRecord,
  ): Promise<NodeAttemptOutcome> {
    const meta = await this.readMetaOrThrow(nodeId);
    if (meta.status === "succeeded" || meta.status === "skipped") {
      return Object.freeze({
        status: meta.status === "succeeded" ? "succeeded" : "cancelled",
        error: null,
      });
    }
    if (meta.status === "cancelled" || meta.status === "failed") {
      return Object.freeze({
        status: meta.status === "cancelled" ? "cancelled" : "failed",
        error: meta.error ?? error,
      });
    }
    try {
      const cancelled = await this.#store.cancel(nodeId, { error });
      return Object.freeze({
        status: "cancelled",
        error: cancelled.error ?? error,
      });
    } catch (storeError) {
      throw new WorkflowRuntimeError(
        "RUNTIME_STORE_ERROR",
        "host",
        storeError instanceof NodeResultStoreError
          ? `Node cancellation could not be committed: ${storeError.code}.`
          : "Node cancellation could not be committed.",
      );
    }
  }

  private orderedResolvedOutputs(): readonly ResolvedWorkflowOutput[] {
    return Object.freeze(
      this.#currentPlan!.evaluationOrder.flatMap(
        (nodeId) => this.#resolvedOutputsByNode.get(nodeId) ?? [],
      ),
    );
  }

  private async readMetaOrThrow(nodeId: string): Promise<NodeMeta> {
    try {
      return await this.#store.readMeta(nodeId);
    } catch (error) {
      throw new WorkflowRuntimeError(
        "RUNTIME_STORE_ERROR",
        "host",
        error instanceof NodeResultStoreError
          ? `Node metadata could not be read: ${error.code}.`
          : "Node metadata could not be read.",
      );
    }
  }

  private async collectResolvedOutputs(nodeId: string): Promise<void> {
    const result = await this.#store.readResult(nodeId).catch(() => {
      throw new NodeExecutionFailure(
        runtimeError(
          "NODE_OUTPUT_UNAVAILABLE",
          "host",
          "A succeeded node output is unavailable.",
        ),
      );
    });
    if (result.status !== "succeeded") {
      throw new NodeExecutionFailure(
        runtimeError(
          "NODE_OUTPUT_UNAVAILABLE",
          "host",
          "A completed node has no succeeded result.",
        ),
      );
    }
    const outputs: ResolvedWorkflowOutput[] = [];
    for (const [outputName, output] of Object.entries(result.outputs)) {
      const key = `${nodeId}\0${outputName}`;
      if (this.#resolvedOutputKeys.has(key)) continue;
      this.#resolvedOutputKeys.add(key);
      outputs.push(
        Object.freeze({
          nodeId,
          outputName,
          contractId: output.contract,
          sourcePath: this.#store.outputPath(nodeId, outputName),
          digest: output.digest,
          bytes: output.bytes,
        }),
      );
    }
    this.#resolvedOutputsByNode.set(
      nodeId,
      Object.freeze(
        outputs.sort((left, right) =>
          left.outputName.localeCompare(right.outputName),
        ),
      ),
    );
  }
}

/** Execute a compiled v2 declarative workflow. */
export async function runDeclarativeWorkflow(
  plan: WorkflowPlan,
  options: WorkflowRuntimeOptions,
): Promise<WorkflowRunResult> {
  const execution = new RuntimeExecution(plan, options);
  return await execution.run(plan);
}
