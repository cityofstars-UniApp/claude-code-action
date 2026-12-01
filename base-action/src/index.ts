#!/usr/bin/env bun

import * as core from "@actions/core";
import { randomUUID } from "crypto";
import { isAbsolute, join } from "path";

import {
  collectActionInputs,
  requiresTrustedHostContext,
} from "./action-inputs";
import { getBackendSupport } from "./backends/registry";
import type {
  BackendId,
  PolicyProfile,
  VerificationState,
} from "./backends/registry";
import { onCancel, registerAsyncCancellation } from "./cancel";
import { normalizeAgentInputs } from "./compat/legacy-inputs";
import type {
  NormalizedLegacyInputs,
  NormalizedNewInputs,
  PromptIntent,
} from "./compat/legacy-inputs";
import {
  ContractValidationError,
  hasStructuredOutput,
  isTrustedHostContext,
  parseAgentRunOutcome,
} from "./contracts";
import type { RunAgent, TrustedHostContext } from "./contracts";
import { setExecutionFileOutputIfPresent } from "./execution-file";
import { installPlugins } from "./install-plugins";
import { escapeConsoleOutput } from "./log";
import { preparePrompt, RUN_OWNED_PROMPT_FILENAME } from "./prepare-prompt";
import type { PreparePromptInput } from "./prepare-prompt";
import { runAgent } from "./run-agent";
import { runClaude } from "./run-claude";
import { setupClaudeCodeSettings } from "./setup-claude-code-settings";
import { validateEnvironmentVariables } from "./validate-env";
import { setupWorkloadIdentity } from "./workload-identity";
import type { WorkloadIdentityHandle } from "./workload-identity";

/** The legacy collaborators, injectable so the default path stays testable. */
export interface LegacyOperations {
  readonly onCancel: typeof onCancel;
  readonly setupClaudeCodeSettings: typeof setupClaudeCodeSettings;
  readonly installPlugins: typeof installPlugins;
  readonly validateEnvironmentVariables: typeof validateEnvironmentVariables;
  readonly preparePrompt: typeof preparePrompt;
  readonly runClaude: typeof runClaude;
}

/**
 * Internal entry seam.
 *
 * Production (`run()`) supplies nothing: no trusted host, so the agent contract
 * is refused rather than derived from the cwd or `RUNNER_TEMP`. Offline tests
 * inject a branded host, a fake runner and fake legacy operations; the host is
 * still required to be a context built by `createTrustedHostContext()`.
 */
export interface ActionDependencies {
  readonly inputs?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly host?: TrustedHostContext;
  readonly runAgent?: RunAgent;
  /** Qualification policy; production always reads the candidate registry. */
  readonly isBackendQualified?: (
    backend: BackendId,
    profile: PolicyProfile,
  ) => boolean;
  readonly registerCancellation?: typeof registerAsyncCancellation;
  readonly setupWorkloadIdentity?: typeof setupWorkloadIdentity;
  readonly legacy?: Partial<LegacyOperations>;
}

interface RunState {
  finishing: boolean;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

/** A promise the entry point settles once the runner lifecycle ends. */
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function legacyOperations(
  overrides: Partial<LegacyOperations> = {},
): LegacyOperations {
  return {
    onCancel,
    setupClaudeCodeSettings,
    installPlugins,
    validateEnvironmentVariables,
    preparePrompt,
    runClaude,
    ...overrides,
  };
}

/**
 * The candidate registry never qualifies a backend by itself: every support
 * entry is still `candidate` with no verified real control, so the agent
 * contract stays closed until qualification evidence exists.
 */
export function isRegistryBackendQualified(
  backend: BackendId,
  profile: PolicyProfile,
): boolean {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "win32") {
    return false;
  }
  try {
    const entry = getBackendSupport(backend, platform, profile);
    const { status, realControlVerified } = entry as {
      readonly status: VerificationState;
      readonly realControlVerified: boolean;
    };
    return status === "verified" && realControlVerified;
  } catch {
    return false;
  }
}

/**
 * Builds the candidate request path for an inline agent prompt inside a
 * host-approved temp root. Nothing is created here: the runner writes the real
 * private prompt into its own artifact run directory and replaces
 * `prompt.requestFile` before validating the request. The root comes from the
 * trusted host policy, never from the cwd or `RUNNER_TEMP`.
 */
function candidateInlinePromptPath(host: TrustedHostContext): string {
  const root = host.policy.approvedTempRoots[0];
  if (root === undefined || !isAbsolute(root)) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "The trusted host has no absolute approved temporary root",
    );
  }
  return join(
    root,
    `claude-action-run-${randomUUID()}`,
    RUN_OWNED_PROMPT_FILENAME,
  );
}

/**
 * Legacy Claude path: unchanged setup order and the original four outputs.
 * It keeps the synchronous signal bridge that exits 130, because that is the
 * published behaviour of the legacy entry point.
 */
