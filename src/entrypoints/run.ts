#!/usr/bin/env bun

import * as core from "@actions/core";
import { isAbsolute, resolve } from "node:path";
import { appendFile } from "node:fs/promises";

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
  isEntityContext,
  isWorkflowRunEvent,
  parseGitHubContext,
} from "../github/context";
import type {
  GitHubContext,
  GitHubContextSource,
  ParsedGitHubContext,
} from "../github/context";
import {
  configuredCiWorkflow,
  isWorkflowRunReviewCandidate,
  resolveWorkflowRunReviewContext,
  type WorkflowRunReviewSkipped,
} from "../github/workflow-run-review";
import {
  collectActionInputs,
  readActionInput,
} from "../../base-action/src/action-inputs";
import { registerAsyncCancellation } from "../../base-action/src/cancel";
import {
  AGENT_BACKENDS,
  agentBackendSchema,
  flowIdSchema,
  type FlowId,
  type AgentBackend,
} from "../flows/schema";
import {
  runWorkflowEntrypoint,
  type WorkflowEntrypointResult,
} from "../flows/workflow-production-runtime";
import { routeReusableWorkflow } from "../flows/trigger-router";
import { parseRepositorySettings } from "../flows/settings";
import { IssueImplementationAuthorizationError } from "../flows/issue-implementation-authorization";
import { ImplementationPublicationError } from "../flows/implementation-publication";
import { ImplementationGitError } from "../flows/implementation-git";
import { redactSecrets } from "../github/utils/sanitizer";
import {
  AgentRunCancelledError,
  publishAgentDiagnostics,
  publishAgentOutcome,
} from "../agent-execution";
import type { AgentRunOutcome } from "../../base-action/src/contracts";

const FORK_REFUSED =
  'Skipped, because allow_fork_prs is not true and this pull request or workflow run is from a fork. To allow forks, set allow_fork_prs: "true" after reviewing the fork security guidance.';

const CREDENTIAL_ENV_NAMES: readonly string[] = [
  "CODEX_MAIN_API_KEY",
  "CODEX_SUBAGENT_API_KEY",
  "CODEBUDDY_API_KEY",
];

export interface RunDependencies {
  readonly inputs?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly context?: GitHubContextSource;
  readonly registerCancellation?: typeof registerAsyncCancellation;
  readonly createOctokit?: typeof createOctokit;
  readonly runWorkflow?: typeof runWorkflowEntrypoint;
  readonly resolveWorkflowRunReview?: typeof resolveWorkflowRunReviewContext;
  /** Host/test seams for GitHub policy checks. */
  readonly setupToken?: typeof setupGitHubToken;
  readonly checkWritePermissions?: typeof checkWritePermissions;
  readonly checkBotActor?: typeof checkBotActorPullRequestAuthor;
  readonly checkHumanActor?: typeof checkHumanActor;
  readonly isCommentOnRefusedForkPr?: typeof isCommentOnRefusedForkPr;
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
  outcome: WorkflowEntrypointResult["agentOutcome"],
): AgentRunOutcome | undefined {
  if (outcome === undefined) return undefined;
  const { diagnostics, ...plain } = outcome;
  void diagnostics;
  return plain;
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

export function selectedFlowId(
  inputs: Readonly<Record<string, string | undefined>>,
): FlowId | undefined {
  const value = readActionInput(inputs, "flow_id").value?.trim();
  if (value === undefined || value === "") return undefined;
  const parsed = flowIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      "flow_id must be comment, pr-review, implement, or implement-pr",
    );
  }
  return parsed.data;
}

export function selectedManagedBackend(
  inputs: Readonly<Record<string, string | undefined>>,
): AgentBackend {
  const value =
    readActionInput(inputs, "agent_backend").value?.trim().toLowerCase() ??
    "codex";
  const parsed = agentBackendSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("INVALID_INPUT: agent_backend is not routable");
  }
  return parsed.data;
}

export function assertFlowCallerInputs(
  inputs: Readonly<Record<string, string | undefined>>,
  context: GitHubContext,
): void {
  const promptInput = readActionInput(inputs, "prompt").value;
  const prompt = promptInput ?? context.inputs.prompt;
  if (prompt?.trim()) {
    throw new Error(
      "INVALID_INPUT: prompt overrides are not supported for event-routed workflows",
    );
  }
  if (readActionInput(inputs, "managed_pr").value !== undefined) {
    throw new Error(
      "INVALID_INPUT: managed_pr has been removed; route from the GitHub event",
    );
  }
  const managedPrContext = readActionInput(inputs, "managed_pr_context").value;
  if (managedPrContext !== undefined) {
    throw new Error(
      "INVALID_INPUT: managed_pr_context has been removed; flow scope comes from config/flows",
    );
  }
  if (context.inputs.triggerPhrase.trim() !== "@agent") {
    throw new Error(
      "INVALID_INPUT: current managed flows require the leading @agent trigger",
    );
  }
}

