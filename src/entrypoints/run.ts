#!/usr/bin/env bun

/**
 * Managed-only entrypoint for the Agent Action.
 *
 * GitHub event validation and publication stay here. The selected backend is
 * always executed through runManagedAgent(), which owns the isolated CLI,
 * gateway, timeout, cancellation and normalized result artifacts.
 */

import * as core from "@actions/core";
import { isAbsolute, join, resolve } from "path";
import { execFileSync } from "child_process";
import { appendFile, mkdir, mkdtemp, rm } from "fs/promises";
import { setupGitHubToken } from "../github/token";
import {
  checkBotActorPullRequestAuthor,
  checkWritePermissions,
} from "../github/validation/permissions";
import { checkHumanActor } from "../github/validation/actor";
import {
  isCommentOnRefusedForkPr,
  isRefusedForkEvent,
} from "../github/validation/fork-pr";
import { createOctokit } from "../github/api/client";
import type { Octokits } from "../github/api/client";
import {
  parseGitHubContext,
  isEntityContext,
  isIssueCommentEvent,
  isPullRequestEvent,
  isPullRequestReviewCommentEvent,
  isPullRequestReviewEvent,
  isWorkflowRunEvent,
} from "../github/context";
import type { GitHubContext, GitHubContextSource } from "../github/context";
import {
  preparePrAgentReview,
  publishPrAgentReview,
  revalidatePrAgentReview,
  type PrAgentReviewContextMode,
  type PrAgentReviewPublicationResult,
} from "../github/pr-agent-review";
import {
  materializePrReviewRepositoryContext,
  WORKSPACE_TOOL_ALLOWED_TOOLS,
} from "../github/pr-review-repository-context";
import { detectMode } from "../modes/detector";
import { prepareManagedIssueTask } from "../modes/tag";
import {
  createAgentTaskWorkspace,
  publishAgentTaskChanges,
} from "../github/operations/agent-task-changes";
import {
  readManagedAgentDiagnostics,
  runManagedAgent,
  type ManagedAgentDiagnostics,
  type ManagedAgentOutcome,
} from "../managed-agent";
import {
  checkContainsTrigger,
  isModeration,
} from "../github/validation/trigger";
import { updateCommentLink } from "./update-comment-link";
import {
  formatNormalizedReport,
  readNormalizedRunReport,
} from "./normalized-report";
import { redactSecrets } from "../github/utils/sanitizer";
import { registerAsyncCancellation } from "../../base-action/src/cancel";
import {
  collectActionInputs,
  readActionInput,
} from "../../base-action/src/action-inputs";
import type { AgentRunOutcome } from "../../base-action/src/contracts";
import { FlowRunFailure, runFlow } from "../flows/run-flow";
import { parseRepositorySettings } from "../flows/settings";
import {
  AGENT_BACKENDS,
  FLOW_IDS,
  agentBackendSchema,
  flowIdSchema,
  type FlowId,
} from "../flows/schema";
import {
  AgentRunCancelledError,
  agentContractErrorText,
  annotateAgentDiagnostics,
  publishAgentDiagnostics,
  publishAgentOutcome,
  type DiagnosticFailure,
} from "../agent-execution";
import { escapeConsoleOutput } from "../../base-action/src/log";
import {
  createBestEffortDiagnosticSession,
  type DiagnosticRepositoryContext,
} from "../diagnostics/session";

export function classifyPrAgentReviewPublicationFailure(
  result: Exclude<PrAgentReviewPublicationResult, { status: "published" }>,
): DiagnosticFailure {
  const resultValidation = result.status === "invalid";
  return {
    status: result.status === "stale" ? "stale" : "failure",
    phase: resultValidation ? "result-validation" : "publish",
    errorCode: resultValidation
      ? "RESULT_VALIDATION_ERROR"
      : "PUBLICATION_ERROR",
    errorMessage: result.message,
  };
}

class PrAgentReviewPublicationError extends Error {
  constructor(
    message: string,
    readonly diagnostic: DiagnosticFailure,
  ) {
    super(message);
    this.name = "PrAgentReviewPublicationError";
  }
}

