/**
 * The outer action's agent-contract seam.
 *
 * `src/entrypoints/run.ts` keeps the GitHub orchestration: identity, trigger,
 * permissions, fork refusal, config restore and Git/session protection. This
 * module only maps the collected action inputs onto the backend-neutral
 * request, gates it, and runs it through `base-action`'s shared runner.
 *
 * The production entry point has no trusted host, so every candidate backend
 * is refused before a backend is prepared, installed or asked for a model
 * response. An offline harness injects a host built by
 * `createTrustedHostContext()` plus a fake `AgentBackend`; the runner itself is
 * the real `createAgentRunner()`, so the artifact, lifecycle and cleanup code
 * under test is production code. There is no environment-variable bypass.
 */
import * as core from "@actions/core";
import { randomUUID } from "crypto";
import { redactSecrets as redactDiagnosticFailure } from "./github/utils/sanitizer";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";
import { fileURLToPath } from "url";

import type { PrivateStoragePolicy } from "../base-action/src/artifacts/writer";
import { getBackendSupport } from "../base-action/src/backends/registry";
import type {
  BackendId,
  PolicyProfile,
} from "../base-action/src/backends/registry";
import { normalizeAgentInputs } from "../base-action/src/compat/legacy-inputs";
import {
  ContractValidationError,
  hasStructuredOutput,
  isTrustedHostContext,
  parseAgentRunOutcome,
} from "../base-action/src/contracts";
import type {
  AgentBackend,
  AgentRunOutcome,
  AgentRunRequest,
  RunAgent,
  TrustedHostContext,
} from "../base-action/src/contracts";
import { createAgentRunner } from "../base-action/src/run-agent";

/**
 * The root distribution's package root, derived from this module's own location
 * — the engine repository, not the checkout the action runs in. The root action
 * installs the three pinned SDK dependencies there, so this is the only layout
 * its engine-owned code may hand to an adapter or to the legacy Claude chain.
 * Neither the cwd, an Action input, a request field nor an environment variable
 * can move it, and it never selects a fallback location: a standalone
 * base-action keeps its own package root instead.
 */
export const DISTRIBUTION_PACKAGE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Host-owned collaborators. Every one of them is a host decision, not input. */
export interface AgentContractSeams {
  /** A context built by `createTrustedHostContext()`; production has none. */
  readonly host?: TrustedHostContext;
  /** Fake backend for a local harness; composed with the real runner. */
  readonly agentBackend?: AgentBackend;
  /**
   * Complete runner replacement. It is the external-transfer seam: nothing in
   * this module calls a model or a remote runner when it is supplied.
   */
  readonly runAgent?: RunAgent;
  /** Qualification override; allowed only with an injected runner/backend. */
  readonly isBackendQualified?: (
    backend: BackendId,
    profile: PolicyProfile,
  ) => boolean;
  /** Host attestation for the run directory's private storage. */
  readonly privateStorage?: PrivateStoragePolicy;
}

export interface AgentContractExecution extends AgentContractSeams {
  /** Environment-style input snapshot, as `collectActionInputs()` returns. */
  readonly inputs: Readonly<Record<string, string | undefined>>;
  /** The run's prompt text. The agent mode enters it as `prompt`. */
  readonly promptText: string;
  /** Absolute base directory for relative input paths. */
  readonly cwd: string;
  /**
   * Host lifecycle signal. The entry point owns the registrable bridge that
   * covers the whole run (setup, prepare and execution); this module must not
   * register a second listener.
   */
  readonly signal: AbortSignal;
}

/** The host cancelled the run before the backend could start. */
export class AgentRunCancelledError extends Error {
  constructor() {
    super("Agent run was cancelled");
    this.name = "AgentRunCancelledError";
  }
}

const HOST_REQUIRED =
  "The agent contract requires a trusted host context; this entry point was not given one";