export function routeManagedInvocation(
  context: GitHubContext,
  requestedFlowId?: string,
): ReturnType<typeof routeReusableWorkflow> {
  if (!isEntityContext(context)) return null;
  return routeReusableWorkflow(context, {
    ...(requestedFlowId === undefined ? {} : { requestedFlowId }),
  });
}

export function hasManagedTrigger(
  context: GitHubContext,
  requestedFlowId?: string,
): boolean {
  return routeManagedInvocation(context, requestedFlowId) !== null;
}
async function appendWorkflowRunReviewSkipSummary(
  resolution: WorkflowRunReviewSkipped,
): Promise<void> {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const lines = [
    "## Automatic PR review skipped",
    "",
    `- Reason: \`${resolution.reason}\``,
    `- CI run: \`${resolution.workflowRunId}\` attempt \`${resolution.workflowRunAttempt}\``,
    `- CI conclusion: \`${resolution.conclusion ?? "unknown"}\``,
    `- Tested head: \`${resolution.testedHeadSha ?? "unknown"}\``,
    `- Current head: \`${resolution.currentHeadSha ?? "unknown"}\``,
    `- Pull request: \`${resolution.pullRequestNumber ?? "unknown"}\``,
    "",
  ];
  try {
    await core.summary.addRaw(lines.join("\n")).write();
  } catch {
    core.warning("Automatic PR review skip summary could not be written.");
  }
}

async function appendWorkflowSummary(
  result: WorkflowEntrypointResult,
): Promise<void> {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  const artifactSummary = result.diagnostics.artifact?.summaryPath;
  if (!summaryFile || artifactSummary === undefined) return;
  try {
    const summary = await Bun.file(artifactSummary).text();
    await appendFile(summaryFile, summary);
  } catch {
    core.warning(
      "Workflow diagnostics summary could not be added to the job summary.",
    );
  }
}