export function selectedManagedPrContext(
  inputs: Readonly<Record<string, string | undefined>>,
  managedPr: string | undefined,
): PrAgentReviewContextMode {
  const value = (readActionInput(inputs, "managed_pr_context").value ??
    "diff") as PrAgentReviewContextMode;
  if (value !== "diff" && value !== "repository") {
    throw new Error("managed_pr_context must be diff or repository");
  }
  if (managedPr === undefined && value !== "diff") {
    throw new Error("managed_pr_context requires a managed PR mode");
  }
  return value;
}

async function publishRepositoryPreparationFailure(input: {
  readonly runnerTempRoot: string;
  readonly backend: "claude" | "codex" | "codebuddy";
  readonly mode: "summary" | "full";
  readonly token: string;
  readonly phase: "snapshot" | "repository-materialization";
  readonly errorMessage: string;
  readonly repositoryContext?: DiagnosticRepositoryContext;
}): Promise<void> {
  try {
    const session = createBestEffortDiagnosticSession({
      runnerTempRoot: join(input.runnerTempRoot, "agent-diagnostics"),
      backend: input.backend,
      mode: input.mode,
    });
    session.addSecret(input.token);
    session.host(
      `repository context phase=${input.phase} failure=${redactSecrets(input.errorMessage)}`,
    );
    const finished = session.finish({
      backend: input.backend,
      status: "failure",
      errorCode: "REPOSITORY_CONTEXT_ERROR",
      errorMessage: input.errorMessage,
      phase: input.phase,
      ...(input.repositoryContext === undefined
        ? {}
        : { repositoryContext: input.repositoryContext }),
    });
    if (finished.diagnosticDir) {
      publishAgentDiagnostics({
        directory: finished.diagnosticDir,
        summaryFile: finished.summaryPath,
      });
    }
  } catch {
    console.error("Failed to publish repository-context diagnostics");
  }
}

export interface RunDependencies {
  readonly inputs?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly context?: GitHubContextSource;
  readonly registerCancellation?: typeof registerAsyncCancellation;
  readonly createOctokit?: typeof createOctokit;
  readonly runFlow?: typeof runFlow;
  readonly runManagedAgent?: typeof runManagedAgent;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

function withoutManagedDiagnostics(
  outcome: ManagedAgentOutcome,
): AgentRunOutcome {
  const { diagnostics, ...plain } = outcome;
  void diagnostics;
  return plain;
}

function tryReadAgentReport(
  outcome: AgentRunOutcome,
): ReturnType<typeof readNormalizedRunReport> | undefined {
  const resultFile = outcome.artifacts.resultFile;
  if (resultFile === undefined) return undefined;
  try {
    return readNormalizedRunReport({
      resultFile,
      expectedRunId: outcome.runId,
    });
  } catch (error) {
    console.error(`Failed to read the agent run report (${String(error)})`);
    return undefined;
  }
}

async function writeAgentStepSummary(outcome: AgentRunOutcome): Promise<void> {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;

  const report = tryReadAgentReport(outcome);
  if (report !== undefined) {
    try {
      await appendFile(summaryFile, `${formatNormalizedReport(report)}\n`);
      console.log("Wrote the agent run report");
      return;
    } catch (error) {
      console.error(`Failed to write the agent run report (${String(error)})`);
    }
  }

  const fallback =
    "## Agent Run\n\n" +
    `- Status: \`${outcome.status}\`\n` +
    `- Backend: \`${outcome.backend}\`\n` +
    (outcome.error === undefined
      ? ""
      : `- Error: \`${outcome.error.code}\`\n`) +
    "\nToken usage and cost are unknown for this run.\n";
  try {
    await appendFile(summaryFile, fallback);
  } catch {
    console.error("Failed to write the agent run report");
  }
}

const FORK_REFUSED =
  'Skipped, because allow_fork_prs is not true and this pull request or workflow run is from a fork. To allow forks, set allow_fork_prs: "true" after reviewing the fork security guidance.';

const CREDENTIAL_ENV_NAMES: readonly string[] = [
  "CLAUDE_MAIN_API_KEY",
  "CLAUDE_SUBAGENT_API_KEY",
  "CODEX_MAIN_API_KEY",
  "CODEX_SUBAGENT_API_KEY",
  "CODEBUDDY_API_KEY",
];

function assertRoutableAgentBackend(
  inputs: Readonly<Record<string, string | undefined>>,
): void {
  const requested = readActionInput(inputs, "agent_backend")
    .value?.trim()
    .toLowerCase();
  if (
    requested === undefined ||
    agentBackendSchema.safeParse(requested).success
  ) {
    return;
  }
  throw new Error(
    `INVALID_INPUT: Unknown agent_backend value; expected one of ${AGENT_BACKENDS.join(", ")}`,
  );
}

export function hasRepositoryCredentials(
  context: GitHubContext,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    isWorkflowRunEvent(context) ||
    env.GITHUB_EVENT_NAME === "pull_request_target" ||
    ((context.payload.repository as { private?: boolean } | undefined)
      ?.private === true &&
      (Boolean(env.DEFAULT_WORKFLOW_TOKEN) ||
        Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL) ||
        CREDENTIAL_ENV_NAMES.some((name) => Boolean(env[name]))))
  );
}

