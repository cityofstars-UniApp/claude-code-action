import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";

import { CONTEXT_MOUNT_TARGET } from "../../base-action/src/runtime/context-mount";
import {
  NODE_NODES_DIRECTORY,
  NODE_STATE_DIRECTORY,
} from "./node-result-store";
import {
  canonicalWorkflowPlanJson,
  type WorkflowAgentNodePlan,
  type WorkflowPlan,
} from "./workflow-plan";
import type { WorkflowErrorCode } from "./workflow-schema";

export const WORKFLOW_CONTEXT_MAX_BYTES = 2 * 1024 * 1024;
export const WORKFLOW_CONTEXT_MANIFEST_NAME = "manifest.json" as const;

export const WORKFLOW_CONTEXT_TARGETS = Object.freeze({
  head: "/agent/workspace",
  base: "/agent/base",
  diff: "/agent/review",
  context: CONTEXT_MOUNT_TARGET,
});
export type MaterializedContextScope = keyof typeof WORKFLOW_CONTEXT_TARGETS;

export interface WorkflowRunSnapshot {
  readonly id: string;
  readonly headPath: string;
  readonly basePath?: string;
  readonly diffPath?: string;
}

export interface ResolvedWorkflowOutput {
  readonly nodeId: string;
  readonly outputName: string;
  readonly contractId: string;
  readonly sourcePath: string;
  readonly digest: string;
  readonly bytes: number;
}

export interface NodeContextMount {
  readonly kind: "directory" | "file";
  readonly scope: MaterializedContextScope;
  readonly source: string;
  readonly target: string;
  readonly readOnly: true;
}

export interface NodeContextResultFile {
  readonly source: string;
  readonly target: string;
  readonly digest: string;
  readonly bytes: number;
}

export interface NodeContextViewPlan {
  readonly scopes: readonly MaterializedContextScope[];
  readonly mounts: readonly NodeContextMount[];
  readonly resultFiles: readonly NodeContextResultFile[];
}

export interface MaterializedWorkflowContext {
  readonly root: string;
  readonly manifestPath: string;
  readonly manifestDigest: string;
  readonly totalBytes: number;
  readonly snapshot: Readonly<{
    id: string;
    headPath: string;
    basePath?: string;
    diffPath?: string;
  }>;
  readonly files: readonly NodeContextResultFile[];
}

export interface ContextMaterializerFsHooks {
  lstat(path: string): Promise<Awaited<ReturnType<typeof lstat>>>;
  realpath(path: string): Promise<string>;
  readFile(path: string): Promise<Buffer>;
  mkdir(
    path: string,
    options: { recursive?: boolean; mode?: number },
  ): Promise<unknown>;
  writeFile(
    path: string,
    contents: string | Buffer,
    options: { mode?: number; flag?: string },
  ): Promise<unknown>;
  rename(source: string, destination: string): Promise<void>;
  rm(
    path: string,
    options: { recursive?: boolean; force?: boolean },
  ): Promise<void>;
}

export interface WorkflowContextMaterializerOptions {
  readonly runRoot: string;
  readonly contextRoot: string;
  readonly maxBytes?: number;
  readonly hooks?: ContextMaterializerFsHooks;
  readonly temporaryName?: () => string;
}

export class WorkflowContextError extends Error {
  readonly code: WorkflowErrorCode;

  constructor(code: WorkflowErrorCode, message: string) {
    super(message);
    this.name = "WorkflowContextError";
    this.code = code;
  }
}

const DEFAULT_HOOKS: ContextMaterializerFsHooks = Object.freeze({
  lstat,
  realpath,
  readFile,
  mkdir,
  writeFile,
  rename,
  rm,
});

interface ManifestEntry {
  readonly nodeId: string;
  readonly outputName: string;
  readonly contractId: string;
  readonly sourceDigest: string;
  readonly digest: string;
  readonly bytes: number;
  readonly target: string;
}

