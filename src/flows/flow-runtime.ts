import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { Octokit } from "@octokit/rest";

import {
  isIssueCommentEvent,
  isPullRequestReviewCommentEvent,
  isPullRequestReviewEvent,
  type ParsedGitHubContext,
} from "../github/context";
import {
  preparePrAgentReview,
  preparePrAgentReviewSource,
  revalidatePrAgentReview,
  type PrAgentReviewSnapshot,
  type PrAgentReviewSourceSnapshot,
} from "../github/pr-agent-review";
import {
  materializePrReviewRepositoryArtifacts,
  REPOSITORY_ARTIFACT_SCOPES,
  type PrReviewRepositoryArtifacts,
  type RepositoryArtifactScope,
} from "../github/pr-review-repository-context";
import { createReadOnlyAgentTaskWorkspace } from "../github/operations/agent-task-changes";
import { sanitizeContent } from "../github/utils/sanitizer";
import type { IsolatedCliMount } from "../../base-action/src/runtime/mount-plan";
import {
  runManagedAgent,
  type ManagedAgentOutcome,
  type ManagedFlowHomeFile,
  type ManagedFlowOptions,
} from "../managed-agent";
import { compileFlow, type ExecutionPlan } from "./compiler";
import {
  RESULT_MCP_SERVER_ID,
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
  createResultCallerAuthorizer,
} from "../mcp/result-broker";
import type { FinalizedResult, ResultDraftLimits } from "../mcp/result-draft";
import {
  resolveResultPublicationPlan,
  type ResultDraftHandle,
  type ResultPublicationCapabilities,
  type ResultPublicationOutcome,
  type ResultPublicationRegistration,
} from "./result-publication";
import { prepareResources, type ResourceInstallPlan } from "./resources";
import { createResultIpcLease } from "./result-ipc";
import { executeDraft, type StageResume } from "./stage-result";
import { isolateTargetConfiguration } from "./target-isolation";
import type { FlowId, RepositorySettings } from "./schema";

const SINGLE_RUN_PREFIX = "agent-";
const MULTI_RUN_PREFIX = "agent-pr-review-multi-";
const REVIEW_TOTAL_TIMEOUT_SECONDS = 30 * 60;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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
    await makeTreeRemovable(join(path, entry));
  }
}

async function removeFlowTree(path: string): Promise<void> {
  await makeTreeRemovable(path);
  await rm(path, { recursive: true, force: true });
}

export class FlowRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowRuntimeError";
  }
}

export interface FlowRuntimeHooks {
  onPrepared?(prepared: PreparedFlowRun): void;
  onStage?(stageId: string, execution: FlowStageExecution<unknown>): void;
  onPublished?(outcome: ResultPublicationOutcome): void;
}

export interface RunFlowOptions {
  readonly root: string;
  readonly flowId: FlowId;
  readonly settings: RepositorySettings;
  readonly inputs: Readonly<Record<string, string | undefined>>;
  readonly context: ParsedGitHubContext;
  readonly octokit: Octokit;
  readonly githubToken: string;
  readonly cwd: string;
  readonly tempRoot: string;
  /** Shared diagnostic parent uploaded by the workflow; defaults below tempRoot. */
  readonly diagnosticsRoot?: string;
  readonly signal: AbortSignal;
  /** Test seam for fail-closed plan validation before any external work. */
  readonly compilePlan?: typeof compileFlow;
  readonly runManaged?: typeof runManagedAgent;
  readonly prepareState?: (input: {
    readonly octokit: Octokit;
    readonly context: ParsedGitHubContext;
    readonly request: string;
    readonly signal: AbortSignal;
  }) => Promise<FlowPrAgentReviewState>;
  readonly materializeArtifacts?: typeof materializePrReviewRepositoryArtifacts;
  readonly revalidateSnapshot?: typeof revalidatePrAgentReview;
  readonly stageTimeoutMs?: number;
  readonly totalTimeoutSeconds?: number;
  readonly runtimeHooks?: FlowRuntimeHooks;
}