async function runLegacyClaude(
  normalized: NormalizedLegacyInputs,
  operations: LegacyOperations,
  state: RunState,
): Promise<void> {
  operations.validateEnvironmentVariables();

  const options = normalized.legacyOptions;
  const claudeExecutable =
    options.pathToClaudeCodeExecutable ||
    `${process.env.HOME}/.local/bin/claude`;

  await operations.setupClaudeCodeSettings(options.settings, undefined);
  await operations.installPlugins(
    options.pluginMarketplaces,
    options.plugins,
    claudeExecutable,
  );

  const promptConfig = await operations.preparePrompt(
    legacyPromptInput(normalized.promptIntent),
  );

  const result = await operations.runClaude(promptConfig.path, {
    claudeArgs: options.claudeArgs,
    allowedTools: options.allowedTools,
    disallowedTools: options.disallowedTools,
    maxTurns: options.maxTurns,
    mcpConfig: options.mcpConfig,
    systemPrompt: options.systemPrompt,
    appendSystemPrompt: options.appendSystemPrompt,
    fallbackModel: options.fallbackModel,
    model: options.model,
    pathToClaudeCodeExecutable: claudeExecutable,
    showFullOutput: options.showFullOutput,
  });

  state.finishing = true;
  core.setOutput("conclusion", result.conclusion);
  if (result.executionFile) {
    core.setOutput("execution_file", result.executionFile);
  }
  if (result.sessionId) {
    core.setOutput("session_id", result.sessionId);
  }
  if (result.structuredOutput) {
    core.setOutput("structured_output", result.structuredOutput);
  }
}

function legacyPromptInput(
  intent: PromptIntent | undefined,
): PreparePromptInput {
  if (intent === undefined) {
    return { prompt: "", promptFile: "" };
  }
  if (intent.kind === "file") {
    return { prompt: "", promptFile: intent.path };
  }
  return { prompt: intent.text, promptFile: "" };
}

/**
 * Preflight gates for the agent contract. They run before workload identity
 * setup and before the prompt file is written, so an unsupported request is
 * refused without network access or filesystem side effects.
 */
function assertAgentContractEligible(
  dependencies: ActionDependencies,
  normalized: NormalizedNewInputs,
): void {
  const request = normalized.request;

  if (request.executionFormat === "legacy-claude") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "The legacy-claude projection is not implemented for the agent contract; request execution_format normalized-v1",
    );
  }

  // A qualification override may only accompany an explicitly injected runner
  // (an offline fake). Otherwise it would qualify the production runner from a
  // caller-supplied boolean, bypassing the candidate registry.
  if (
    dependencies.isBackendQualified !== undefined &&
    dependencies.runAgent === undefined
  ) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "isBackendQualified requires an injected runAgent dependency",
    );
  }

  const qualified = (
    dependencies.isBackendQualified ?? isRegistryBackendQualified
  )(request.backend, request.policy.profile);
  if (!qualified) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      `No verified ${request.backend} implementation is available for the ${request.policy.profile} profile`,
    );
  }
}

/**
 * Agent contract path. Every gate has already passed. The inline prompt text is
 * handed to the runner in memory only: the runner owns the private prompt file
 * in its artifact run directory, including its critical cleanup.
 */
async function runAgentContract(
  dependencies: ActionDependencies,
  normalized: NormalizedNewInputs,
  host: TrustedHostContext,
  state: RunState,
): Promise<void> {
  const runner = dependencies.runAgent ?? runAgent;
  const controller = new AbortController();
  // The bridge subscribes before any asynchronous setup starts. The lifecycle
  // promise is deferred until the runner is actually invoked, so a signal that
  // arrives first still reaches the run instead of an unregistered listener.
  const finished = deferred<unknown>();
  // Observe a rejection even when an injected bridge attaches no handler.
  void finished.promise.catch(() => {});
  const register =
    dependencies.registerCancellation ?? registerAsyncCancellation;
  const dispose = register({
    controller,
    finished: finished.promise,
    isFinishing: () => state.finishing,
  });

  try {
    const running = Promise.resolve().then(() =>
      runner(normalized.request, {
        host,
        signal: controller.signal,
        ...(normalized.promptIntent.kind === "inline" && {
          inlinePrompt: normalized.promptIntent.text,
        }),
      }),
    );
    void running.then(finished.resolve, finished.reject);

    const rawOutcome = await running;
    state.finishing = true;
    publishAgentOutcome(rawOutcome);
  } finally {
    state.finishing = true;
    dispose();
  }
}

/**
 * Publishes outputs from the finalized outcome. `structuredOutput` is read by
 * presence, so `false`, `0` and `null` survive; a value that failed schema
 * validation is never published.
 */