export function selectedFlowId(
  inputs: Readonly<Record<string, string | undefined>>,
): FlowId | undefined {
  const value = readActionInput(inputs, "flow_id").value?.trim();
  if (value === undefined || value === "") return undefined;
  const parsed = flowIdSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`flow_id must be ${FLOW_IDS.join(" or ")}`);
}

export function selectedPrMentionFlowId(
  body: string,
): "comment" | "pr-review-multi" {
  return /(?:^|\s)@agent\s+\/?review-pr(?:\s|$)/i.test(body)
    ? "pr-review-multi"
    : "comment";
}

export function selectedManagedBackend(
  inputs: Readonly<Record<string, string | undefined>>,
): "claude" | "codex" | "codebuddy" {
  const value =
    readActionInput(inputs, "agent_backend").value?.trim().toLowerCase() ??
    "codex";
  const parsed = agentBackendSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error("INVALID_INPUT: agent_backend is not routable");
}

export function hasManagedTrigger(
  flowId: FlowId | undefined,
  managedPr: string | undefined,
  modeName: string,
  context: GitHubContext,
): boolean {
  if (
    flowId === "pr-review" ||
    flowId === "pr-review-multi" ||
    managedPr === "review"
  ) {
    return true;
  }
  if (flowId === "comment" || managedPr === "mention" || modeName === "tag") {
    return isEntityContext(context) && checkContainsTrigger(context);
  }
  return (
    !!context.inputs?.prompt &&
    !(isEntityContext(context) && isModeration(context))
  );
}

