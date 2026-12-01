import { mkdir, realpath, stat } from "fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "path";
import { createClaudeBackend } from "./backends/claude/adapter";
import { createCodexBackend } from "./backends/codex/adapter";
import { createCodeBuddyBackend } from "./backends/codebuddy/adapter";
import {
  ArtifactWriterError,
  createArtifactWriter,
  effectiveConfigSummarySchema,
} from "./artifacts/writer";
import type {
  ArtifactPlatform,
  PrivateStoragePolicy,
} from "./artifacts/writer";
import {
  loadJsonSchemaFile,
  validateStructuredOutput,
} from "./artifacts/schema-validation";
import {
  ContractValidationError,
  backendExecutionResultSchema,
  backendIdSchema,
  isTrustedHostContext,
  parseAgentRunRequest,
  parseBackendEvent,
  runErrorCodeSchema,
  validateRunRequest,
} from "./contracts";
import type {
  AgentBackend,
  AgentRunOutcome,
  AgentRunRequest,
  BackendDescriptor,
  CleanupError,
  ResumeHandle,
  RunAgent,
  RunError,
  RunErrorCode,
  RunPhase,
} from "./contracts";
import {
  createRunOwnedPromptFile,
  removeRunOwnedPromptFile,
  RUN_OWNED_PROMPT_FILENAME,
} from "./prepare-prompt";
import {
  boundedMilliseconds,
  createCleanupRegistry,
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_CLEANUP_TIMEOUT_MS,
  settleWithin,
} from "./runtime/cleanup";

export interface AgentRunnerDependencies {
  readonly backend: AgentBackend;
  readonly artifactRoot?: string;
  /** Default-root filesystem preflight bound; native I/O cannot be cancelled. */
  readonly artifactRootTimeoutMs?: number;
  /** Trusted synchronous factory; returned writer operations must be bounded.
   * The production writer enforces writeTimeoutMs. Injected writers must do so
   * too: racing start/finalize could orphan a late commit and cannot undo it.
   */
  readonly writerFactory?: typeof createArtifactWriter;
  readonly now?: () => Date;
  readonly cleanupTimeoutMs?: number;
  readonly abortGraceMs?: number;
  readonly onLateCleanupError?: (error: CleanupError) => void | Promise<void>;
  /**
   * Which platform's private-storage rules apply. Defaults to
   * `process.platform`; injectable for deterministic tests.
   */
  readonly platform?: ArtifactPlatform;
  /**
   * Host attestation for the run directory's private storage. POSIX modes are
   * a real boundary; on Windows a mode is not an ACL, so an inline prompt is
   * refused unless the host explicitly verified the storage (`host-verified`).
   */
  readonly privateStorage?: PrivateStoragePolicy;
}

const MESSAGES: Record<RunErrorCode, string> = {
  INVALID_INPUT: "Invalid agent run input",
  AUTH_ERROR: "Backend authentication failed",
  INSTALL_ERROR: "Backend installation failed",
  UNSUPPORTED_VERSION: "Backend version is unsupported",
  UNSUPPORTED_CAPABILITY: "Requested capability is unsupported",
  UNSUPPORTED_POLICY: "Requested policy is unsupported",
  PROTOCOL_ERROR: "Backend returned an invalid protocol value",
  BACKEND_ERROR: "Backend execution failed",
  SCHEMA_VALIDATION_ERROR: "Structured output failed schema validation",
  ARTIFACT_WRITE_ERROR: "Run artifact write failed",
  ADAPTER_ERROR: "Backend adapter failed",
  CLEANUP_ERROR: "Critical resource cleanup failed",
  TIMEOUT: "Agent run timed out",
  CANCELLED: "Agent run was cancelled",
};

function failure(code: RunErrorCode): RunError {
  return { code, message: MESSAGES[code] };
}

function classify(error: unknown, fallback: RunErrorCode): RunError {
  // Read only a supported code, never retain adapter messages or raw causes.
  try {
    const parsed = runErrorCodeSchema.safeParse(
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined,
    );
    return failure(parsed.success ? parsed.data : fallback);
  } catch {
    return failure(fallback);
  }
}