/**
 * Candidate registry check. The registry is authoritative: no entry is
 * qualified, so the production path stays closed until evidence exists.
 * Deliberately duplicated from `base-action/src/index.ts` rather than sharing a
 * mutable qualification flag.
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
    const entry: { status: string; realControlVerified: boolean } =
      getBackendSupport(backend, platform, profile);
    return entry.status === "verified" && entry.realControlVerified;
  } catch {
    return false;
  }
}

/**
 * Explicit prompt mapping for the agent contract.
 *
 * The root action writes the legacy fixed prompt file, which the new contract
 * must not infer. `run()` passes the prompt text it already parsed from the
 * event instead, and the shared runner writes its own private request file.
 */
export function agentContractInputs(
  inputs: Readonly<Record<string, string | undefined>>,
  promptText: string,
): Readonly<Record<string, string | undefined>> {
  const contractInputs: Record<string, string | undefined> = { ...inputs };
  delete contractInputs.INPUT_PROMPT_FILE;
  if (promptText.trim().length > 0) {
    contractInputs.prompt = promptText;
  }
  return contractInputs;
}

/**
 * A path the runner replaces with its own private request file. Nothing is
 * created here: the directory comes from the trusted host, never from the cwd
 * or `RUNNER_TEMP`.
 */
function candidateRequestFilePath(host: TrustedHostContext): string {
  const root = host.policy.approvedTempRoots[0];
  if (root === undefined || !isAbsolute(root)) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "The trusted host has no absolute approved temporary root",
    );
  }
  return join(root, `claude-action-run-${randomUUID()}`, "prompt.txt");
}

/**
 * Resolves the runner after the qualification gates. A qualification override
 * may only accompany an explicitly injected backend or runner; otherwise it
 * would qualify the production runner from a caller-supplied boolean.
 */
function resolveRunner(
  execution: AgentContractExecution,
  request: AgentRunRequest,
): RunAgent {
  if (
    execution.isBackendQualified !== undefined &&
    execution.agentBackend === undefined &&
    execution.runAgent === undefined
  ) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "isBackendQualified requires an injected agent backend or runner",
    );
  }

  const qualified = (
    execution.isBackendQualified ?? isRegistryBackendQualified
  )(request.backend, request.policy.profile);
  if (!qualified) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      `No verified ${request.backend} implementation is available for the ${request.policy.profile} profile`,
    );
  }

  if (execution.runAgent !== undefined) {
    return execution.runAgent;
  }
  if (execution.agentBackend === undefined) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "No backend composition is available for the agent contract",
    );
  }
  return createAgentRunner({
    backend: execution.agentBackend,
    ...(execution.privateStorage !== undefined && {
      privateStorage: execution.privateStorage,
    }),
  });
}

/**
 * Normalizes, gates and runs the agent contract. Every refusal happens before
 * a backend is prepared, installed or asked for a model response.
 */
export async function executeAgentContract(
  execution: AgentContractExecution,
): Promise<AgentRunOutcome> {
  const host = execution.host;
  if (!isTrustedHostContext(host)) {
    throw new ContractValidationError("UNSUPPORTED_POLICY", HOST_REQUIRED);
  }
  if (execution.signal.aborted) {
    // An already-cancelled call must not start a backend.
    throw new AgentRunCancelledError();
  }

  const normalized = await normalizeAgentInputs(
    agentContractInputs(execution.inputs, execution.promptText),
    {
      cwd: execution.cwd,
      generatedPromptPath: candidateRequestFilePath(host),
    },
  );
  if (normalized.mode !== "agent") {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "The agent contract selected a legacy plan; check the collected inputs",
    );
  }
  if (normalized.request.executionFormat === "legacy-claude") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "The legacy-claude projection is not implemented for the agent contract; request execution_format normalized-v1",
    );
  }

  const runner = resolveRunner(execution, normalized.request);

  const running = runner(normalized.request, {
    host,
    signal: execution.signal,
    ...(normalized.promptIntent.kind === "inline" && {
      inlinePrompt: normalized.promptIntent.text,
    }),
  });
  const outcome = parseAgentRunOutcome(await running);
  // A runner that ignores the lifecycle signal can report success after the
  // host cancelled. Refuse rather than publish it — and never rewrite the
  // committed manifest: it stays the backend's own word. The entry point then
  // reports the cancellation without publishing a success.
  if (execution.signal.aborted && outcome.status === "success") {
    throw new AgentRunCancelledError();
  }
  // Outputs are published by the entry point after the session guard has
  // restored `GITHUB_OUTPUT`; writing them here would be dropped.
  return outcome;
}

