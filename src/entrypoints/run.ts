#!/usr/bin/env bun

/**
 * Unified entrypoint for the Claude Code Action.
 * Merges all previously separate action.yml steps (prepare, install, run, cleanup)
 * into a single TypeScript orchestrator.
 */

import * as core from "@actions/core";
import { dirname, isAbsolute, join } from "path";
import { execFileSync, spawn } from "child_process";
import { appendFile, mkdir, mkdtemp, rm } from "fs/promises";
import { existsSync, readFileSync } from "fs";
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
import { getUntrustedPrDisallowedTools } from "../github/validation/untrusted-pr";
import { createOctokit } from "../github/api/client";
import type { Octokits } from "../github/api/client";
import {
  parseGitHubContext,
  isEntityContext,
  isIssueCommentEvent,
  isPullRequestEvent,
  isPullRequestReviewEvent,
  isPullRequestReviewCommentEvent,
  isWorkflowRunEvent,
} from "../github/context";
import type { GitHubContext, GitHubContextSource } from "../github/context";
import {
  preparePrAgentReview,
  publishPrAgentReview,
} from "../github/pr-agent-review";
import { detectMode } from "../modes/detector";
import { prepareManagedIssueTask, prepareTagMode } from "../modes/tag";
import {
  createAgentTaskWorkspace,
  publishAgentTaskChanges,
} from "../github/operations/agent-task-changes";
import { runManagedAgent } from "../managed-agent";
import { prepareAgentMode } from "../modes/agent";
import {
  checkContainsTrigger,
  isModeration,
} from "../github/validation/trigger";
import {
  clearSessionState,
  disableGitPrograms,
  pinRestoredPaths,
  prepareGitForSession,
  snapshotSessionFiles,
} from "../github/operations/session-guard";
import { chooseConfigBranch } from "../github/operations/config-branch";
import {
  fetchBranch,
  keepHeadHistory,
  restoreConfigFromBase,
} from "../github/operations/restore-config";
import {
  restoreToolConfigFromBase,
  toolConfigDenyRules,
} from "../github/operations/tool-config";
import {
  namedConfigPaths,
  restoreConfigPathsFromBase,
} from "../github/operations/config-paths";
import { validateBranchName } from "../github/operations/branch";
import type { BranchInfo } from "../github/operations/branch";
import { collectActionInputsPresence } from "./collect-inputs";
import { postBufferedInlineComments } from "./post-buffered-inline-comments";
import { updateCommentLink } from "./update-comment-link";
import { formatTurnsFromData } from "./format-turns";
import type { Turn } from "./format-turns";
import { redactSecrets } from "../github/utils/sanitizer";
// Base-action imports (used directly instead of subprocess)
import { setupWorkloadIdentity } from "../../base-action/src/workload-identity";
import type { WorkloadIdentityHandle } from "../../base-action/src/workload-identity";
import { validateEnvironmentVariables } from "../../base-action/src/validate-env";
import { setupClaudeCodeSettings } from "../../base-action/src/setup-claude-code-settings";
import { installPlugins } from "../../base-action/src/install-plugins";
import { preparePrompt } from "../../base-action/src/prepare-prompt";
import { actionTempRoot } from "../../base-action/src/temp-paths";
import {
  onCancel,
  registerAsyncCancellation,
} from "../../base-action/src/cancel";
import { escapeConsoleOutput } from "../../base-action/src/log";
import { runClaude } from "../../base-action/src/run-claude";
import type { ClaudeRunResult } from "../../base-action/src/run-claude-sdk";
import { setExecutionFileOutputIfPresent } from "../../base-action/src/execution-file";
import {
  collectActionInputs,
  readActionInput,
  requiresTrustedHostContext,
} from "../../base-action/src/action-inputs";
import { ContractValidationError } from "../../base-action/src/contracts";
import type { AgentRunOutcome } from "../../base-action/src/contracts";
import {
  AgentRunCancelledError,
  agentContractErrorText,
  DISTRIBUTION_PACKAGE_ROOT,
  executeAgentContract,
  publishAgentOutcome,
} from "../agent-execution";
import type { AgentContractSeams } from "../agent-execution";
import {
  formatNormalizedReport,
  readNormalizedRunReport,
} from "./normalized-report";

/**
 * Host-owned collaborators for a local harness. Production calls `run()` with
 * no arguments: it has no trusted host, so the agent contract is refused
 * rather than authorized from the cwd or `RUNNER_TEMP`. There is no
 * environment-variable bypass.
 */