function artifactFailure(): ArtifactWriterError {
  return new ArtifactWriterError(
    "ARTIFACT_WRITE_ERROR",
    MESSAGES.ARTIFACT_WRITE_ERROR,
  );
}

function descriptorSummary(descriptor: BackendDescriptor, backend: string) {
  if (
    !descriptor ||
    descriptor.id !== backend ||
    !["linux", "win32"].includes(descriptor.platform) ||
    typeof descriptor.architecture !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(descriptor.architecture) ||
    !(descriptor.capabilities instanceof Set) ||
    descriptor.capabilities.size > 256 ||
    typeof descriptor.version !== "string" ||
    !descriptor.version.length
  ) {
    throw failure("ADAPTER_ERROR");
  }
  const summary = effectiveConfigSummarySchema.safeParse({
    schemaVersion: 1,
    backend: descriptor.id,
    versions: {
      backendVersion: descriptor.version,
      sdkPackage: descriptor.sdkPackage,
      sdkVersion: descriptor.sdkVersion,
    },
    sources: ["sdk-runtime"],
    capabilities: Array.from(
      Set.prototype.values.call(descriptor.capabilities),
    ),
  });
  if (!summary.success) throw failure("ADAPTER_ERROR");
  return summary.data;
}

function within(path: string, root: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}

/** Storage is confined to the host-approved real temp root, including /tmp.
 * Native filesystem calls cannot be cancelled; the caller bounds its wait.
 * Check liveness after every await so late I/O cannot start further mutations.
 */
async function defaultArtifactRoot(
  host: Parameters<RunAgent>[1]["host"],
  checkActive: () => void,
): Promise<string> {
  try {
    checkActive();
    const approved = host.policy.approvedTempRoots[0];
    if (!approved || !isAbsolute(approved)) throw failure("INVALID_INPUT");
    const temp = await realpath(approved);
    checkActive();
    const tempInfo = await stat(temp);
    checkActive();
    if (!tempInfo.isDirectory()) throw failure("INVALID_INPUT");
    const candidate = resolve(temp, "agent-runs");
    try {
      await mkdir(candidate, { mode: 0o700 });
    } catch (error) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "EEXIST"
        )
      )
        throw error;
    }
    checkActive();
    const actual = await realpath(candidate);
    checkActive();
    if (!within(actual, temp)) throw failure("INVALID_INPUT");
    const info = await stat(actual);
    checkActive();
    if (!info.isDirectory()) throw failure("INVALID_INPUT");
    return actual;
  } catch {
    // Cancellation/deadline wins even when an in-flight native call rejects.
    checkActive();
    throw new ContractValidationError("INVALID_INPUT", MESSAGES.INVALID_INPUT);
  }
}

