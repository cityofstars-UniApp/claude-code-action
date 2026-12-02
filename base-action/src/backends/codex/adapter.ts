/**
 * Codex backend composition.
 *
 * `createCodexBackend().prepare()` is the production entry: it applies the
 * registry and process-control gates before any SDK resolution, module import,
 * executable probe or child spawn. Every Codex profile is still a candidate,
 * so it rejects unconditionally today. `prepareCodexExecution()` is the shared
 * host-internal composition (like `prepareClaudeExecution()`) that the gate
 * delegates to and that offline tests exercise directly.
 */
import {
  ContractValidationError,
  parseAgentRunRequest,
  validateRunRequest,
  type AgentBackend,
  type AgentRunRequest,
  type BackendContext,
  type PreparedBackend,
} from "../../contracts";
import {
  SdkResolutionError,
  getBackendCandidate,
  getBackendSupport,
  resolveSdkModule,
  type ResolvedSdkModule,
} from "../registry";
import {
  assertCodexCredentialRefs,
  assertCodexRequestSupported,
  executeCodex,
  resolveCodexControls,
  resolveCodexExecutable,
  type CodexSdkModule,
} from "./execution";

/**
 * Host-only Codex options. None of these fields is an Action input or a
 * policy override.
 */
export interface CodexBackendOptions {
  /**
   * Structurally typed module for offline reducers/transport tests. A fake
   * cannot bypass `createCodexBackend()`'s registry gate, and it is never an
   * Action input.
   */
  readonly sdk?: CodexSdkModule;
  /**
   * The distribution package root whose `node_modules` owns the pinned SDK
   * dependency. The engine that composes this backend passes it explicitly; an
   * omitted value keeps the directly used base-action package root. Never an
   * Action input, a request field, the working directory or an env value.
   */
  readonly sdkRoot?: string;
  /** Destination env name -> internal credential reference (host-only). */
  readonly credentialRefs?: Readonly<Record<string, string>>;
  readonly resolveCredential?: (ref: string) => string;
  /** Explicit system allowlist; `buildRuntimeEnvironment` filters it. */
  readonly system?: Readonly<Record<string, string | undefined>>;
}

/**
 * Candidate pins are not qualifications. Injecting a fake module or a
 * credential resolver cannot turn an unverified profile into a
 * production-supported profile. Use `executeCodex()` for offline tests.
 */
export function createCodexBackend(
  options: CodexBackendOptions = {},
): AgentBackend {
  return {
    id: "codex",
    async prepare(input, context) {
      context.signal.throwIfAborted();
      const request = parseAgentRunRequest(input);
      if (request.backend !== "codex") {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "Codex requires a Codex request",
        );
      }
      const platform = codexPlatform();
      const support = getBackendSupport(
        "codex",
        platform,
        request.policy.profile,
      );
      if (!support.verified || !support.realControlVerified) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          "Codex policy profile is not registry-verified (candidate only)",
        );
      }
      // The public SDK exposes no spawn hook, PID, readiness probe or close,
      // so it can never stand in for qualified process-tree control.
      if (support.processTreeControl !== "verified") {
        throw new ContractValidationError(
          "UNSUPPORTED_CAPABILITY",
          "Codex production requires qualified process-tree supervision",
        );
      }

      return prepareCodexExecution(request, context, options);
    },
  };
}

/**
 * Host-internal production composition, like `prepareClaudeExecution()`.
 * Exported so offline tests can exercise the real composition without a new
 * AgentBackend. It makes no qualification claim: the registry and
 * process-control gates belong to `createCodexBackend()`. There is no bypass
 * switch, and it re-validates the contract, the fixed pins, the unsupported
 * capability set and the explicit executable.
 */
export async function prepareCodexExecution(
  input: AgentRunRequest,
  context: BackendContext,
  options: CodexBackendOptions = {},
): Promise<PreparedBackend> {
  context.signal.throwIfAborted();
  const request = parseAgentRunRequest(input);
  if (request.backend !== "codex") {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "Codex requires a Codex request",
    );
  }
  const platform = codexPlatform();
  const candidate = getBackendCandidate("codex");

  // No installer, PATH discovery, version subprocess or non-native entry.
  const executablePath = request.installation.executablePath;
  if (
    request.installation.policy !== "preinstalled" ||
    executablePath === undefined ||
    request.installation.version !== candidate.cliVersion
  ) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Codex requires an explicit preinstalled executable and the fixed CLI version",
    );
  }

  await validateRunRequest(request, context.host);
  context.signal.throwIfAborted();
  assertCodexRequestSupported(request, context);
  // Fail early on unsupported argv/backendOptions mappings.
  resolveCodexControls(request);
  assertCodexCredentialRefs(options.credentialRefs, options.resolveCredential);

  // Offline probes only: pin/layout/extension/shebang checks, no execution.
  resolveCodexExecutable(request.installation);
  context.signal.throwIfAborted();

  const loaded =
    options.sdk === undefined
      ? await loadFixedCodexSdk(options.sdkRoot)
      : {
          sdk: options.sdk,
          packageName: candidate.sdkPackage,
          version: candidate.sdkVersion,
        };
  context.signal.throwIfAborted();

  // One-shot: a prepared backend starts at most one execution, so a repeated
  // call cannot duplicate session state, events or cleanup side effects.
  let started = false;
  const execute: PreparedBackend["execute"] = (emit) => {
    if (started) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "Codex prepared execution is one-shot",
      );
    }
    started = true;
    return executeCodex({
      request,
      context,
      sdk: loaded.sdk,
      credentialRefs: options.credentialRefs,
      resolveCredential: options.resolveCredential,
      system: options.system,
      emit,
    });
  };

  return {
    descriptor: {
      id: "codex",
      version: candidate.cliVersion,
      sdkPackage: loaded.packageName,
      sdkVersion: loaded.version,
      platform,
      architecture: process.arch,
      // Honest capability: the SDK owns the process; there is no public
      // spawn, PID, readiness or close control.
      capabilities: new Set(["sdk-managed-process", "no-public-close"]),
    },
    execute,
  };
}

function codexPlatform(): "linux" | "win32" {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "win32") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Codex platform is not qualified",
    );
  }
  return platform;
}

interface LoadedCodexSdk {
  readonly sdk: CodexSdkModule;
  readonly packageName: string;
  readonly version: string;
}

/**
 * Resolves the fixed preinstalled package inside the owning distribution
 * package, then imports that exact path. The package name/version come from the
 * package's own manifest, not a guess, and only the `Codex` constructor is
 * taken. No install, PATH search or fallback.
 */
async function loadFixedCodexSdk(
  sdkRoot: string | undefined,
): Promise<LoadedCodexSdk> {
  let resolved: ResolvedSdkModule;
  try {
    resolved = resolveSdkModule("codex", sdkRoot);
  } catch (error) {
    if (error instanceof SdkResolutionError) {
      throw new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "The pinned Codex SDK is not installed at the dependency layout",
      );
    }
    throw error;
  }

  let loaded: unknown;
  try {
    loaded = await import(resolved.modulePath);
  } catch {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "The pinned Codex SDK module could not be loaded",
    );
  }
  const CodexConstructor =
    typeof loaded === "object" && loaded !== null
      ? (loaded as { readonly Codex?: unknown }).Codex
      : undefined;
  if (typeof CodexConstructor !== "function") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "The pinned Codex SDK does not expose the fixed Codex export",
    );
  }

  return {
    sdk: { Codex: CodexConstructor as CodexSdkModule["Codex"] },
    packageName: resolved.packageName,
    version: resolved.version,
  };
}