interface MaterializationState {
  readonly signature: string;
  readonly promise: Promise<MaterializedWorkflowContext>;
}

function fail(code: WorkflowErrorCode, message: string): never {
  throw new WorkflowContextError(code, message);
}

function isWithin(parent: string, child: string): boolean {
  const value = relative(parent, child);
  return (
    value.length > 0 &&
    value !== ".." &&
    !value.startsWith(`..${sep}`) &&
    !isAbsolute(value)
  );
}

function targetOverlaps(left: string, right: string): boolean {
  return (
    left === right ||
    left.startsWith(`${right}/`) ||
    right.startsWith(`${left}/`)
  );
}

async function assertRealDirectory(
  path: string,
  hooks: ContextMaterializerFsHooks,
): Promise<string> {
  if (!isAbsolute(path) || path.includes("\0")) {
    fail("WF_ENVIRONMENT_INVALID", "Context source must be an absolute path");
  }
  const expected = resolve(path);
  try {
    const info = await hooks.lstat(expected);
    if (info.isSymbolicLink() || !info.isDirectory())
      fail("WF_ENVIRONMENT_INVALID", "Context source must be a real directory");
    const canonical = resolve(await hooks.realpath(expected));
    if (!samePath(canonical, expected))
      fail(
        "WF_ENVIRONMENT_INVALID",
        "Context source must not traverse a symlink",
      );
    return canonical;
  } catch (error) {
    if (error instanceof WorkflowContextError) throw error;
    fail("WF_ENVIRONMENT_INVALID", "Context source directory is unavailable");
  }
}