/** Host composition point. No backend is selected from raw input. */
export function createAgentRunner(
  dependencies: AgentRunnerDependencies,
): RunAgent {
  const backend = dependencies.backend;
  if (!backendIdSchema.safeParse(backend?.id).success) {
    throw new ContractValidationError("INVALID_INPUT", MESSAGES.INVALID_INPUT);
  }
  const graceMs = boundedMilliseconds(
    dependencies.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS,
    true,
  );
  const cleanupTimeoutMs = boundedMilliseconds(
    dependencies.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS,
  );
  const rootTimeoutMs = boundedMilliseconds(
    dependencies.artifactRootTimeoutMs ?? 5_000,
  );
  const platform = dependencies.platform ?? process.platform;
  const now = dependencies.now ?? (() => new Date());

  return async (rawRequest, options) => {
    if (!isTrustedHostContext(options?.host)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        MESSAGES.INVALID_INPUT,
      );
    }
    let root = dependencies.artifactRoot;
    if (root === undefined) {
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancelPreflight: (() => void) | undefined;
      const checkActive = () => {
        if (options.signal?.aborted) throw failure("CANCELLED");
        if (!active) throw failure("TIMEOUT");
      };
      try {
        // No writer exists yet: cancellation must not create agent-runs merely
        // to persist an outcome. Explicit roots keep the normal writer gate.
        checkActive();
        const stopped = new Promise<never>((_, reject) => {
          cancelPreflight = () => {
            active = false;
            reject(failure("CANCELLED"));
          };
          options.signal?.addEventListener("abort", cancelPreflight, {
            once: true,
          });
          timer = setTimeout(() => {
            active = false;
            reject(failure(options.signal?.aborted ? "CANCELLED" : "TIMEOUT"));
          }, rootTimeoutMs);
        });
        // Promise.race observes native I/O's late rejection; liveness checks
        // prevent its late completion from starting the next filesystem call.
        root = await Promise.race([
          defaultArtifactRoot(options.host, checkActive),
          stopped,
        ]);
        checkActive();
      } catch (error) {
        if (options.signal?.aborted) throw failure("CANCELLED");
        throw error;
      } finally {
        active = false;
        clearTimeout(timer);
        if (cancelPreflight)
          options.signal?.removeEventListener("abort", cancelPreflight);
      }
    }
    if (root === undefined || !isAbsolute(root)) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        MESSAGES.INVALID_INPUT,
      );
    }
    const startedAt = now().getTime();
    const controller = new AbortController();
    const cleanup = createCleanupRegistry({
      timeoutMs: cleanupTimeoutMs,
      onLateError: dependencies.onLateCleanupError,
    });
    let hostCancelled = options.signal?.aborted ?? false;
    let timedOut = false;
    let commitStarted = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const freezeDecision = () => {
      commitStarted = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      if (commitStarted) return;
      hostCancelled = true;
      controller.abort();
    };
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (hostCancelled) controller.abort();

    let request;
    let parseError: RunError | undefined;
    try {
      request = parseAgentRunRequest(rawRequest);
      if (request.timeoutSeconds !== undefined) {
        // Long contract durations must not overflow Node's timer into 1ms.
        const deadline = performance.now() + request.timeoutSeconds * 1_000;
        const arm = () => {
          if (commitStarted) return;
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            timedOut = true;
            controller.abort();
          } else timeout = setTimeout(arm, Math.min(remaining, 2_147_483_647));
        };
        arm();
      }
    } catch (error) {
      parseError = classify(error, "INVALID_INPUT");
    }

    let phase: RunPhase = "preflight";
    let mainError: RunError | undefined;
    let session: ResumeHandle | undefined;
    let accepting = true;
    let detached = false;
    let partial: Partial<AgentRunOutcome> = {};
    let backendStatus: AgentRunOutcome["status"] | undefined;
    let fallback: RunErrorCode = "INVALID_INPUT";
    const warnings: string[] = [];
    const remember = (error: RunError) => {
      mainError ??= error;
    };

    async function cancellable<T>(work: () => Promise<T>): Promise<T> {
      if (controller.signal.aborted) throw failure("CANCELLED");
      const operation = Promise.resolve().then(() => {
        if (controller.signal.aborted) throw failure("CANCELLED");
        return work();
      });
      let abortListener: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        abortListener = () => reject(failure("CANCELLED"));
        controller.signal.addEventListener("abort", abortListener, {
          once: true,
        });
        if (controller.signal.aborted) abortListener();
      });
      try {
        return await Promise.race([operation, aborted]);
      } catch (error) {
        if (controller.signal.aborted) {
          detached ||= !(await settleWithin(operation, graceMs));
        }
        throw error;
      } finally {
        if (abortListener)
          controller.signal.removeEventListener("abort", abortListener);
      }
    }

    try {
      let writer;
      try {
        writer = (dependencies.writerFactory ?? createArtifactWriter)({
          root,
          backend: request?.backend ?? backend.id,
          // BackendContext has no native sink yet. Do not enable private
          // storage for a request rejected below; no host ACL attestation.
          captureNative: false,
          now,
        });
      } catch (error) {
        const controlled = classify(error, "ARTIFACT_WRITE_ERROR");
        if (
          controlled.code === "INVALID_INPUT" ||
          controlled.code === "UNSUPPORTED_POLICY" ||
          controlled.code === "UNSUPPORTED_CAPABILITY"
        ) {
          throw new ContractValidationError(
            controlled.code,
            controlled.message,
          );
        }
        throw artifactFailure();
      }
      try {
        await writer.start();
      } catch {
        throw artifactFailure();
      }

      // Every path after start reaches this one finalization gate.
      try {
        if (parseError) throw parseError;
        if (!request) throw failure("INVALID_INPUT");
        if (request.backend !== backend.id || request.captureNativeOutput)
          throw failure("UNSUPPORTED_CAPABILITY");
        // The host passes inline prompt text in memory only, so the runner owns
        // the private file: it is created inside this run's exclusively created
        // directory and removed by a critical cleanup before the result is
        // committed. The candidate path from input normalization is never
        // created by anyone.
        let validatedInput: AgentRunRequest = request;
        if (options.inlinePrompt !== undefined) {
          if (controller.signal.aborted) throw failure("CANCELLED");
          if (
            typeof options.inlinePrompt !== "string" ||
            options.inlinePrompt.trim().length === 0
          ) {
            throw failure("INVALID_INPUT");
          }
          // A Windows file mode is not an ACL. Without the host's explicit
          // private-storage attestation the real inline combination is refused
          // rather than pretending the run directory is private.
          if (
            platform === "win32" &&
            dependencies.privateStorage !== "host-verified"
          ) {
            throw failure("UNSUPPORTED_POLICY");
          }
          const promptPath = join(writer.runDir, RUN_OWNED_PROMPT_FILENAME);
          let promptCreated = false;
          // Registered before the exclusive create so a partial write is
          // removed too; only a file this create produced is ever deleted.
          cleanup.register(
            async () => {
              if (!promptCreated) return;
              promptCreated = false;
              await removeRunOwnedPromptFile(promptPath);
            },
            { critical: true, timeoutMs: cleanupTimeoutMs },
          );
          try {
            // Native create cannot be cancelled; racing it with an abort would
            // orphan a late exclusive create after cleanup has drained.
            await createRunOwnedPromptFile({
              directory: writer.runDir,
              prompt: options.inlinePrompt,
              onCreated: () => {
                promptCreated = true;
              },
            });
          } catch {
            throw artifactFailure();
          }
          validatedInput = {
            ...request,
            prompt: { ...request.prompt, requestFile: promptPath },
          };
        }
        const checked = await cancellable(() =>
          validateRunRequest(validatedInput, options.host, {
            now: now().getTime(),
          }),
        );
        const resolved = {
          ...checked.request,
          cwd: checked.paths.cwd,
          prompt: {
            requestFile: checked.paths.requestFile,
            contextFile: checked.paths.contextFile,
            appendSystemPromptFile: checked.paths.appendSystemPromptFile,
          },
          outputSchemaFile: checked.paths.outputSchemaFile,
          installation: {
            ...checked.request.installation,
            executablePath: checked.paths.executablePath,
          },
        };
        const schema = resolved.outputSchemaFile
          ? await cancellable(() =>
              loadJsonSchemaFile(resolved.outputSchemaFile!),
            )
          : undefined;
        phase = "configure";
        fallback = "ADAPTER_ERROR";
        const prepared = await cancellable(() =>
          backend.prepare(resolved, {
            runId: writer.runId,
            runDir: writer.runDir,
            signal: controller.signal,
            host: options.host,
            registerCleanup: cleanup.register,
          }),
        );
        const summary = descriptorSummary(prepared.descriptor, backend.id);
        summary.sources = [
          prepared.descriptor.sdkPackage
            ? "sdk-runtime"
            : resolved.installation.executablePath
              ? "explicit-path"
              : resolved.installation.policy === "preinstalled"
                ? "preinstalled"
                : "managed-install",
        ];
        partial = { ...summary.versions };
        fallback = "ARTIFACT_WRITE_ERROR";
        await cancellable(() => writer.writeEffectiveConfig(summary));
        phase = "execute";
        fallback = "ADAPTER_ERROR";
        const result = await cancellable(async () => {
          const rawResult = await prepared.execute(async (rawEvent) => {
            if (!accepting || controller.signal.aborted) {
              throw failure("PROTOCOL_ERROR");
            }
            try {
              const event = parseBackendEvent(rawEvent);
              if (event.kind === "session.started") {
                if (event.data.session.backend !== backend.id)
                  throw failure("PROTOCOL_ERROR");
                session = event.data.session;
              }
              try {
                await writer.appendBackendEvent(event);
              } catch {
                if (event.kind === "session.started" && accepting) {
                  warnings.push(
                    "Session was observed but its event could not be persisted",
                  );
                }
                remember(failure("ARTIFACT_WRITE_ERROR"));
                throw failure("ARTIFACT_WRITE_ERROR");
              }
            } catch (error) {
              const controlled = classify(error, "PROTOCOL_ERROR");
              remember(
                controlled.code === "INVALID_INPUT"
                  ? failure("PROTOCOL_ERROR")
                  : controlled,
              );
              throw mainError;
            }
          });
          const parsed = backendExecutionResultSchema.safeParse(rawResult);
          if (!parsed.success) throw failure("PROTOCOL_ERROR");
          if (parsed.data.session && parsed.data.session.backend !== backend.id)
            throw failure("PROTOCOL_ERROR");
          if (accepting) session = parsed.data.session ?? session;
          return parsed.data;
        });
        partial = {
          ...partial,
          ...result,
          error: undefined,
          session: undefined,
        };
        backendStatus = result.status;
        if (result.status === "success" && result.error) {
          remember(failure("PROTOCOL_ERROR"));
        } else if (result.error) remember(failure(result.error.code));
        if (result.status !== "success" && !mainError) {
          remember(
            failure(
              result.status === "cancelled"
                ? "CANCELLED"
                : result.status === "timed_out"
                  ? "TIMEOUT"
                  : "BACKEND_ERROR",
            ),
          );
        }
        if (schema && !mainError) {
          const candidate = {
            present: Object.prototype.hasOwnProperty.call(
              result,
              "structuredOutput",
            ),
            value: result.structuredOutput,
          };
          if (!validateStructuredOutput(schema, candidate).ok)
            remember(failure("SCHEMA_VALIDATION_ERROR"));
        }
      } catch (error) {
        remember(classify(error, fallback));
      }
      accepting = false;
      const cleanupErrors = await cleanup.drain();
      if (cleanupErrors.some((error) => error.critical) && !mainError) {
        phase = "finalize";
        remember(failure("CLEANUP_ERROR"));
      }
      if (detached) {
        warnings.push(
          "Backend did not stop within abort grace; late cleanup runs with a separate bound and cannot update the finalized result",
        );
      }
      // Freeze cancellation and deadline decisions before the asynchronous commit.
      // No signal delivery after this point may touch already-cleaned resources.
      freezeDecision();
      // Host cancellation outranks timeout, including cancellation during drain.
      if (hostCancelled) mainError = failure("CANCELLED");
      else if (timedOut) mainError = failure("TIMEOUT");
      const status = hostCancelled
        ? "cancelled"
        : timedOut
          ? "timed_out"
          : backendStatus === "cancelled" || backendStatus === "timed_out"
            ? backendStatus
            : mainError?.code === "CANCELLED"
              ? "cancelled"
              : mainError?.code === "TIMEOUT"
                ? "timed_out"
                : mainError
                  ? "failure"
                  : "success";
      const outcome: AgentRunOutcome = {
        ...partial,
        schemaVersion: 1,
        runId: writer.runId,
        backend: request?.backend ?? backend.id,
        status,
        conclusion: status === "success" ? "success" : "failure",
        phase,
        session,
        error: mainError,
        cleanupErrors,
        warnings,
        durationMs: Math.max(0, Math.floor(now().getTime() - startedAt)),
        artifacts: {
          resultFile: writer.resultFile,
          eventsFile: writer.eventsFile,
        },
      };
      try {
        return await writer.finalize(outcome);
      } catch {
        throw artifactFailure();
      }
    } finally {
      accepting = false;
      freezeDecision();
    }
  };
}

/** Each selected adapter keeps its own fail-closed production qualification. */
const productionRunners = {
  claude: createAgentRunner({ backend: createClaudeBackend() }),
  codex: createAgentRunner({ backend: createCodexBackend() }),
  codebuddy: createAgentRunner({ backend: createCodeBuddyBackend() }),
};

export const runAgent: RunAgent = (request, options) => {
  const selected =
    request?.backend === "codex"
      ? productionRunners.codex
      : request?.backend === "codebuddy"
        ? productionRunners.codebuddy
        : productionRunners.claude;
  return selected(request, options);
};