export interface PrepareFlowPrAgentReviewStateOptions {
  readonly octokit: Octokit;
  readonly context: ParsedGitHubContext;
  readonly capabilities: ResultPublicationCapabilities;
  readonly request: string;
  readonly scopes: readonly RepositoryArtifactScope[];
  readonly signal: AbortSignal;
}

export interface FlowPrAgentReviewState {
  readonly sourceSnapshot: PrAgentReviewSourceSnapshot;
  readonly reviewSnapshot: PrAgentReviewSnapshot | undefined;
}

export interface PreparedFlowRun {
  readonly options: RunFlowOptions;
  readonly plan: ExecutionPlan;
  readonly publication: ResultPublicationRegistration;
  readonly resources: ResourceInstallPlan;
  readonly signal: AbortSignal;
  readonly root: string;
  readonly artifactsRoot: string;
  readonly runtimeRoot: string;
  readonly singleTaskRoot?: string;
  readonly contextRoot?: string;
  readonly sharedRoots?: readonly string[];
  readonly sourceSnapshot?: PrAgentReviewSourceSnapshot;
  readonly reviewSnapshot?: PrAgentReviewSnapshot;
  readonly reviewArtifacts?: PrReviewRepositoryArtifacts;
  readonly headPath: string;
  readonly basePath?: string;
  readonly reviewPath?: string;
  readonly diffDigest?: string;
  readonly snapshotId: string;
}

export interface StageManagedOptions {
  readonly nativeTools: readonly string[];
  readonly enableSubagents: boolean;
  readonly enableSkills: boolean;
  readonly shellEnabled: boolean;
  readonly applyPatchEnabled: boolean;
  readonly workspaceTools: readonly string[];
  readonly homeFiles: readonly ManagedFlowHomeFile[];
}

export interface FlowStageSpec {
  readonly stageId: string;
  readonly agentName: string;
  readonly prompt: string;
  readonly mounts: readonly IsolatedCliMount[];
  readonly profile: "read-only" | "workspace-write";
  readonly managed: StageManagedOptions;
  readonly createDraft: (options: {
    readonly limits?: Partial<ResultDraftLimits>;
    readonly resultIdFactory?: (sequence: number) => string;
  }) => ResultDraftHandle;
  readonly signal: AbortSignal;
  readonly beforeModelRequest?: () => Promise<void>;
  readonly resumePrompt: string;
  readonly reuseRuntime: boolean;
  readonly retainRuntime?: (resume: StageResume) => boolean;
  readonly resultLimits?: Partial<ResultDraftLimits>;
  readonly resultIdFactory?: (sequence: number) => string;
  readonly stageRoot?: string;
  readonly tempRoot?: string;
  readonly homeRoot?: string;
  readonly cleanupStage: boolean;
  onOutcome?(outcome: ManagedAgentOutcome): void;
}

export interface FlowStageExecution<TResult> {
  readonly finalized: FinalizedResult<unknown, TResult>;
  readonly outcome: ManagedAgentOutcome;
  readonly resumeCount: 0 | 1;
}

export function repositoryArtifactScopes(
  scopes: ExecutionPlan["scope"],
): readonly RepositoryArtifactScope[] {
  const selected = new Set(scopes.map(({ scope }) => scope));
  return Object.freeze(
    REPOSITORY_ARTIFACT_SCOPES.filter((scope) => selected.has(scope)),
  );
}

export function assertFlowScopeRequirements(
  capabilities: ResultPublicationCapabilities,
  scopes: readonly RepositoryArtifactScope[],
): void {
  for (const required of capabilities.requiredScopes) {
    if (!scopes.includes(required as RepositoryArtifactScope)) {
      throw new FlowRuntimeError(
        `The selected result publication requires ${required} scope`,
      );
    }
  }
}

export function requiresBeforeModelFreshness(
  capabilities: ResultPublicationCapabilities,
  snapshot: PrAgentReviewSourceSnapshot | undefined,
): boolean {
  return (
    capabilities.freshness === "pull-request-required" ||
    (capabilities.freshness === "pull-request-if-present" &&
      snapshot !== undefined)
  );
}