export async function run(dependencies: RunDependencies = {}): Promise<void> {
  delete process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;

  const actionInputs = dependencies.inputs ?? collectActionInputs(process.env);
  const cwd = dependencies.cwd ?? process.cwd();
  const flowId = selectedFlowId(actionInputs);
  const managedPr = readActionInput(actionInputs, "managed_pr").value;
  const managedPrContext = selectedManagedPrContext(actionInputs, managedPr);
  assertRoutableAgentBackend(actionInputs);
  if (
    managedPr !== undefined &&
    managedPr !== "mention" &&
    managedPr !== "review"
  ) {
    throw new Error("managed_pr must be mention or review");
  }
  const managedBackend = selectedManagedBackend(actionInputs);

  let githubToken: string | undefined;
  let commentId: number | undefined;
  let claudeBranch: string | undefined;
  let baseBranch: string | undefined;
  let claudeSuccess = false;
  let prepareSuccess = true;
  let prepareError: string | undefined;
  let context: GitHubContext | undefined;
  let octokit: Octokits | undefined;
  let prepareCompleted = false;
  let isFinishing = false;
  let agentOutcome: AgentRunOutcome | undefined;
  let agentDiagnostics: ManagedAgentDiagnostics | undefined;
  let managedIssue = false;
  let taskPublished = false;
  let taskDirectory: string | undefined;
  let repositoryPreparationPhase:
    | "snapshot"
    | "repository-materialization"
    | undefined;
  let repositoryPreparationContext: DiagnosticRepositoryContext | undefined;

  const agentController = new AbortController();
  const agentLifecycle = deferred<void>();
  const disposeAgentBridge = (
    dependencies.registerCancellation ?? registerAsyncCancellation
  )({
    controller: agentController,
    finished: agentLifecycle.promise,
    isFinishing: () => isFinishing,
  });

  const assertAgentNotCancelled = (): void => {
    if (agentController.signal.aborted) {
      throw new AgentRunCancelledError();
    }
  };

  try {
    context = parseGitHubContext(dependencies.context);
    if (context.inputs.allowedNonWriteUsers) {
      throw new Error(
        "allowed_non_write_users is not supported with the GitHub Actions job token",
      );
    }
    assertAgentNotCancelled();

    let prRequest = "";
    if (managedPr !== undefined) {
      if (
        context.inputs.prompt ||
        readActionInput(actionInputs, "prompt").value ||
        (dependencies.context?.eventName ?? process.env.GITHUB_EVENT_NAME) ===
          "pull_request_target" ||
        !isEntityContext(context) ||
        !context.isPR
      ) {
        throw new Error(
          "managed_pr requires a supported PR event without a prompt input",
        );
      }
      if (managedPr === "review") {
        if (!isPullRequestEvent(context) || context.eventAction !== "opened") {
          throw new Error("managed_pr review requires pull_request.opened");
        }
        prRequest =
          "Review this pull request for actionable correctness, regression, and security issues.";
      } else if (
        (isIssueCommentEvent(context) ||
          isPullRequestReviewCommentEvent(context)) &&
        context.eventAction === "created"
      ) {
        prRequest = context.payload.comment.body;
      } else if (
        isPullRequestReviewEvent(context) &&
        context.eventAction === "submitted"
      ) {
        prRequest = context.payload.review.body ?? "";
      } else {
        throw new Error(
          "managed_pr mention requires a new PR comment or review",
        );
      }
    }

    const isRefusedFork = isRefusedForkEvent(context);
    if (isRefusedFork && !hasRepositoryCredentials(context, process.env)) {
      core.warning(FORK_REFUSED);
      return;
    }

    const modeName = detectMode(context);
    console.log(
      `Auto-detected mode: ${modeName} for event: ${context.eventName}`,
    );

    githubToken = setupGitHubToken();
    octokit = (dependencies.createOctokit ?? createOctokit)(githubToken);
    if (managedPr === undefined) {
      process.env.GITHUB_TOKEN = githubToken;
      process.env.GH_TOKEN = githubToken;
    }

    if (isEntityContext(context) || isWorkflowRunEvent(context)) {
      const hasWritePermissions = await checkWritePermissions(
        octokit.rest,
        context,
      );
      if (!hasWritePermissions) {
        throw new Error(
          "Actor does not have write permissions to the repository",
        );
      }
    }
    assertAgentNotCancelled();

    const containsTrigger = hasManagedTrigger(
      flowId,
      managedPr,
      modeName,
      context,
    );
    console.log(`Mode: ${modeName}`);
    console.log(`Trigger result: ${containsTrigger}`);
    if (!containsTrigger) {
      console.log("No trigger found, skipping remaining steps");
      return;
    }

    const botActorAllowed = await checkBotActorPullRequestAuthor(
      octokit.rest,
      context,
    );
    if (!botActorAllowed) {
      throw new Error(
        "A bot acted on this pull request, but its author does not have write access",
      );
    }
    assertAgentNotCancelled();

    if (
      isRefusedFork ||
      (await isCommentOnRefusedForkPr(octokit.rest, context))
    ) {
      await checkHumanActor(octokit.rest, context);
      assertAgentNotCancelled();
      core.warning(FORK_REFUSED);
      return;
    }
    assertAgentNotCancelled();

    managedIssue =
      flowId === undefined &&
      managedPr === undefined &&
      modeName === "tag" &&
      context.eventName === "issue_comment" &&
      !context.isPR &&
      context.eventAction === "created";
    if (
      flowId === undefined &&
      managedPr === undefined &&
      !managedIssue &&
      (modeName !== "agent" ||
        isEntityContext(context) ||
        isWorkflowRunEvent(context))
    ) {
      throw new Error(
        "Managed CLI supports ordinary Issue comments and explicit trusted tasks",
      );
    }
    if (
      context.inputs.allowedBots ||
      context.inputs.useCommitSigning ||
      context.inputs.sshSigningKey
    ) {
      throw new Error(
        "Managed CLI requires a human with standard repository permissions and unsigned task commits",
      );
    }
    const tempRoot = actionInputs.RUNNER_TEMP;
    if (!tempRoot || !isAbsolute(tempRoot)) {
      throw new Error(
        "Managed CLI requires a runner-owned temporary directory",
      );
    }

    if (flowId !== undefined) {
      if (!isEntityContext(context)) {
        throw new Error("flow_id requires an entity event");
      }
      await checkHumanActor(octokit.rest, context);
      assertAgentNotCancelled();
      const settings = parseRepositorySettings(actionInputs);
      const flowResult = await (dependencies.runFlow ?? runFlow)({
        root: resolve(import.meta.dir, "../.."),
        flowId,
        settings,
        inputs: actionInputs,
        context,
        octokit: octokit.rest,
        githubToken,
        cwd,
        tempRoot: actionInputs.RUNNER_TEMP!,
        diagnosticsRoot: join(tempRoot, "agent-diagnostics"),
        signal: agentController.signal,
        ...(dependencies.runManagedAgent === undefined
          ? {}
          : { runManaged: dependencies.runManagedAgent }),
      });
      agentOutcome = withoutManagedDiagnostics(flowResult.agentOutcome);
      agentDiagnostics = flowResult.agentOutcome.diagnostics;
      publishAgentOutcome(agentOutcome, agentDiagnostics);
      prepareCompleted = true;
      core.setOutput("flow_id", flowResult.flowId);
      core.setOutput("result_status", flowResult.resultStatus);
      core.setOutput("publication_status", flowResult.publicationStatus);
      core.setOutput(
        "run_status",
        flowResult.publicationStatus === "published" ? "success" : "skipped",
      );
      core.setOutput(
        "conclusion",
        flowResult.publicationStatus === "published" ? "success" : "neutral",
      );
      return;
    }

    if (managedPr !== undefined && isEntityContext(context)) {
      await checkHumanActor(octokit.rest, context);
      assertAgentNotCancelled();
      if (managedPrContext === "repository") {
        repositoryPreparationPhase = "snapshot";
      }
      const snapshot = await preparePrAgentReview(
        octokit.rest,
        context,
        managedPr,
        prRequest,
        agentController.signal,
        { contextMode: managedPrContext },
      );
      assertAgentNotCancelled();
      if (managedPrContext === "repository") {
        repositoryPreparationContext = {
          contextMode: "repository",
          repository: snapshot.repository.fullName,
          headSha: snapshot.headSha,
          baseSha: snapshot.baseSha,
          changedFiles: snapshot.files.length,
          snapshotEntries: 0,
          snapshotBytes: 0,
          diffBytes: snapshot.diffBytes,
          allowedTools: WORKSPACE_TOOL_ALLOWED_TOOLS,
          listCalls: 0,
          readCalls: 0,
          searchCalls: 0,
          filesRead: 0,
          bytesRead: 0,
          searchHits: 0,
          searchBytes: 0,
          truncated: false,
          errors: 0,
        };
        repositoryPreparationPhase = "repository-materialization";
      }
      taskDirectory = await mkdtemp(join(tempRoot, "managed-pr-"));
      let workspace: string;
      let repositoryContext:
        | Awaited<ReturnType<typeof materializePrReviewRepositoryContext>>
        | undefined;
      if (managedPrContext === "repository") {
        repositoryContext = await materializePrReviewRepositoryContext({
          snapshot,
          repositoryCwd: cwd,
          workspaceRoot: taskDirectory,
          githubToken,
          signal: agentController.signal,
        });
        workspace = repositoryContext.headPath;
        await revalidatePrAgentReview(
          octokit.rest,
          snapshot,
          agentController.signal,
        );
      } else {
        workspace = join(taskDirectory, "workspace");
        await mkdir(workspace);
      }
      assertAgentNotCancelled();
      const runTempRoot = await mkdtemp(
        join(tempRoot, "managed-agent-result-"),
      );
      prepareCompleted = true;
      assertAgentNotCancelled();
      const managedOutcome = await (
        dependencies.runManagedAgent ?? runManagedAgent
      )({
        backend: managedBackend,
        inputs: actionInputs,
        cwd: workspace,
        ...(repositoryContext === undefined
          ? {}
          : {
              sandboxRoot: repositoryContext.root,
              repositoryContext: {
                repository: repositoryContext.repository,
                number: repositoryContext.number,
                headSha: repositoryContext.headSha,
                baseSha: repositoryContext.baseSha,
                headPath: repositoryContext.headPath,
                basePath: repositoryContext.basePath,
                reviewPath: repositoryContext.reviewPath,
                changedFiles: repositoryContext.changedFiles,
                snapshotEntries: repositoryContext.snapshotEntries,
                snapshotBytes: repositoryContext.snapshotBytes,
                diffBytes: repositoryContext.diffBytes,
                allowedTools: repositoryContext.allowedTools,
              },
            }),
        tempRoot: runTempRoot,
        profile: "read-only",
        prompt: snapshot.prompt,
        signal: agentController.signal,
        ...(managedPrContext === "repository"
          ? {
              beforeModelRequest: async () => {
                if (octokit === undefined) {
                  throw new Error("GitHub client is unavailable");
                }
                await revalidatePrAgentReview(
                  octokit.rest,
                  snapshot,
                  agentController.signal,
                );
              },
            }
          : {}),
      });
      agentDiagnostics = managedOutcome.diagnostics;
      agentOutcome = withoutManagedDiagnostics(managedOutcome);
      assertAgentNotCancelled();
      if (agentOutcome.status === "success") {
        const publication = await publishPrAgentReview(
          octokit.rest,
          snapshot,
          agentOutcome.finalText ?? "",
          agentController.signal,
        );
        assertAgentNotCancelled();
        if (publication.status !== "published") {
          throw new PrAgentReviewPublicationError(
            publication.message,
            classifyPrAgentReviewPublicationFailure(publication),
          );
        }
      }
      publishAgentOutcome(agentOutcome, agentDiagnostics);
      return;
    }

    const task = managedIssue
      ? await prepareManagedIssueTask(context, octokit, githubToken, {
          onTrackingComment: (id) => {
            commentId = id;
            assertAgentNotCancelled();
          },
          checkCancellation: assertAgentNotCancelled,
        })
      : undefined;
    if (task) {
      claudeBranch = task.branchInfo.claudeBranch;
      baseBranch = task.branchInfo.baseBranch;
      if (!claudeBranch) {
        throw new Error("Issue setup did not assign a task branch");
      }
    } else {
      await checkHumanActor(octokit.rest, context);
    }
    const prompt = task?.prompt ?? context.inputs.prompt;
    if (!prompt?.trim()) throw new Error("Managed CLI requires a prompt");
    assertAgentNotCancelled();
    const baseSha = execFileSync(
      "git",
      ["rev-parse", "--verify", "HEAD^{commit}"],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    taskDirectory = await mkdtemp(join(tempRoot, "managed-agent-"));
    const workspace = join(taskDirectory, "workspace");
    await createAgentTaskWorkspace(cwd, workspace, baseSha);
    const runTempRoot = await mkdtemp(join(tempRoot, "managed-agent-result-"));
    prepareCompleted = true;
    assertAgentNotCancelled();
    const managedOutcome = await (
      dependencies.runManagedAgent ?? runManagedAgent
    )({
      backend: managedBackend,
      inputs: actionInputs,
      cwd: workspace,
      tempRoot: runTempRoot,
      profile: managedIssue ? "workspace-write" : "read-only",
      prompt,
      signal: agentController.signal,
    });
    agentDiagnostics = managedOutcome.diagnostics;
    agentOutcome = withoutManagedDiagnostics(managedOutcome);
    if (agentOutcome.status === "success" && task && claudeBranch) {
      assertAgentNotCancelled();
      await task.setUpPublication();
      assertAgentNotCancelled();
      taskPublished = await publishAgentTaskChanges({
        cwd,
        workspace,
        baseSha,
        branch: claudeBranch,
        signal: agentController.signal,
      });
    }
    claudeSuccess = agentOutcome.status === "success";
    publishAgentOutcome(agentOutcome, agentDiagnostics);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (error instanceof FlowRunFailure && error.agentOutcome !== undefined) {
      agentOutcome = withoutManagedDiagnostics(error.agentOutcome);
      agentDiagnostics = error.agentOutcome.diagnostics;
      publishAgentOutcome(agentOutcome, agentDiagnostics);
    }
    if (agentDiagnostics && agentOutcome?.status === "success") {
      const diagnostic =
        error instanceof PrAgentReviewPublicationError
          ? error.diagnostic
          : (() => {
              const resultValidation =
                /final review report|finding .*right-side|report must|report summary|report exceeds|invalid file path/i.test(
                  errorMessage,
                );
              return {
                status: /changed after the review context was prepared/i.test(
                  errorMessage,
                )
                  ? ("stale" as const)
                  : ("failure" as const),
                phase: resultValidation
                  ? ("result-validation" as const)
                  : ("publish" as const),
                errorCode: resultValidation
                  ? "RESULT_VALIDATION_ERROR"
                  : "PUBLICATION_ERROR",
                errorMessage,
              };
            })();
      annotateAgentDiagnostics(agentDiagnostics, diagnostic);
    }
    const attachedDiagnostics =
      (error instanceof FlowRunFailure ? error.diagnostics : undefined) ??
      readManagedAgentDiagnostics(error) ??
      agentDiagnostics;
    if (attachedDiagnostics !== undefined) {
      publishAgentDiagnostics(attachedDiagnostics);
    } else if (
      !prepareCompleted &&
      managedPrContext === "repository" &&
      repositoryPreparationPhase !== undefined &&
      actionInputs.RUNNER_TEMP &&
      githubToken
    ) {
      await publishRepositoryPreparationFailure({
        runnerTempRoot: actionInputs.RUNNER_TEMP,
        backend: managedBackend,
        mode:
          readActionInput(actionInputs, "diagnostic_mode").value === "full"
            ? "full"
            : "summary",
        token: githubToken,
        phase: repositoryPreparationPhase,
        errorMessage,
        ...(repositoryPreparationContext === undefined
          ? {}
          : { repositoryContext: repositoryPreparationContext }),
      });
    }
    if (!prepareCompleted) {
      prepareSuccess = false;
      prepareError = redactSecrets(errorMessage);
    }
    if (agentController.signal.aborted) {
      core.setOutput("run_status", "cancelled");
      core.setOutput("conclusion", "failure");
    } else {
      core.setOutput("backend", managedBackend);
      core.setOutput("run_status", "failure");
      core.setOutput("conclusion", "failure");
    }
    const reported =
      error instanceof AgentRunCancelledError
        ? error.message
        : agentContractErrorText(error, errorMessage);
    core.setFailed(`Action failed with error: ${redactSecrets(reported)}`);
  } finally {
    isFinishing = true;
    agentLifecycle.resolve();
    disposeAgentBridge();

    if (taskDirectory) {
      try {
        await rm(taskDirectory, { recursive: true, force: true });
      } catch {
        core.setFailed("Managed CLI could not clean up its workspace");
      }
    }

    if (
      commentId &&
      context &&
      isEntityContext(context) &&
      githubToken &&
      octokit
    ) {
      try {
        const report =
          agentOutcome === undefined
            ? undefined
            : tryReadAgentReport(agentOutcome);
        const agentCostUsd = report?.usage.costUsd;
        await updateCommentLink({
          commentId,
          githubToken,
          claudeBranch,
          baseBranch: baseBranch || context.repository.default_branch || "main",
          triggerUsername: context.actor,
          context,
          octokit,
          claudeSuccess,
          outputFile: undefined,
          prepareSuccess,
          prepareError,
          useCommitSigning: false,
          ...(managedIssue && {
            managedTaskBranch: { published: taskPublished },
          }),
          ...(agentOutcome !== undefined && { agentOutcome }),
          ...(agentCostUsd !== undefined && { agentCostUsd }),
        });
      } catch (error) {
        console.error("Error updating comment with job link:", error);
      }
    }

    if (agentOutcome !== undefined) {
      await writeAgentStepSummary(agentOutcome);
    }

    const summaryFile = process.env.GITHUB_STEP_SUMMARY;
    if (summaryFile && (managedIssue || prepareError)) {
      const delivery = prepareError
        ? agentController.signal.aborted
          ? "Cancelled"
          : "Failed"
        : agentOutcome?.status === "success"
          ? taskPublished
            ? "Task branch published"
            : "No changes to publish"
          : "No task branch published";
      await appendFile(
        summaryFile,
        `\n### Managed task delivery\n\n${delivery}.\n`,
      ).catch(() =>
        console.error("Failed to write the managed task delivery summary"),
      );
    }

    core.setOutput(
      "branch_name",
      managedIssue && !taskPublished ? undefined : claudeBranch,
    );
  }
}

if (import.meta.main) {
  escapeConsoleOutput();
  run();
}