export interface RunDependencies extends AgentContractSeams {
  /** Environment-style input snapshot; defaults to the process environment. */
  readonly inputs?: Readonly<Record<string, string | undefined>>;
  /** Absolute base directory; defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Explicit event source; defaults to `@actions/github`'s context. */
  readonly context?: GitHubContextSource;
  /** Registrable cancellation bridge; the default is the production one. */
  readonly registerCancellation?: typeof registerAsyncCancellation;
  readonly runManagedAgent?: typeof runManagedAgent;
}

// Exported for unit testing. `set -o pipefail` makes curl's non-zero exit
// propagate through the pipe so the install retry logic actually triggers
// on 429/403 instead of silently succeeding (see #1136).
export function buildInstallCommand(version: string): string {
  return `set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash -s -- ${version}`;
}

/**
 * Install Claude Code CLI, handling retry logic and custom executable paths.
 * Returns the absolute path to the claude executable.
 */
async function installClaudeCode(): Promise<string> {
  const customExecutable = process.env.PATH_TO_CLAUDE_CODE_EXECUTABLE;
  if (customExecutable) {
    if (/[\x00-\x1f\x7f]/.test(customExecutable)) {
      throw new Error(
        "PATH_TO_CLAUDE_CODE_EXECUTABLE contains control characters (e.g. newlines), which is not allowed",
      );
    }
    console.log(`Using custom Claude Code executable: ${customExecutable}`);
    const claudeDir = dirname(customExecutable);
    // Add to PATH by appending to GITHUB_PATH
    const githubPath = process.env.GITHUB_PATH;
    if (githubPath) {
      await appendFile(githubPath, `${claudeDir}\n`);
    }
    // Also add to current process PATH
    process.env.PATH = `${claudeDir}:${process.env.PATH}`;
    return customExecutable;
  }

  const claudeCodeVersion = "2.1.332";
  console.log(`Installing Claude Code v${claudeCodeVersion}...`);

  for (let attempt = 1; attempt <= 3; attempt++) {
    console.log(`Installation attempt ${attempt}...`);
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          "bash",
          ["-c", buildInstallCommand(claudeCodeVersion)],
          { stdio: "inherit" },
        );
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Install failed with exit code ${code}`));
        });
        child.on("error", reject);
      });
      console.log("Claude Code installed successfully");
      // Add to PATH
      const homeBin = `${process.env.HOME}/.local/bin`;
      const githubPath = process.env.GITHUB_PATH;
      if (githubPath) {
        await appendFile(githubPath, `${homeBin}\n`);
      }
      process.env.PATH = `${homeBin}:${process.env.PATH}`;
      return `${homeBin}/claude`;
    } catch (error) {
      if (attempt === 3) {
        throw new Error(
          `Failed to install Claude Code after 3 attempts: ${error}`,
        );
      }
      console.log("Installation failed, retrying...");
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  throw new Error("unreachable");
}

/**
 * Write the step summary from Claude's execution output file.
 */
async function writeStepSummary(executionFile: string): Promise<void> {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;

  try {
    const fileContent = readFileSync(executionFile, "utf-8");
    const data: Turn[] = JSON.parse(fileContent);
    const markdown = formatTurnsFromData(data);
    await appendFile(summaryFile, markdown);
    console.log("Successfully formatted Claude Code report");
  } catch (error) {
    console.error(`Failed to format output: ${error}`);
    // Fall back to raw JSON
    try {
      let fallback = "## Claude Code Report (Raw Output)\n\n";
      fallback +=
        "Failed to format output (please report). Here's the raw JSON:\n\n";
      fallback += "```json\n";
      fallback += redactSecrets(readFileSync(executionFile, "utf-8"));
      fallback += "\n```\n";
      await appendFile(summaryFile, fallback);
    } catch {
      console.error("Failed to write raw output to step summary");
    }
  }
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

/**
 * Reads the committed normalized report for this run, or `undefined` when the
 * manifest is not readable. A missing report must never fail the step: it is a
 * reporting concern, and the outcome itself is already published.
 */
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

/**
 * Write the step summary for a normalized agent-contract run, using the
 * normalized report reader. It reads the current run's manifest by its own
 * `runId`, so a stale or foreign file is rejected. Usage and cost are rendered
 * as unknown rather than zero.
 */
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

  // The manifest is authoritative for status, so a bounded fallback is still
  // honest. It never uses the legacy `Turn[]` reader.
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
  "Skipped, because allow_fork_prs is not true and this pull request or workflow run is from a fork. To allow forks, read 'Pull requests from forks' in docs/security.md in anthropics/claude-code-action, then set allow_fork_prs: \"true\".";