export async function prepareFlowPrAgentReviewState(
  options: PrepareFlowPrAgentReviewStateOptions,
): Promise<FlowPrAgentReviewState> {
  assertFlowScopeRequirements(options.capabilities, options.scopes);
  const kind = options.capabilities.sourceKind;
  if (!options.scopes.includes("diff")) {
    return {
      sourceSnapshot: await preparePrAgentReviewSource(
        options.octokit,
        options.context,
        kind,
        options.signal,
      ),
      reviewSnapshot: undefined,
    };
  }
  const reviewSnapshot = await preparePrAgentReview(
    options.octokit,
    options.context,
    kind,
    options.request,
    options.signal,
    { contextMode: "repository" },
  );
  return { sourceSnapshot: reviewSnapshot, reviewSnapshot };
}

function isWithin(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
  );
}

function assertInside(parent: string, child: string): string {
  const canonicalParent = resolve(parent);
  const canonicalChild = resolve(child);
  if (!isWithin(canonicalParent, canonicalChild)) {
    throw new FlowRuntimeError("Flow path escaped its task directory");
  }
  return canonicalChild;
}

export function requestText(context: ParsedGitHubContext): string {
  const raw =
    isIssueCommentEvent(context) || isPullRequestReviewCommentEvent(context)
      ? context.payload.comment.body
      : isPullRequestReviewEvent(context)
        ? (context.payload.review.body ?? "")
        : "";
  return sanitizeContent(raw);
}

export function scopeMounts(
  plan: ExecutionPlan,
  paths: Readonly<
    Record<"head" | "base" | "review" | "worktree", string | undefined>
  >,
): readonly IsolatedCliMount[] {
  return plan.scope.map((scope) => {
    const hostKey =
      scope.scope === "diff"
        ? "review"
        : scope.scope === "worktree"
          ? "worktree"
          : scope.scope;
    const source = paths[hostKey];
    if (!source) {
      throw new FlowRuntimeError(`Flow scope ${scope.scope} was not prepared`);
    }
    return {
      scope: scope.scope === "diff" ? "review" : scope.scope,
      source,
      target: scope.mountPath,
      readOnly: !scope.writable,
    };
  });
}

export function flowNativeTools(plan: ExecutionPlan): readonly string[] {
  return Object.freeze(
    [...new Set(plan.tools.flatMap(({ backendTools }) => backendTools))].filter(
      (tool) => tool !== "exec_command",
    ),
  );
}

export function flowWorkspaceTools(plan: ExecutionPlan): readonly string[] {
  if (plan.backend !== "codex") return Object.freeze([]);
  return Object.freeze([
    ...new Set(
      plan.tools
        .filter(({ capability }) =>
          ["list", "read", "search"].includes(capability),
        )
        .flatMap(({ backendTools }) => backendTools),
    ),
  ]);
}

export function resourceHomeFiles(
  resources: ResourceInstallPlan,
): readonly ManagedFlowHomeFile[] {
  return resources.homeFiles.map((file) => ({
    relativePath: file.path,
    content: file.content,
    mode: file.mode,
  }));
}

async function writeProjectFiles(
  headPath: string,
  resources: ResourceInstallPlan,
): Promise<void> {
  for (const file of resources.projectFiles) {
    const destination = assertInside(headPath, join(headPath, file.path));
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(destination, file.content, {
      flag: "wx",
      mode: file.mode,
    });
  }
}

export function createFlowDeadlineSignal(
  parent: AbortSignal,
  timeoutSeconds: number,
): AbortSignal {
  const timeoutMs = Math.min(timeoutSeconds * 1_000, 2_147_483_647);
  return AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
}

export function createStageDeadlineSignal(
  parent: AbortSignal,
  timeoutMs: number,
): AbortSignal {
  return AbortSignal.any([
    parent,
    AbortSignal.timeout(Math.min(timeoutMs, 2_147_483_647)),
  ]);
}