export async function run(dependencies: RunDependencies = {}): Promise<void> {
  delete process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;

  const actionInputs = dependencies.inputs ?? collectActionInputs(process.env);
  const cwd = dependencies.cwd ?? process.cwd();
  const requestedFlowId = selectedFlowId(actionInputs);
  assertRoutableAgentBackend(actionInputs);
  const managedBackend = selectedManagedBackend(actionInputs);

  let githubToken: string | undefined;
  let octokit: Octokits | undefined;
  let context: ParsedGitHubContext | undefined;
  let result: WorkflowEntrypointResult | null = null;
  let isFinishing = false;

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
    const parsedContext = parseGitHubContext(dependencies.context);
    assertFlowCallerInputs(actionInputs, parsedContext);
    if (parsedContext.inputs.allowedNonWriteUsers) {
      throw new Error(
        "allowed_non_write_users is not supported with the GitHub Actions job token",
      );
    }
    if (
      parsedContext.inputs.allowedBots ||
      parsedContext.inputs.useCommitSigning ||
      parsedContext.inputs.sshSigningKey
    ) {
      throw new Error(
        "Managed workflows require a human with standard repository permissions and unsigned task commits",
      );
    }
    assertAgentNotCancelled();

    if (isWorkflowRunEvent(parsedContext)) {
      const workflow = configuredCiWorkflow(actionInputs);
      if (!isWorkflowRunReviewCandidate(parsedContext, workflow)) {
        console.log(
          "No comment or pull_request workflow trigger is available.",
        );
        return;
      }
      if (requestedFlowId !== undefined && requestedFlowId !== "pr-review") {
        throw new Error(
          "INVALID_INPUT: workflow_run review dispatch requires flow_id pr-review",
        );
      }
      githubToken = (dependencies.setupToken ?? setupGitHubToken)();
      octokit = (dependencies.createOctokit ?? createOctokit)(githubToken);
      const resolution = await (
        dependencies.resolveWorkflowRunReview ?? resolveWorkflowRunReviewContext
      )({
        context: parsedContext,
        octokit: octokit.rest,
        workflow,
      });
      if (resolution.status === "skipped") {
        await appendWorkflowRunReviewSkipSummary(resolution);
        return;
      }
      context = resolution.context;
    } else if (isEntityContext(parsedContext)) {
      context = parsedContext;
    } else {
      console.log("No comment or pull_request workflow trigger is available.");
      return;
    }

    const routed = routeReusableWorkflow(context, {
      ...(requestedFlowId === undefined ? {} : { requestedFlowId }),
    });
    if (routed === null) {
      console.log("No comment or pull_request workflow trigger was found.");
      return;
    }

    const isRefusedFork = isRefusedForkEvent(context);
    if (isRefusedFork && !hasRepositoryCredentials(context, process.env)) {
      core.warning(FORK_REFUSED);
      return;
    }

    githubToken ??= (dependencies.setupToken ?? setupGitHubToken)();
    octokit ??= (dependencies.createOctokit ?? createOctokit)(githubToken);
    // workflow_run review resolves a pull_request context for routing, but the
    // write-permission guard must inspect the original workflow_run payload so
    // the upstream run actor is checked as well.
    const hasWritePermissions = await (
      dependencies.checkWritePermissions ?? checkWritePermissions
    )(octokit.rest, parsedContext);
    if (!hasWritePermissions) {
      throw new Error(
        "Actor does not have write permissions to the repository",
      );
    }
    assertAgentNotCancelled();

    const botActorAllowed = await (
      dependencies.checkBotActor ?? checkBotActorPullRequestAuthor
    )(octokit.rest, context);
    if (!botActorAllowed) {
      throw new Error(
        "A bot acted on this pull request, but its author does not have write access",
      );
    }
    if (
      isRefusedFork ||
      (await (
        dependencies.isCommentOnRefusedForkPr ?? isCommentOnRefusedForkPr
      )(octokit.rest, context))
    ) {
      await (dependencies.checkHumanActor ?? checkHumanActor)(
        octokit.rest,
        context,
      );
      core.warning(FORK_REFUSED);
      return;
    }
    await (dependencies.checkHumanActor ?? checkHumanActor)(
      octokit.rest,
      context,
    );
    assertAgentNotCancelled();

    const tempRoot = actionInputs.RUNNER_TEMP;
    if (!tempRoot || !isAbsolute(tempRoot)) {
      throw new Error(
        "Managed workflows require a runner-owned temporary directory",
      );
    }
    parseRepositorySettings(actionInputs);

    result = await (dependencies.runWorkflow ?? runWorkflowEntrypoint)({
      root: resolve(import.meta.dir, "../.."),
      inputs: actionInputs,
      context,
      octokit: octokit.rest,
      githubToken,
      cwd,
      tempRoot,
      diagnosticsRoot: resolve(tempRoot, "agent-diagnostics"),
      signal: agentController.signal,
      ...(requestedFlowId === undefined ? {} : { requestedFlowId }),
    });
    if (result === null) {
      console.log("The event did not route to a public workflow.");
      return;
    }

    const outcome = withoutManagedDiagnostics(result.agentOutcome);
    if (result.agentOutcome !== undefined && outcome !== undefined) {
      publishAgentOutcome(outcome, result.agentOutcome.diagnostics);
    }
    if (result.agentOutcome?.diagnostics !== undefined) {
      publishAgentDiagnostics(result.agentOutcome.diagnostics);
    }

    core.setOutput("flow_id", result.flowId);
    core.setOutput("backend", managedBackend);
    core.setOutput(
      "result_status",
      result.run.status === "succeeded" ? "valid" : "invalid",
    );
    core.setOutput("publication_status", result.publicationStatus);
    if (result.flowId === "implement" || result.flowId === "implement-pr") {
      const receipt = result.implementationPublication;
      core.setOutput("branch_name", receipt?.branchName ?? "");
      core.setOutput("commit_sha", receipt?.commitSha ?? "");
      core.setOutput("pr_number", receipt?.prNumber ?? "");
      core.setOutput("pr_url", receipt?.prUrl ?? "");
    }
    const delivered =
      result.publicationStatus === "published" ||
      result.publicationStatus === "no-change";
    core.setOutput(
      "diagnostic_dir",
      result.diagnostics.artifact?.diagnosticDir,
    );
    core.setOutput(
      "run_status",
      result.run.status === "succeeded"
        ? delivered
          ? "success"
          : "skipped"
        : result.run.status,
    );
    core.setOutput(
      "conclusion",
      result.run.status === "succeeded"
        ? delivered
          ? "success"
          : "neutral"
        : "failure",
    );
    for (const warning of result.diagnostics.warnings) {
      core.warning(warning);
    }
    await appendWorkflowSummary(result);

    if (result.run.status !== "succeeded") {
      throw new Error(
        result.run.failure?.code ??
          (result.run.status === "cancelled"
            ? "WORKFLOW_CANCELLED"
            : "WORKFLOW_FAILED"),
      );
    }
  } catch (error) {
    const message =
      error instanceof IssueImplementationAuthorizationError ||
      error instanceof ImplementationPublicationError ||
      error instanceof ImplementationGitError
        ? `${error.code}: ${error.message}`
        : error instanceof Error
          ? error.message
          : String(error);
    if (agentController.signal.aborted) {
      core.setOutput("run_status", "cancelled");
      core.setOutput("conclusion", "failure");
    } else {
      core.setOutput("backend", managedBackend);
      core.setOutput("run_status", "failure");
      core.setOutput("conclusion", "failure");
    }
    core.setFailed(`Action failed with error: ${redactSecrets(message)}`);
  } finally {
    isFinishing = true;
    agentLifecycle.resolve();
    disposeAgentBridge();
  }
}

if (import.meta.main) {
  await run();
}