/**
 * Credentials and provider configuration that let a run reach a model. A run
 * holding any of them could act on the repository, so a private-repository fork
 * event must go through the actor checks instead of being skipped as
 * credential-free. Names only; the values are never read here, compared or
 * printed. The cloud-provider names are the ones `action.yml` and
 * `validate-env.ts` already accept; they are a legacy gap beyond the backend
 * credentials this step covers, but recognising them fails closed.
 */
const CREDENTIAL_ENV_NAMES: readonly string[] = [
  // Claude
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  // Codex
  "CODEX_API_KEY",
  "CODEX_MAIN_API_KEY",
  "CODEX_SUBAGENT_API_KEY",
  "OPENAI_API_KEY",
  // CodeBuddy: defensive recognition of the documented names only. The adapter
  // does not read them yet, so this is not a claim that they authenticate.
  "CODEBUDDY_API_KEY",
  "CODEBUDDY_AUTH_TOKEN",
  // Static cloud-provider credentials already injected by action.yml
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_RESOURCE",
];

/** Backend names this entry point routes. `cc` is the legacy Claude alias. */
const KNOWN_AGENT_BACKEND_NAMES: ReadonlySet<string> = new Set([
  "claude",
  "cc",
  "codex",
  "codebuddy",
]);

/**
 * Refuses a non-empty backend name this entry point cannot route.
 *
 * `requiresTrustedHostContext()` leaves an unknown value to the normalizer, and
 * this entry point has no standalone normalizer preflight: without this check a
 * typo would fall through to the legacy Claude path and install/run Claude
 * instead of failing.
 */
function assertRoutableAgentBackend(
  inputs: Readonly<Record<string, string | undefined>>,
): void {
  const requested = readActionInput(inputs, "agent_backend")
    .value?.trim()
    .toLowerCase();
  if (requested === undefined || KNOWN_AGENT_BACKEND_NAMES.has(requested)) {
    return;
  }
  // The value is not echoed: it is caller-controlled text.
  throw new Error(
    `INVALID_INPUT: Unknown agent_backend value; expected one of ${[...KNOWN_AGENT_BACKEND_NAMES].join(", ")}`,
  );
}

/**
 * Whether this run holds credentials that can act on the repository. A fork's
 * event without them is skipped before a token is needed; with any of them the
 * run goes through the actor checks first, because the job's credentials could
 * be used by later steps. Exported for the credential classification test.
 */
export function hasRepositoryCredentials(
  context: GitHubContext,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    isWorkflowRunEvent(context) ||
    // The parser maps `pull_request_target` to `pull_request`, so only the raw
    // environment name can tell them apart.
    env.GITHUB_EVENT_NAME === "pull_request_target" ||
    ((context.payload.repository as { private?: boolean } | undefined)
      ?.private === true &&
      (Boolean(env.DEFAULT_WORKFLOW_TOKEN) ||
        Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL) ||
        CREDENTIAL_ENV_NAMES.some((name) => Boolean(env[name]))))
  );
}