function totalTimeoutSeconds(
  plan: ExecutionPlan,
  options: RunFlowOptions,
): number {
  if (plan.flowId !== "pr-review-multi") return plan.timeoutSeconds;
  return Math.min(
    options.totalTimeoutSeconds ?? plan.timeoutSeconds,
    REVIEW_TOTAL_TIMEOUT_SECONDS,
  );
}

export async function prepareFlowRun(
  options: RunFlowOptions,
  planOverride?: ExecutionPlan,
): Promise<PreparedFlowRun> {
  const plan =
    planOverride ??
    (await (options.compilePlan ?? compileFlow)({
      root: options.root,
      flowId: options.flowId,
      settings: options.settings,
    }));
  if (plan.scope.some(({ scope }) => scope === "worktree")) {
    throw new FlowRuntimeError("Code-changing flows are not enabled in v1");
  }
  const isolatedStages = plan.flowId === "pr-review-multi";
  if (isolatedStages && !options.context.isPR) {
    throw new FlowRuntimeError(
      "The multi-review pipeline requires a pull request",
    );
  }
  const publication = resolveResultPublicationPlan(plan);
  const artifactScopes = repositoryArtifactScopes(plan.scope);
  assertFlowScopeRequirements(
    publication.publisher.capabilities,
    artifactScopes,
  );
  const signal = createFlowDeadlineSignal(
    options.signal,
    totalTimeoutSeconds(plan, options),
  );
  const resources = await prepareResources({
    actionRoot: options.root,
    plan,
  });
  const prefix = isolatedStages
    ? MULTI_RUN_PREFIX
    : `${SINGLE_RUN_PREFIX}${options.flowId}-`;
  const root = await mkdtemp(join(options.tempRoot, prefix));
  const snapshotRoot = isolatedStages
    ? join(root, "snapshot")
    : join(root, "scopes", "head");
  const contextRoot = isolatedStages ? join(root, "context") : undefined;
  const runtimeRoot = isolatedStages
    ? join(root, "runtime")
    : join(root, "runtime", "managed-cli");
  const artifactsRoot = isolatedStages
    ? join(root, "temp")
    : await mkdtemp(
        join(options.tempRoot, `agent-${options.flowId}-artifacts-`),
      );

  try {
    await Promise.all([
      mkdir(snapshotRoot, { recursive: true, mode: 0o700 }),
      mkdir(runtimeRoot, { recursive: true, mode: 0o700 }),
      mkdir(artifactsRoot, { recursive: true, mode: 0o700 }),
      ...(contextRoot === undefined
        ? []
        : [mkdir(contextRoot, { recursive: true, mode: 0o700 })]),
    ]);

    let sourceSnapshot: PrAgentReviewSourceSnapshot | undefined;
    let reviewSnapshot: PrAgentReviewSnapshot | undefined;
    let reviewArtifacts: PrReviewRepositoryArtifacts | undefined;
    let headPath: string;
    let basePath: string | undefined;
    let reviewPath: string | undefined;
    if (options.context.isPR) {
      const prepared = await (
        options.prepareState ??
        ((input) =>
          prepareFlowPrAgentReviewState({
            ...input,
            capabilities: publication.publisher.capabilities,
            request: input.request || "Review this pull request.",
            scopes: artifactScopes,
          }))
      )({
        octokit: options.octokit,
        context: options.context,
        request: requestText(options.context),
        signal,
      });
      sourceSnapshot = prepared.sourceSnapshot;
      reviewSnapshot = prepared.reviewSnapshot;
      if (
        publication.publisher.capabilities.snapshot === "required" &&
        reviewSnapshot === undefined
      ) {
        throw new FlowRuntimeError(
          "The selected result publication requires a review snapshot",
        );
      }
      reviewArtifacts = await (
        options.materializeArtifacts ?? materializePrReviewRepositoryArtifacts
      )({
        sourceSnapshot,
        reviewSnapshot,
        scopes: artifactScopes,
        repositoryCwd: options.cwd,
        workspaceRoot: snapshotRoot,
        githubToken: options.githubToken,
        signal,
      });
      headPath = reviewArtifacts.headPath;
      basePath = reviewArtifacts.basePath ?? undefined;
      reviewPath = reviewArtifacts.reviewPath ?? undefined;
      if (isolatedStages && reviewPath === undefined) {
        throw new FlowRuntimeError(
          "The multi-review snapshot did not materialize its diff",
        );
      }
    } else {
      if (artifactScopes.some((scope) => scope !== "head")) {
        throw new FlowRuntimeError(
          "Repository base and diff scopes require a pull request",
        );
      }
      const headSha = execFileSync(
        "git",
        ["rev-parse", "--verify", "HEAD^{commit}"],
        {
          cwd: options.cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
      headPath = snapshotRoot;
      await createReadOnlyAgentTaskWorkspace(
        options.cwd,
        headPath,
        headSha,
        signal,
      );
    }

    await Promise.all([
      isolateTargetConfiguration(headPath),
      isolateTargetConfiguration(basePath),
    ]);
    await writeProjectFiles(headPath, resources);
    const diffDigest = reviewSnapshot ? sha256(reviewSnapshot.diff) : undefined;
    const snapshotId = sha256(
      reviewSnapshot
        ? [
            reviewSnapshot.repository.fullName,
            reviewSnapshot.number,
            reviewSnapshot.baseSha,
            reviewSnapshot.headSha,
            diffDigest,
          ].join("\0")
        : headPath,
    );
    const prepared: PreparedFlowRun = Object.freeze({
      options,
      plan,
      publication,
      resources,
      signal,
      root,
      artifactsRoot,
      runtimeRoot,
      ...(isolatedStages ? {} : { singleTaskRoot: root }),
      ...(contextRoot === undefined ? {} : { contextRoot }),
      ...(isolatedStages
        ? {
            sharedRoots: Object.freeze([
              snapshotRoot,
              contextRoot!,
              runtimeRoot,
            ]),
          }
        : {}),
      ...(sourceSnapshot === undefined ? {} : { sourceSnapshot }),
      ...(reviewSnapshot === undefined ? {} : { reviewSnapshot }),
      ...(reviewArtifacts === undefined ? {} : { reviewArtifacts }),
      headPath,
      ...(basePath === undefined ? {} : { basePath }),
      ...(reviewPath === undefined ? {} : { reviewPath }),
      ...(diffDigest === undefined ? {} : { diffDigest }),
      snapshotId,
    });
    options.runtimeHooks?.onPrepared?.(prepared);
    return prepared;
  } catch (error) {
    await removeFlowTree(root).catch(() => {});
    throw error;
  }
}

export async function runFlowStage<TResult = unknown>(
  prepared: PreparedFlowRun,
  spec: FlowStageSpec,
): Promise<FlowStageExecution<TResult>> {
  const singleRoot = prepared.singleTaskRoot;
  const stageRoot =
    spec.stageRoot ?? singleRoot ?? join(prepared.root, "stages", spec.stageId);
  const stageTemp =
    spec.tempRoot ??
    (singleRoot === undefined
      ? join(prepared.root, "temp", spec.stageId)
      : prepared.artifactsRoot);
  await mkdir(stageRoot, { recursive: true, mode: 0o700 });
  await mkdir(stageTemp, { recursive: true, mode: 0o700 });
  const ipc = await createResultIpcLease(stageRoot);
  const mounts = [...spec.mounts, ipc.mount];
  const draft = spec.createDraft({
    ...(spec.resultLimits === undefined ? {} : { limits: spec.resultLimits }),
    ...(spec.resultIdFactory === undefined
      ? {}
      : { resultIdFactory: spec.resultIdFactory }),
  });
  const broker = new ResultUnixSocketBroker({
    socketPath: ipc.hostSocketPath,
    handler: new ResultJsonRpcHandler(draft, {
      authorize: createResultCallerAuthorizer(prepared.plan.backend),
    }),
  });
  let turnIndex = 0;
  const runTurn = async (resume: StageResume): Promise<ManagedAgentOutcome> => {
    if (resume !== undefined) {
      const idle = await broker.waitForIdle();
      if (!idle) {
        throw new FlowRuntimeError(
          "The previous result MCP bridge did not disconnect before resume",
        );
      }
    }
    turnIndex += 1;
    broker.openTrustedConnectionWindow(
      `${spec.stageId}-${resume === undefined ? "initial" : "resume"}-${turnIndex}`,
    );
    const flow: ManagedFlowOptions = {
      taskRoot: stageRoot,
      mounts,
      ...(prepared.sharedRoots === undefined
        ? {}
        : { sharedRoots: prepared.sharedRoots }),
      workingDirectory: "/agent/workspace",
      runtimeRoot: prepared.runtimeRoot,
      ...(spec.homeRoot === undefined && singleRoot === undefined
        ? { homeRoot: join(stageRoot, "home") }
        : spec.homeRoot === undefined
          ? {}
          : { homeRoot: spec.homeRoot }),
      reuseRuntime: resume !== undefined || spec.reuseRuntime,
      retainRuntime: spec.retainRuntime?.(resume) ?? resume === undefined,
      nativeTools: spec.managed.nativeTools,
      enableSubagents: spec.managed.enableSubagents,
      enableSkills: spec.managed.enableSkills,
      shellEnabled: spec.managed.shellEnabled,
      applyPatchEnabled: spec.managed.applyPatchEnabled,
      workspaceTools: spec.managed.workspaceTools,
      homeFiles: spec.managed.homeFiles,
      resultMcp: {
        serverId: RESULT_MCP_SERVER_ID,
        socketPath: ipc.sandboxSocketPath,
      },
      ...(resume === undefined ? {} : { resume }),
    };
    const outcome = await (prepared.options.runManaged ?? runManagedAgent)({
      backend: prepared.plan.backend,
      inputs: prepared.options.inputs,
      cwd: prepared.headPath,
      agentName: spec.agentName,
      stageId: spec.stageId,
      diagnosticsRoot:
        prepared.options.diagnosticsRoot ??
        join(prepared.options.tempRoot, "agent-diagnostics"),
      tempRoot: stageTemp,
      prompt: resume === undefined ? spec.prompt : spec.resumePrompt,
      signal: spec.signal,
      profile: spec.profile,
      flow,
      ...(spec.beforeModelRequest === undefined
        ? {}
        : { beforeModelRequest: spec.beforeModelRequest }),
    });
    spec.onOutcome?.(outcome);
    return outcome;
  };

  try {
    await broker.start();
    const executed = await executeDraft(draft, runTurn, spec.signal);
    const execution = Object.freeze({
      finalized: executed.finalized as FinalizedResult<unknown, TResult>,
      outcome: executed.outcome,
      resumeCount: executed.resumeCount,
    });
    prepared.options.runtimeHooks?.onStage?.(
      spec.stageId,
      execution as FlowStageExecution<unknown>,
    );
    return execution;
  } finally {
    await broker.close().catch(() => {});
    await ipc.close().catch(() => {});
    if (spec.cleanupStage) {
      await removeFlowTree(stageRoot).catch(() => {});
      await removeFlowTree(stageTemp).catch(() => {});
    }
  }
}

export async function publishFlowRun(
  prepared: PreparedFlowRun,
  finalized: FinalizedResult<unknown, unknown>,
): Promise<ResultPublicationOutcome> {
  const outcome = await prepared.publication.publish({
    octokit: prepared.options.octokit,
    context: prepared.options.context,
    finalized,
    ...(prepared.sourceSnapshot === undefined
      ? {}
      : { sourceSnapshot: prepared.sourceSnapshot }),
    ...(prepared.reviewSnapshot === undefined
      ? {}
      : { reviewSnapshot: prepared.reviewSnapshot }),
    signal: prepared.signal,
  });
  prepared.options.runtimeHooks?.onPublished?.(outcome);
  return outcome;
}

export async function disposeFlowRun(prepared: PreparedFlowRun): Promise<void> {
  await removeFlowTree(prepared.root).catch(() => {});
}