/** Paths produced by managed runner diagnostics. */
export interface AgentDiagnostics {
  readonly directory: string;
  readonly summaryFile: string;
  readonly nativeFile?: string;
}

export interface DiagnosticFailure {
  readonly status: "stale" | "failure";
  readonly phase: "publish";
  readonly errorCode: string;
  readonly errorMessage: string;
}

/** Add host publication failure state to an already finalized run artifact. */
export function annotateAgentDiagnostics(
  diagnostics: AgentDiagnostics | undefined,
  failure: DiagnosticFailure,
): void {
  if (diagnostics === undefined || diagnostics.directory.trim() === "") return;
  const message = redactDiagnosticFailure(failure.errorMessage)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2_048);
  const publication = {
    status: failure.status,
    phase: failure.phase,
    errorCode: failure.errorCode,
    errorMessage: message,
  };
  try {
    writeFileSync(
      join(diagnostics.directory, "publication.json"),
      JSON.stringify(publication, null, 2),
      "utf8",
    );
  } catch {
    console.error("Failed to write host publication diagnostics");
  }
  const resultPath = join(diagnostics.directory, "result.json");
  if (existsSync(resultPath)) {
    try {
      const result = JSON.parse(readFileSync(resultPath, "utf8"));
      if (
        typeof result === "object" &&
        result !== null &&
        !Array.isArray(result)
      ) {
        writeFileSync(
          resultPath,
          JSON.stringify({ ...result, publication }, null, 2),
          "utf8",
        );
      }
    } catch {
      console.error("Failed to annotate result diagnostics");
    }
  }
  if (diagnostics.summaryFile.trim() === "") return;
  try {
    appendFileSync(
      diagnostics.summaryFile,
      "\n## Host publication\n\n" +
        "- Status: " +
        failure.status +
        "\n- Phase: " +
        failure.phase +
        "\n- Error code: " +
        failure.errorCode +
        "\n- Error: " +
        message +
        "\n",
      "utf8",
    );
  } catch {
    console.error("Failed to annotate diagnostic summary");
  }
}

/** Publish diagnostics without requiring a complete AgentRunOutcome. */
export function publishAgentDiagnostics(
  diagnostics: AgentDiagnostics | undefined,
): void {
  if (diagnostics === undefined || diagnostics.directory.trim() === "") return;
  core.setOutput("diagnostic_dir", diagnostics.directory);
  if (diagnostics.nativeFile !== undefined) {
    core.setOutput("native_execution_file", diagnostics.nativeFile);
  }
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile === undefined || diagnostics.summaryFile.trim() === "")
    return;
  try {
    const summary = readFileSync(diagnostics.summaryFile, "utf8");
    appendFileSync(
      summaryFile,
      summary.startsWith("\n") ? summary : `\n${summary}`,
    );
  } catch {
    console.error("Failed to append agent diagnostics summary");
  }
}

/**
 * Publishes outputs from the finalized outcome. `structuredOutput` is read by
 * presence, so `false`, `0` and `null` survive. A non-success run fails the
 * step: writing `conclusion: failure` alone does not.
 */
export function publishAgentOutcome(
  outcome: AgentRunOutcome,
  diagnostics?: AgentDiagnostics,
): void {
  core.setOutput("conclusion", outcome.conclusion);
  core.setOutput("backend", outcome.backend);
  core.setOutput("run_status", outcome.status);

  const { resultFile, eventsFile, nativeFile } = outcome.artifacts;
  if (resultFile !== undefined) {
    core.setOutput("result_file", resultFile);
    // normalized-v1: the result manifest is the execution record.
    core.setOutput("execution_file", resultFile);
  }
  if (eventsFile !== undefined) {
    core.setOutput("events_file", eventsFile);
  }
  if (nativeFile !== undefined) {
    core.setOutput("native_execution_file", nativeFile);
  }
  publishAgentDiagnostics(diagnostics);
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

export function agentContractErrorText(
  error: unknown,
  fallback: string,
): string {
  if (error instanceof ContractValidationError) {
    return `${error.code}: ${error.message}`;
  }
  return fallback;
}