function publishAgentOutcome(rawOutcome: unknown): void {
  const outcome = parseAgentRunOutcome(rawOutcome);

  core.setOutput("conclusion", outcome.conclusion);
  core.setOutput("backend", outcome.backend);
  core.setOutput("run_status", outcome.status);

  const { resultFile, eventsFile, nativeFile } = outcome.artifacts;
  if (resultFile !== undefined) {
    core.setOutput("result_file", resultFile);
    // normalized-v1 execution format: the result manifest is the execution file.
    core.setOutput("execution_file", resultFile);
  }
  if (eventsFile !== undefined) {
    core.setOutput("events_file", eventsFile);
  }
  if (nativeFile !== undefined) {
    // The optional, credential-filtered native record of this run.
    core.setOutput("native_execution_file", nativeFile);
  }
  if (outcome.session !== undefined) {
    core.setOutput("session_id", outcome.session.id);
  }

  if (
    hasStructuredOutput(outcome) &&
    outcome.error?.code !== "SCHEMA_VALIDATION_ERROR"
  ) {
    const serialized = JSON.stringify(outcome.structuredOutput);
    if (serialized !== undefined) {
      core.setOutput("structured_output", serialized);
    }
  }

  if (outcome.status !== "success") {
    core.setFailed(
      `Agent run ${outcome.status}: ${outcome.error?.code ?? outcome.phase}`,
    );
  }
}

/** Bounded diagnostics: a contract error's fields are safe to log. */
function actionErrorText(error: unknown): string {
  if (error instanceof ContractValidationError) {
    return `${error.code}: ${error.message}`;
  }
  return "unexpected agent contract failure";
}

/**
 * One action run. Normalizes the collected inputs first, then branches into the
 * unchanged legacy Claude path or the agent contract.
 */
export async function runAction(
  dependencies: ActionDependencies = {},
): Promise<void> {
  const inputs = dependencies.inputs ?? collectActionInputs(process.env);
  const cwd = dependencies.cwd ?? process.cwd();
  const operations = legacyOperations(dependencies.legacy);
  const setupWif = dependencies.setupWorkloadIdentity ?? setupWorkloadIdentity;
  const state: RunState = { finishing: false };

  // A preflight refusal must happen before a run-owned directory or prompt file
  // exists. This also lets the legacy path run without any host.
  let mode: "legacy-claude" | "agent" = requiresTrustedHostContext(inputs)
    ? "agent"
    : "legacy-claude";
  let workloadIdentity: WorkloadIdentityHandle | undefined;

  try {
    if (mode === "agent" && !isTrustedHostContext(dependencies.host)) {
      throw new ContractValidationError(
        "UNSUPPORTED_POLICY",
        "The agent contract requires a trusted host context; this entry point was not given one",
      );
    }

    const host = dependencies.host;
    // Candidate only: no directory or prompt file is created before every gate
    // has passed. The runner owns the real private prompt file.
    const promptCandidate =
      mode === "agent" && isTrustedHostContext(host)
        ? candidateInlinePromptPath(host)
        : undefined;

    const normalized = await normalizeAgentInputs(inputs, {
      cwd,
      ...(promptCandidate !== undefined && {
        generatedPromptPath: promptCandidate,
      }),
    });
    mode = normalized.mode;

    let agentHost: TrustedHostContext | undefined;
    if (normalized.mode === "agent") {
      if (!isTrustedHostContext(host)) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          "The agent contract requires a trusted host context; this entry point was not given one",
        );
      }
      if (promptCandidate === undefined) {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "The agent contract requires a host-derived prompt candidate path",
        );
      }
      assertAgentContractEligible(dependencies, normalized);
      agentHost = host;
    } else {
      operations.onCancel(
        [
          () => workloadIdentity?.stop(),
          () => state.finishing || core.setOutput("conclusion", "failure"),
        ],
        () => state.finishing,
      );
      // When workload identity federation is configured, fetch the GitHub OIDC
      // identity token and expose it before validating auth env vars. The
      // agent contract does not reuse the legacy Claude setup.
      workloadIdentity = await setupWif();
    }

    if (normalized.mode === "legacy-claude") {
      await runLegacyClaude(normalized, operations, state);
    } else {
      if (agentHost === undefined) {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "The agent contract is missing its trusted host",
        );
      }
      await runAgentContract(dependencies, normalized, agentHost, state);
    }
  } catch (error) {
    if (mode === "legacy-claude") {
      setExecutionFileOutputIfPresent();
      core.setFailed(`Action failed with error: ${error}`);
      core.setOutput("conclusion", "failure");
    } else {
      // The agent branch never reads the legacy global execution file.
      core.setFailed(`Action failed with error: ${actionErrorText(error)}`);
      core.setOutput("conclusion", "failure");
    }
  } finally {
    // Stop refreshing the workload identity token file (so the process can
    // exit) and delete the token material so it doesn't outlive this step.
    workloadIdentity?.stop();
  }
}

async function run() {
  // Bun has read this by now, and it's only for the action's own script
  delete process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;
  await runAction();
}

if (import.meta.main) {
  escapeConsoleOutput();
  run();
}