export async function run(dependencies: RunDependencies = {}): Promise<void> {
  // Bun has read this by now, and it's only for the action's own scripts
  delete process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;

  const actionInputs = dependencies.inputs ?? collectActionInputs(process.env);
  const cwd = dependencies.cwd ?? process.cwd();
  // Whether the backend-neutral agent contract was requested. This decides the
  // path only; the request itself is normalized after the GitHub preflight, so
  // the permission/trigger/fork behaviour stays exactly where it was.
  const selectedBackend = readActionInput(actionInputs, "agent_backend").value;
  const managedInput = readActionInput(actionInputs, "managed_cli").value;
  const managedPr = readActionInput(actionInputs, "managed_pr").value;
  const claudeGateway = readActionInput(
    actionInputs,
    "claude_gateway_enabled",
  ).value;
  const agentContractRequested =
    requiresTrustedHostContext(actionInputs) ||
    claudeGateway === "true" ||
    managedPr !== undefined;
  const managedBackend =
    claudeGateway === "true" &&
    (selectedBackend === "claude" ||
      selectedBackend === "cc" ||
      selectedBackend === undefined)
      ? "claude"
      : managedInput === "true" &&
          (selectedBackend === "codex" || selectedBackend === "codebuddy")
        ? selectedBackend
        : undefined;

  let githubToken: string | undefined;
  let commentId: number | undefined;
  let claudeBranch: string | undefined;
  let baseBranch: string | undefined;
  let executionFile: string | undefined;
  let claudeSuccess = false;
  let prepareSuccess = true;
  let prepareError: string | undefined;
  let context: GitHubContext | undefined;
  let octokit: Octokits | undefined;
  let workloadIdentity: WorkloadIdentityHandle | undefined;
  // Paths reverted to the PR base branch, which cleanup must not commit back
  // onto the PR author's branch. Empty unless restoreConfigFromBase ran.
  let restoredConfigPaths: string[] = [];
  // Track whether we've completed prepare phase, so we can attribute errors correctly
  let prepareCompleted = false;
  // Set while a session could be running
  let restoreSessionFiles: (() => void) | undefined;
  let hadSession = false;
  let isFinishing = false;
  // The finalized outcome of an agent-contract run, when one exists.
  let agentOutcome: AgentRunOutcome | undefined;
  let managedIssue = false;
  let taskPublished = false;
  let taskDirectory: string | undefined;

  // The agent contract's lifecycle signal covers the whole run: identity,
  // prepare, config restore and execution. The bridge is registrable and never
  // exits; the runner and the entry point's finally do the bounded cleanup.
  const agentController = new AbortController();
  const agentLifecycle = deferred<void>();
  let disposeAgentBridge: (() => void) | undefined;
  if (agentContractRequested) {
    disposeAgentBridge = (
      dependencies.registerCancellation ?? registerAsyncCancellation
    )({
      controller: agentController,
      finished: agentLifecycle.promise,
      isFinishing: () => isFinishing,
    });
  }

  /**
   * Phase boundary for a cancelled agent-contract run. Every await on this path
   * is followed by this check, so a cancelled run stops before the next side
   * effect instead of continuing through setup, prepare or config restore. The
   * cancelled step itself is left to finish; nothing is abandoned mid-flight.
   */
  const assertAgentNotCancelled = (): void => {
    if (agentContractRequested && agentController.signal.aborted) {
      throw new AgentRunCancelledError();
    }
  };

  // The legacy path keeps its synchronous bridge, which exits 130. The agent
  // contract registers a registrable async bridge around its own execution
  // instead, so the runner's cleanup and the action's finally can complete.
  if (!agentContractRequested) {
    onCancel(
      [
        () => restoreSessionFiles?.(),
        () => core.setOutput("branch_name", claudeBranch),
        () =>
          core.setOutput("conclusion", claudeSuccess ? "success" : "failure"),
        clearSessionState,
        () => workloadIdentity?.stop(),
      ],
      () => isFinishing,
    );
  }

  try {
    // Phase 1: Prepare
    const actionInputsPresent = collectActionInputsPresence();
    // Before the path split: an unroutable backend name must fail instead of
    // silently taking the legacy Claude path.
    assertRoutableAgentBackend(actionInputs);
    if (managedPr !== undefined) {
      if (managedPr !== "mention" && managedPr !== "review") {
        throw new Error("managed_pr must be mention or review");
      }
      if (managedInput !== "true" || !managedBackend) {
        throw new Error(
          "managed_pr requires managed_cli and a configured backend (Claude requires its gateway)",
        );
      }
    }
    if (
      claudeGateway !== undefined &&
      claudeGateway !== "false" &&
      (claudeGateway !== "true" || managedBackend !== "claude")
    ) {
      throw new Error(
        "claude_gateway_enabled must be true or false and can only enable the Claude backend",
      );
    }
    const codexGateway = readActionInput(
      actionInputs,
      "codex_gateway_enabled",
    ).value;
    if (
      codexGateway !== undefined &&
      codexGateway !== "false" &&
      (codexGateway !== "true" || managedBackend !== "codex")
    ) {
      throw new Error(
        "codex_gateway_enabled requires true or false and can only enable the gateway for managed Codex",
      );
    }
    if (
      managedInput !== undefined &&
      managedInput !== "false" &&
      !managedBackend
    ) {
      throw new Error(
        "managed_cli requires Codex, CodeBuddy, or Claude with its gateway enabled",
      );
    }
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

    // A fork's event with no credentials is skipped before a token is needed. One that
    // has them goes through the actor checks first: a run those refuse must fail, as
    // later steps in the job could use the credentials. pull_request_target and
    // workflow_run always have them. Other events from forks can have them only in a
    // private repository, depending on its settings.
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

    octokit = createOctokit(githubToken);

    // The PR controller uses Octokit directly; it does not export a Git token.
    if (managedPr === undefined) {
      process.env.GITHUB_TOKEN = githubToken;
      process.env.GH_TOKEN = githubToken;
    }

    // Check write permissions for entity contexts, and for workflow_run
    // events, whose upstream run may have been started by an actor without
    // write access (e.g. the author of a fork pull request)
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

    // Check trigger conditions
    const containsTrigger =
      managedPr === "review"
        ? true
        : managedPr === "mention" || modeName === "tag"
          ? isEntityContext(context) && checkContainsTrigger(context)
          : !!context.inputs?.prompt &&
            !(isEntityContext(context) && isModeration(context));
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

    // Before the action checks anything out
    if (
      isRefusedFork ||
      (await isCommentOnRefusedForkPr(octokit.rest, context))
    ) {
      // Prepare would have refused a bot that isn't allowed
      await checkHumanActor(octokit.rest, context);
      // A cancellation that landed in either lookup must be reported as
      // cancelled, not end as a quiet "skipped".
      assertAgentNotCancelled();
      core.warning(FORK_REFUSED);
      return;
    }
    assertAgentNotCancelled();

    if (managedBackend) {
      managedIssue =
        managedPr === undefined &&
        modeName === "tag" &&
        context.eventName === "issue_comment" &&
        !context.isPR &&
        context.eventAction === "created";
      if (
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
      if (managedPr !== undefined && isEntityContext(context)) {
        await checkHumanActor(octokit.rest, context);
        assertAgentNotCancelled();
        const snapshot = await preparePrAgentReview(
          octokit.rest,
          context,
          managedPr,
          prRequest,
          agentController.signal,
        );
        assertAgentNotCancelled();
        taskDirectory = await mkdtemp(join(tempRoot, "managed-pr-"));
        const workspace = join(taskDirectory, "workspace");
        await mkdir(workspace);
        const runTempRoot = await mkdtemp(
          join(tempRoot, "managed-agent-result-"),
        );
        prepareCompleted = true;
        assertAgentNotCancelled();
        agentOutcome = await (dependencies.runManagedAgent ?? runManagedAgent)({
          backend: managedBackend,
          inputs: actionInputs,
          cwd: workspace,
          tempRoot: runTempRoot,
          profile: "read-only",
          prompt: snapshot.prompt,
          signal: agentController.signal,
        });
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
            throw new Error(publication.message);
          }
        }
        publishAgentOutcome(agentOutcome);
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
        if (!claudeBranch)
          throw new Error("Issue setup did not assign a task branch");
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
      const runTempRoot = await mkdtemp(
        join(tempRoot, "managed-agent-result-"),
      );
      prepareCompleted = true;
      assertAgentNotCancelled();
      agentOutcome = await (dependencies.runManagedAgent ?? runManagedAgent)({
        backend: managedBackend,
        inputs: actionInputs,
        cwd: workspace,
        tempRoot: runTempRoot,
        profile: managedIssue ? "workspace-write" : "read-only",
        prompt,
        signal: agentController.signal,
      });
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
      executionFile = agentOutcome.artifacts.resultFile;
      publishAgentOutcome(agentOutcome);
      return;
    }

    // The agent contract is wired for agent mode only. Refuse it here — after
    // the GitHub permission, trigger and fork checks, but before prepare,
    // install or any model request. A trusted host is a host decision: this
    // entry point never derives one from the cwd or `RUNNER_TEMP`.
    if (agentContractRequested) {
      if (modeName !== "agent") {
        throw new ContractValidationError(
          "UNSUPPORTED_CAPABILITY",
          "The agent contract is not implemented for tag mode yet",
        );
      }
      if (dependencies.host === undefined) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          "The agent contract requires a trusted host context; this entry point was not given one",
        );
      }
    }

    // Run prepare
    // Commands that run checkout code are denied on PRs from authors without write
    // access. Hooks go off here, before the action checks out such a PR's head, and
    // keep running for trusted authors, whose repositories may rely on them.
    const untrustedPrDisallowedTools = isEntityContext(context)
      ? await getUntrustedPrDisallowedTools(octokit.rest, context)
      : [];
    assertAgentNotCancelled();

    // A checkout from an author without write access is only safe with the
    // native tool deny rules above. The agent contract has no verified
    // equivalent, so it refuses such a checkout before prepare — restoring
    // config afterwards is not an authorization.
    if (agentContractRequested && untrustedPrDisallowedTools.length > 0) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "The agent contract cannot run on a checkout from an author without write access: it has no verified equivalent of the native tool deny rules",
      );
    }

    const hooksOff = untrustedPrDisallowedTools.length > 0;
    disableGitPrograms({ hooks: hooksOff });
    clearSessionState();

    console.log(
      `Preparing with mode: ${modeName} for event: ${context.eventName}`,
    );
    const prepareResult =
      modeName === "tag"
        ? await prepareTagMode({
            context,
            octokit,
            githubToken,
            skipLfsDownloads: hooksOff,
          })
        : await prepareAgentMode({
            context,
            octokit,
            githubToken,
            // The agent contract passes the prompt text explicitly; the legacy
            // Claude path keeps reading the fixed prompt file.
            writePromptFile: !agentContractRequested,
            signal: agentContractRequested ? agentController.signal : undefined,
          });
    assertAgentNotCancelled();

    commentId = prepareResult.commentId;
    claudeBranch = prepareResult.branchInfo.claudeBranch;
    baseBranch = prepareResult.branchInfo.baseBranch;
    prepareCompleted = true;

    /**
     * Restores the trusted config from the PR's base branch, before any
     * backend, plugin or hook can read the checkout's version. It returns the
     * protections the execution needs. Both paths call this exactly once.
     */
    const restoreTrustedConfig = () => {
      // Tag mode sets claudeBranch only when it branched from the base instead of
      // checking out the PR's head, as for a closed or merged PR.
      const checkedOutPrHead = modeName !== "tag" || !claudeBranch;
      const isUntrustedCheckout =
        checkedOutPrHead && untrustedPrDisallowedTools.length > 0;
      let restoredToolConfig: string[] = [];
      let configPathDenyRules: string[] = [];

      // On PRs, .claude/ and .mcp.json in the checkout are attacker-controlled.
      // Restore them from a trusted branch before the CLI reads them.
      //
      // We read pull_request.base.ref from the payload directly because agent
      // mode's branchInfo.baseBranch defaults to the repo's default branch rather
      // than the PR's actual target (agent/index.ts). For issue_comment on a PR the payload
      // lacks base.ref, so we fall back to the mode-provided value — tag mode
      // fetches it from GraphQL; agent mode on issue_comment is an edge case
      // that at worst restores from the wrong trusted branch (still secure).
      if (context !== undefined && isEntityContext(context) && context.isPR) {
        let restoreBase = baseBranch;
        if (
          isPullRequestEvent(context) ||
          isPullRequestReviewEvent(context) ||
          isPullRequestReviewCommentEvent(context)
        ) {
          restoreBase = context.payload.pull_request.base.ref;
          validateBranchName(restoreBase);
        }
        if (restoreBase) {
          const { isFork }: BranchInfo = prepareResult.branchInfo;
          const configBranch = chooseConfigBranch(
            context,
            restoreBase,
            untrustedPrDisallowedTools.length > 0,
            isFork,
          );
          const isOtherBranch = configBranch !== restoreBase;
          if (isOtherBranch) {
            core.warning(
              `Claude's config comes from ${configBranch}, not from the base branch ${restoreBase}, because the pull request's author is not confirmed to have write access. See docs/security.md in anthropics/claude-code-action.`,
            );
          }
          const restoreHeadHistory = isOtherBranch
            ? keepHeadHistory()
            : undefined;
          restoredConfigPaths = restoreConfigFromBase(configBranch);
          // Before plugins are installed, which can already start package managers here.
          if (isUntrustedCheckout) {
            restoredToolConfig = restoreToolConfigFromBase(configBranch);
            const configPaths = restoreConfigPathsFromBase(
              configBranch,
              namedConfigPaths(prepareResult.claudeArgs),
            );
            configPathDenyRules = configPaths.denyRules;
            restoredConfigPaths.push(
              ...restoredToolConfig,
              ...configPaths.replaced,
            );
          }
          if (isOtherBranch) {
            // A branch from the base has none of the pull request's version of them.
            if (checkedOutPrHead) pinRestoredPaths(restoredConfigPaths);
            // Claude still compares the pull request with its base.
            restoreHeadHistory?.();
            fetchBranch(restoreBase);
          }
        }
      }

      return { isUntrustedCheckout, restoredToolConfig, configPathDenyRules };
    };

    /**
     * Stops the session guard once the execution ends, whatever its result.
     */
    const finishSession = () => {
      restoreSessionFiles?.();
      // The action's own git commands from here on hold the job's credentials,
      // and the session could have edited a tracked hook.
      disableGitPrograms({ hooks: true });
      restoreSessionFiles = undefined;
    };

    if (agentContractRequested) {
      // Agent mode returns the neutral intents the run needs. A run without a
      // trusted prompt is a wiring error, not something to guess.
      if (!("prompt" in prepareResult)) {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "Agent mode did not return the neutral prompt intent",
        );
      }
      // MCP definitions have no trusted mapping in the contract yet. Refusing
      // is the only honest option: silently dropping them would run a different
      // agent than the workflow asked for.
      if (
        prepareResult.mcp.serverIds.length > 0 ||
        prepareResult.mcp.configuredByUser
      ) {
        throw new ContractValidationError(
          "UNSUPPORTED_CAPABILITY",
          "MCP servers cannot be mapped to the agent contract yet; a run that needs them must use the legacy Claude backend",
        );
      }

      // The same config restore and Git/session protection as the legacy path.
      // The Claude-only installation, workload identity, settings, plugins and
      // prompt file are not repeated: the shared runner owns backend
      // initialization and the run-owned request file.
      //
      // The returned protections are checked rather than assumed: a checkout
      // that needs native tool deny rules is refused, because the contract has
      // no equivalent of them.
      const protections = restoreTrustedConfig();
      if (
        protections.isUntrustedCheckout ||
        protections.restoredToolConfig.length > 0 ||
        protections.configPathDenyRules.length > 0
      ) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          "This checkout needs native tool deny rules that the agent contract cannot enforce yet",
        );
      }
      restoreSessionFiles = snapshotSessionFiles(() =>
        prepareGitForSession({ hooks: hooksOff }),
      );
      try {
        agentOutcome = await executeAgentContract({
          host: dependencies.host,
          agentBackend: dependencies.agentBackend,
          runAgent: dependencies.runAgent,
          isBackendQualified: dependencies.isBackendQualified,
          privateStorage: dependencies.privateStorage,
          inputs: actionInputs,
          promptText: prepareResult.prompt.text,
          cwd,
          signal: agentController.signal,
        });
      } finally {
        finishSession();
      }
      // After the session guard restored `GITHUB_OUTPUT`: a session can write
      // step outputs, so the action's own outputs are published afterwards.
      publishAgentOutcome(agentOutcome);
      claudeSuccess = agentOutcome.conclusion === "success";
      executionFile = agentOutcome.artifacts.resultFile;
    } else {
      // Phase 2: Install Claude Code CLI
      const claudeExecutable = await installClaudeCode();

      // Phase 3: Run Claude (import base-action directly)
      // Set env vars needed by the base-action code
      process.env.INPUT_ACTION_INPUTS_PRESENT = actionInputsPresent;
      process.env.CLAUDE_CODE_ACTION = "1";
      process.env.DETAILED_PERMISSION_MESSAGES = "1";

      // When workload identity federation is configured, fetch the GitHub OIDC
      // identity token and expose it to the CLI before validating auth env vars.
      workloadIdentity = await setupWorkloadIdentity();

      validateEnvironmentVariables();

      const { isUntrustedCheckout, restoredToolConfig, configPathDenyRules } =
        restoreTrustedConfig();

      await setupClaudeCodeSettings(process.env.INPUT_SETTINGS);

      await installPlugins(
        process.env.INPUT_PLUGIN_MARKETPLACES,
        process.env.INPUT_PLUGINS,
        claudeExecutable,
      );

      const promptFile =
        process.env.INPUT_PROMPT_FILE ||
        join(actionTempRoot(), "claude-prompts", "claude-prompt.txt");
      const promptConfig = await preparePrompt({
        prompt: "",
        promptFile,
      });

      // Passed separately because text added to claudeArgs can be lost: a comment at
      // the end of the user's claude_args would swallow it.
      const disallowedTools = isUntrustedCheckout
        ? [
            ...untrustedPrDisallowedTools,
            ...toolConfigDenyRules(restoredToolConfig),
            ...configPathDenyRules,
          ]
        : [];

      // A hook runs in the session's current directory, and only the repository root's tool
      // config comes from the base branch. This keeps Bash from moving the session.
      if (isUntrustedCheckout) {
        process.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR = "1";
      }

      restoreSessionFiles = snapshotSessionFiles(() =>
        prepareGitForSession({ hooks: hooksOff }),
      );

      let claudeResult: ClaudeRunResult;
      hadSession = true;
      try {
        claudeResult = await runClaude(
          promptConfig.path,
          {
            claudeArgs: prepareResult.claudeArgs,
            disallowedTools: disallowedTools.join(","),
            appendSystemPrompt: process.env.APPEND_SYSTEM_PROMPT,
            model: process.env.ANTHROPIC_MODEL,
            pathToClaudeCodeExecutable: claudeExecutable,
            showFullOutput: process.env.INPUT_SHOW_FULL_OUTPUT,
            // Tag mode has no allow rules for file edits, so it needs a mode that allows them.
            ...(modeName === "tag" && {
              fallbackPermissionMode: "acceptEdits",
            }),
          },
          // The engine's own distribution root owns the pinned SDK dependency;
          // it is not derived from the cwd or the caller's checkout.
          DISTRIBUTION_PACKAGE_ROOT,
        );
      } finally {
        finishSession();
      }

      claudeSuccess = claudeResult.conclusion === "success";
      executionFile = claudeResult.executionFile;

      // Set action-level outputs
      if (claudeResult.executionFile) {
        core.setOutput("execution_file", claudeResult.executionFile);
      }
      if (claudeResult.sessionId) {
        core.setOutput("session_id", claudeResult.sessionId);
      }
      if (claudeResult.structuredOutput) {
        core.setOutput("structured_output", claudeResult.structuredOutput);
      }
      core.setOutput("conclusion", claudeResult.conclusion);
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // The agent contract never reads the legacy fixed execution file: it has its
    // own run-owned artifacts, and nothing is exposed when no outcome exists.
    if (!agentContractRequested) {
      executionFile ??= setExecutionFileOutputIfPresent();
    }
    // Only mark as prepare failure if we haven't completed the prepare phase
    if (!prepareCompleted || managedBackend) {
      prepareSuccess = false;
      prepareError = redactSecrets(errorMessage);
    }
    if (agentContractRequested && agentController.signal.aborted) {
      // No backend outcome exists, but the host cancellation itself is known.
      core.setOutput("run_status", "cancelled");
      core.setOutput("conclusion", "failure");
    } else if (managedBackend) {
      core.setOutput("backend", managedBackend);
      core.setOutput("run_status", "failure");
      core.setOutput("conclusion", "failure");
    }
    const reported =
      error instanceof AgentRunCancelledError
        ? error.message
        : agentContractRequested
          ? agentContractErrorText(error, errorMessage)
          : errorMessage;
    core.setFailed(`Action failed with error: ${redactSecrets(reported)}`);
  } finally {
    // Phase 4: Cleanup (always runs)
    isFinishing = true;
    agentLifecycle.resolve();
    disposeAgentBridge?.();
    clearSessionState();

    // Stop refreshing the workload identity token file and delete the token
    // material so it doesn't outlive this step
    workloadIdentity?.stop();

    if (taskDirectory) {
      try {
        await rm(taskDirectory, { recursive: true, force: true });
      } catch {
        core.setFailed("Managed CLI could not clean up its workspace");
      }
    }

    // Update tracking comment
    if (
      commentId &&
      context &&
      isEntityContext(context) &&
      githubToken &&
      octokit
    ) {
      try {
        // A normalized outcome is authoritative when it exists; the legacy
        // execution-file array is then neither passed nor read. The cost comes
        // from the committed report and stays absent when unknown.
        //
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
          outputFile: agentOutcome === undefined ? executionFile : undefined,
          prepareSuccess,
          prepareError,
          useCommitSigning: context.inputs.useCommitSigning,
          restoredConfigPaths,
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

    // Write step summary (unless display_report is set to false). The agent
    // contract uses its own safe summary: the legacy reader parses Claude-shaped
    // `Turn[]` records and would misreport another backend.
    if (agentOutcome !== undefined) {
      if (process.env.DISPLAY_REPORT !== "false") {
        await writeAgentStepSummary(agentOutcome);
      }
    } else if (
      executionFile &&
      existsSync(executionFile) &&
      process.env.DISPLAY_REPORT !== "false"
    ) {
      await writeStepSummary(executionFile);
    }

    if (managedBackend && process.env.DISPLAY_REPORT !== "false") {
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
    }

    // Set remaining action-level outputs
    core.setOutput(
      "branch_name",
      managedIssue && !taskPublished ? undefined : claudeBranch,
    );
    // Keep buffered posting in the run step, which holds the model credential.
    // The buffered inline-comment policy is still the legacy Claude one; the
    // agent contract has no verified buffering path yet.
    if (
      !agentContractRequested &&
      hadSession &&
      context?.inputs.classifyInlineComments &&
      githubToken
    ) {
      try {
        await postBufferedInlineComments({ context, githubToken });
      } catch (error) {
        core.setFailed(
          `Posting buffered inline comments failed: ${redactSecrets(String(error))}`,
        );
      }
    }
  }
}

if (import.meta.main) {
  escapeConsoleOutput();
  run();
}