async function assertRealFile(
  path: string,
  hooks: ContextMaterializerFsHooks,
): Promise<string> {
  const expected = resolve(path);
  try {
    const info = await hooks.lstat(expected);
    if (info.isSymbolicLink() || !info.isFile())
      fail("WF_ENVIRONMENT_INVALID", "Context result must be a regular file");
    if (info.nlink > 1)
      fail("WF_MOUNT_CONFLICT", "Context result must not be hard-linked");
    const canonical = resolve(await hooks.realpath(expected));
    if (!samePath(canonical, expected))
      fail(
        "WF_ENVIRONMENT_INVALID",
        "Context result must not traverse a symlink",
      );
    return canonical;
  } catch (error) {
    if (error instanceof WorkflowContextError) throw error;
    fail("WF_ENVIRONMENT_INVALID", "Context result file is unavailable");
  }
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function sha256(bytes: string | Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

const CONTEXT_IDENTIFIER = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function assertContextIdentifier(value: string, label: string): void {
  if (!CONTEXT_IDENTIFIER.test(value))
    fail("WF_ENVIRONMENT_INVALID", `${label} is not a safe context identifier`);
}

function outputKey(nodeId: string, outputName: string): string {
  assertContextIdentifier(nodeId, "Context result node id");
  assertContextIdentifier(outputName, "Context result output name");
  if (outputName === "meta")
    fail("WF_OUTPUT_PATH_INVALID", "meta.json cannot be mounted as context");
  return `results.${nodeId}.${outputName}`;
}

function collectRequiredRefs(
  plan: WorkflowPlan,
): ReadonlyMap<
  string,
  { nodeId: string; outputName: string; contractId: string }
> {
  const required = new Map<
    string,
    { nodeId: string; outputName: string; contractId: string }
  >();
  for (const node of plan.nodes) {
    if (node.type !== "agent") continue;
    const seen = new Set<string>();
    for (const ref of node.agent.context.results) {
      if (ref.path.length !== 0)
        fail(
          "WF_OUTPUT_PATH_INVALID",
          "Context result references must target whole outputs",
        );
      const key = outputKey(ref.nodeId, ref.outputName);
      if (seen.has(key))
        fail("WF_MOUNT_CONFLICT", `Duplicate context result reference ${key}`);
      seen.add(key);
      const sourceNode = plan.nodes.find(({ id }) => id === ref.nodeId);
      const output = sourceNode?.outputs[ref.outputName];
      if (sourceNode === undefined || output === undefined)
        fail(
          "WF_UNKNOWN_OUTPUT",
          `Context result output ${key} is not declared`,
        );
      required.set(key, {
        nodeId: ref.nodeId,
        outputName: ref.outputName,
        contractId: output.contractId,
      });
    }
  }
  return required;
}

function findAgent(plan: WorkflowPlan, nodeId: string): WorkflowAgentNodePlan {
  const node = plan.nodes.find(({ id }) => id === nodeId);
  if (node === undefined || node.type !== "agent")
    fail("WF_ENVIRONMENT_INVALID", `Node ${nodeId} is not an agent node`);
  return node;
}

export async function snapshotOnlyNodeContextView(
  plan: WorkflowPlan,
  nodeId: string,
  snapshot: WorkflowRunSnapshot,
  hooks: ContextMaterializerFsHooks = DEFAULT_HOOKS,
): Promise<NodeContextViewPlan> {
  const node = findAgent(plan, nodeId);
  if (node.agent.context.results.length > 0) {
    fail(
      "WF_ENVIRONMENT_INVALID",
      "Context result files require the workflow materializer",
    );
  }
  const headPath = await assertRealDirectory(snapshot.headPath, hooks);
  const basePath =
    snapshot.basePath === undefined
      ? undefined
      : await assertRealDirectory(snapshot.basePath, hooks);
  const diffPath =
    snapshot.diffPath === undefined
      ? undefined
      : await assertRealDirectory(snapshot.diffPath, hooks);
  const scopes: MaterializedContextScope[] = [];
  const mounts: NodeContextMount[] = [];
  for (const scope of node.agent.context.scopes) {
    if (scope === "worktree") {
      fail(
        "WF_UNSUPPORTED_SCOPE",
        "worktree scope is not implemented in this slice",
      );
    }
    if (!plan.scope.includes(scope)) {
      fail(
        "WF_UNSUPPORTED_SCOPE",
        `Scope ${scope} is not selected by the workflow`,
      );
    }
    const source =
      scope === "head" ? headPath : scope === "base" ? basePath : diffPath;
    if (source === undefined) {
      fail("WF_UNSUPPORTED_SCOPE", `Snapshot scope ${scope} is unavailable`);
    }
    scopes.push(scope);
    mounts.push(
      Object.freeze({
        kind: "directory",
        scope,
        source,
        target: WORKFLOW_CONTEXT_TARGETS[scope],
        readOnly: true,
      }),
    );
  }
  return Object.freeze({
    scopes: Object.freeze(scopes),
    mounts: Object.freeze(mounts),
    resultFiles: Object.freeze([]),
  });
}
export class WorkflowContextMaterializer {
  readonly runRoot: string;
  readonly contextRoot: string;
  readonly maxBytes: number;
  readonly #hooks: ContextMaterializerFsHooks;
  readonly #temporaryName: () => string;
  #state: MaterializationState | undefined;

  constructor(options: WorkflowContextMaterializerOptions) {
    if (!isAbsolute(options.runRoot) || !isAbsolute(options.contextRoot)) {
      fail("WF_ENVIRONMENT_INVALID", "Context roots must be absolute");
    }
    this.runRoot = resolve(options.runRoot);
    this.contextRoot = resolve(options.contextRoot);
    this.maxBytes = options.maxBytes ?? WORKFLOW_CONTEXT_MAX_BYTES;
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes <= 0) {
      fail("WF_ENVIRONMENT_INVALID", "Context byte limit must be positive");
    }
    this.#hooks = options.hooks ?? DEFAULT_HOOKS;
    this.#temporaryName =
      options.temporaryName ??
      (() => `${this.contextRoot}.tmp-${randomUUID()}`);
  }

  materialize(
    plan: WorkflowPlan,
    snapshot: WorkflowRunSnapshot,
    resolvedOutputs: readonly ResolvedWorkflowOutput[],
  ): Promise<MaterializedWorkflowContext> {
    const signature = canonicalWorkflowPlanJson({
      planDigest: plan.digest,
      snapshot,
      outputs: resolvedOutputs,
    });
    if (this.#state !== undefined) {
      if (this.#state.signature !== signature) {
        return Promise.reject(
          new WorkflowContextError(
            "WF_MOUNT_CONFLICT",
            "Context materialization inputs changed after commit",
          ),
        );
      }
      return this.#state.promise;
    }
    const promise = this.#materialize(plan, snapshot, resolvedOutputs);
    this.#state = { signature, promise };
    promise.catch(() => {
      if (this.#state?.promise === promise) this.#state = undefined;
    });
    return promise;
  }

  getNodeContextView(plan: WorkflowPlan, nodeId: string): NodeContextViewPlan {
    if (this.#state === undefined)
      fail(
        "WF_ENVIRONMENT_INVALID",
        "Workflow context has not been materialized",
      );
    const node = findAgent(plan, nodeId);
    const scopes: MaterializedContextScope[] = [];
    const mounts: NodeContextMount[] = [];
    // The resolved materialization is synchronously cached only after commit.
    const cached = this.#materialized;
    if (cached === undefined)
      fail(
        "WF_ENVIRONMENT_INVALID",
        "Workflow context commit is not available synchronously",
      );
    const snapshotView = cached.snapshot;
    for (const scope of node.agent.context.scopes) {
      if (scope === "worktree")
        fail(
          "WF_UNSUPPORTED_SCOPE",
          "worktree scope is not implemented in this slice",
        );
      if (!plan.scope.includes(scope))
        fail(
          "WF_UNSUPPORTED_SCOPE",
          `Scope ${scope} is not selected by the workflow`,
        );
      const source =
        scope === "head"
          ? snapshotView.headPath
          : scope === "base"
            ? snapshotView.basePath
            : snapshotView.diffPath;
      if (source === undefined)
        fail("WF_UNSUPPORTED_SCOPE", `Snapshot scope ${scope} is unavailable`);
      scopes.push(scope);
      mounts.push(
        Object.freeze({
          kind: "directory",
          scope,
          source,
          target: WORKFLOW_CONTEXT_TARGETS[scope],
          readOnly: true,
        }),
      );
    }
    const resultFiles: NodeContextResultFile[] = [];
    for (const ref of node.agent.context.results) {
      const key = outputKey(ref.nodeId, ref.outputName);
      const file = cached.files.find(
        (entry) =>
          entry.target === this.resultTarget(ref.nodeId, ref.outputName),
      );
      if (file === undefined)
        fail(
          "WF_UNKNOWN_RESULT_REF",
          `Context result ${key} was not materialized`,
        );
      resultFiles.push(file);
      mounts.push(
        Object.freeze({
          kind: "file",
          scope: "context",
          source: file.source,
          target: file.target,
          readOnly: true,
        }),
      );
    }
    if (resultFiles.length > 0) scopes.push("context");
    for (let index = 0; index < mounts.length; index += 1) {
      for (let other = index + 1; other < mounts.length; other += 1) {
        if (targetOverlaps(mounts[index]!.target, mounts[other]!.target))
          fail("WF_MOUNT_CONFLICT", "Node context mount targets overlap");
      }
    }
    return Object.freeze({
      scopes: Object.freeze(scopes),
      mounts: Object.freeze(mounts),
      resultFiles: Object.freeze(
        resultFiles.map((file) => Object.freeze({ ...file })),
      ),
    });
  }

  #materialized: MaterializedWorkflowContext | undefined;

  resultTarget(nodeId: string, outputName: string): string {
    assertContextIdentifier(nodeId, "Context target node id");
    assertContextIdentifier(outputName, "Context target output name");
    if (outputName === "meta")
      fail("WF_OUTPUT_PATH_INVALID", "meta.json cannot be mounted as context");
    return posix.join(
      WORKFLOW_CONTEXT_TARGETS.context,
      "nodes",
      nodeId,
      `${outputName}.json`,
    );
  }

  async #materialize(
    plan: WorkflowPlan,
    snapshotInput: WorkflowRunSnapshot,
    resolvedInputs: readonly ResolvedWorkflowOutput[],
  ): Promise<MaterializedWorkflowContext> {
    const required = collectRequiredRefs(plan);
    const byKey = new Map<string, ResolvedWorkflowOutput>();
    for (const output of resolvedInputs) {
      const key = outputKey(output.nodeId, output.outputName);
      if (byKey.has(key))
        fail("WF_MOUNT_CONFLICT", `Duplicate resolved context output ${key}`);
      byKey.set(key, output);
    }

    const headPath = await assertRealDirectory(
      snapshotInput.headPath,
      this.#hooks,
    );
    const basePath =
      snapshotInput.basePath === undefined
        ? undefined
        : await assertRealDirectory(snapshotInput.basePath, this.#hooks);
    const diffPath =
      snapshotInput.diffPath === undefined
        ? undefined
        : await assertRealDirectory(snapshotInput.diffPath, this.#hooks);
    const snapshotSources = [headPath, basePath, diffPath].filter(
      (value): value is string => value !== undefined,
    );
    if (new Set(snapshotSources).size !== snapshotSources.length)
      fail("WF_MOUNT_CONFLICT", "Snapshot scope sources must be distinct");
    for (let index = 0; index < snapshotSources.length; index += 1) {
      for (let other = index + 1; other < snapshotSources.length; other += 1) {
        if (
          isWithin(snapshotSources[index]!, snapshotSources[other]!) ||
          isWithin(snapshotSources[other]!, snapshotSources[index]!)
        ) {
          fail("WF_MOUNT_CONFLICT", "Snapshot scope sources must not overlap");
        }
      }
    }

    const stateRoot = join(
      this.runRoot,
      NODE_STATE_DIRECTORY,
      NODE_NODES_DIRECTORY,
    );
    const normalized: Array<{
      key: string;
      bytes: Buffer;
      entry: Omit<ManifestEntry, "digest" | "bytes"> & {
        bytes: number;
        digest: string;
      };
    }> = [];
    const sourceIdentity = new Map<string, string>();
    for (const key of [...required.keys()].sort()) {
      const requiredOutput = required.get(key)!;
      const supplied = byKey.get(key);
      if (supplied === undefined)
        fail("WF_UNKNOWN_RESULT_REF", `Missing resolved context output ${key}`);
      if (supplied.contractId !== requiredOutput.contractId)
        fail(
          "WF_ENVIRONMENT_INVALID",
          `Context output ${key} contract does not match the plan`,
        );
      const expectedSource = resolve(
        join(
          stateRoot,
          requiredOutput.nodeId,
          `${requiredOutput.outputName}.json`,
        ),
      );
      const suppliedSource = resolve(supplied.sourcePath);
      if (suppliedSource !== expectedSource)
        fail(
          "WF_ENVIRONMENT_INVALID",
          `Context output ${key} has an unexpected source path`,
        );
      const source = await assertRealFile(suppliedSource, this.#hooks);
      const raw = await this.#hooks.readFile(source);
      if (raw.byteLength !== supplied.bytes || sha256(raw) !== supplied.digest)
        fail(
          "WF_ENVIRONMENT_INVALID",
          `Context output ${key} failed digest/bytes validation`,
        );
      const existingIdentity = sourceIdentity.get(source);
      if (existingIdentity !== undefined && existingIdentity !== key)
        fail("WF_MOUNT_CONFLICT", "Hard-linked context outputs are ambiguous");
      sourceIdentity.set(source, key);
      let value: unknown;
      try {
        value = JSON.parse(raw.toString("utf8")) as unknown;
      } catch {
        fail(
          "WF_ENVIRONMENT_INVALID",
          `Context output ${key} is not valid JSON`,
        );
      }
      const bytes = Buffer.from(canonicalWorkflowPlanJson(value), "utf8");
      normalized.push({
        key,
        bytes,
        entry: {
          nodeId: requiredOutput.nodeId,
          outputName: requiredOutput.outputName,
          contractId: requiredOutput.contractId,
          sourceDigest: supplied.digest,
          digest: sha256(bytes),
          bytes: bytes.byteLength,
          target: this.resultTarget(
            requiredOutput.nodeId,
            requiredOutput.outputName,
          ),
        },
      });
    }

    const manifestBase = Object.freeze({
      format: "workflow-context@1" as const,
      planDigest: plan.digest,
      snapshot: Object.freeze({
        id: snapshotInput.id,
        headPath,
        ...(basePath === undefined ? {} : { basePath }),
        ...(diffPath === undefined ? {} : { diffPath }),
      }),
      outputs: Object.freeze(
        normalized.map(({ entry }) => Object.freeze({ ...entry })),
      ),
    });
    const manifest = Buffer.from(
      canonicalWorkflowPlanJson(manifestBase),
      "utf8",
    );
    const totalBytes =
      normalized.reduce((total, file) => total + file.bytes.byteLength, 0) +
      manifest.byteLength;
    if (totalBytes > this.maxBytes)
      fail(
        "WF_LIMIT_EXCEEDED",
        `Workflow context exceeds ${this.maxBytes} bytes`,
      );

    const parent = dirname(this.contextRoot);
    await assertRealDirectory(parent, this.#hooks);
    for (const source of snapshotSources) {
      if (
        isWithin(source, this.contextRoot) ||
        isWithin(this.contextRoot, source)
      ) {
        fail("WF_MOUNT_CONFLICT", "Context root overlaps a snapshot mount");
      }
    }
    const temporary = this.#temporaryName();
    if (dirname(temporary) !== parent || temporary === this.contextRoot)
      fail("WF_ENVIRONMENT_INVALID", "Context temporary path is invalid");
    try {
      await this.#hooks.lstat(this.contextRoot).then(
        () => fail("WF_ENVIRONMENT_INVALID", "Context root already exists"),
        (error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        },
      );
      await this.#hooks.mkdir(temporary, { recursive: false, mode: 0o700 });
      for (const file of normalized) {
        const destination = join(
          temporary,
          "nodes",
          file.entry.nodeId,
          `${file.entry.outputName}.json`,
        );
        await this.#hooks.mkdir(dirname(destination), {
          recursive: true,
          mode: 0o700,
        });
        await this.#hooks.writeFile(destination, file.bytes, {
          flag: "wx",
          mode: 0o400,
        });
      }
      const manifestPath = join(temporary, WORKFLOW_CONTEXT_MANIFEST_NAME);
      await this.#hooks.writeFile(manifestPath, manifest, {
        flag: "wx",
        mode: 0o400,
      });
      await this.#hooks.rename(temporary, this.contextRoot);
      const files = Object.freeze(
        normalized.map(({ entry }) =>
          Object.freeze({
            source: join(
              this.contextRoot,
              "nodes",
              entry.nodeId,
              `${entry.outputName}.json`,
            ),
            target: entry.target,
            digest: entry.digest,
            bytes: entry.bytes,
          }),
        ),
      );
      const result = Object.freeze({
        root: this.contextRoot,
        manifestPath: join(this.contextRoot, WORKFLOW_CONTEXT_MANIFEST_NAME),
        manifestDigest: sha256(manifest),
        totalBytes,
        snapshot: manifestBase.snapshot,
        files,
      });
      this.#materialized = result;
      return result;
    } catch (error) {
      await this.#hooks
        .rm(temporary, { recursive: true, force: true })
        .catch(() => {});
      throw error;
    }
  }
}
