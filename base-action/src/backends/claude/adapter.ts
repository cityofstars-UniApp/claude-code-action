import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import type { query } from "@anthropic-ai/claude-agent-sdk";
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
  ExecutableResolutionError,
  resolveExecutable,
} from "../../runtime/resolve-executable";
import {
  SdkResolutionError,
  getBackendCandidate,
  getBackendSupport,
  resolveSdkModule,
  type ResolvedSdkModule,
} from "../registry";
import { executeClaude, type ExecuteClaudeOptions } from "./execution";

/** Host code only. None of these fields is an Action input or a policy override. */
export interface ClaudeBackendOptions {
  readonly query?: typeof query;
  readonly resolveCredential?: (ref: string) => string | Promise<string>;
  /**
   * The distribution package root whose `node_modules` owns the pinned SDK
   * dependency. The engine that composes this backend passes it explicitly;
   * an omitted value keeps the directly used base-action package root. It is
   * never an Action input, a request field, the working directory or an
   * environment value.
   */
  readonly sdkRoot?: string;
  /**
   * Explicit host-owned runtime for the executable checks and the SDK spawn
   * hook. A missing runtime is rejected: production never discovers a binary
   * through PATH, installs one, or spawns a version subprocess.
   */
  readonly runtime?: ExecuteClaudeOptions["runtime"];
}

/**
 * Candidate pins are not qualifications. In particular, injecting a fake SDK
 * or a runtime cannot turn an unverified profile into a production-supported
 * profile. Use executeClaude directly for offline transport/reducer tests.
 */
export function createClaudeBackend(
  options: ClaudeBackendOptions = {},
): AgentBackend {
  return {
    id: "claude",
    async prepare(input, context) {
      context.signal.throwIfAborted();
      const request = parseAgentRunRequest(input);
      if (request.backend !== "claude") {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "Claude requires a Claude request",
        );
      }
      const platform = claudePlatform();
      const support = getBackendSupport(
        "claude",
        platform,
        request.policy.profile,
      );
      if (!support.verified || !support.realControlVerified) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          "Claude policy profile is not registry-verified (candidate only)",
        );
      }
      // A direct-child-only supervisor must never stand in for process-tree
      // control, whatever a future profile gate says.
      if (support.processTreeControl !== "verified") {
        throw new ContractValidationError(
          "UNSUPPORTED_CAPABILITY",
          "Claude production requires qualified process-tree supervision",
        );
      }

      return prepareClaudeExecution(request, context, options);
    },
  };
}

/**
 * Host-internal production composition, like `executeClaude()`.
 *
 * This is the code `createClaudeBackend().prepare()` runs once a profile
 * qualifies, exported so offline tests can exercise the real composition
 * instead of a new AgentBackend. It makes no qualification claim on its own:
 * the registry gate and the process-tree capability check belong to
 * `createClaudeBackend()`. It is not an Action input and has no bypass switch;
 * it always re-validates the contract, the fixed pins, the unsupported-control
 * combination and the explicit runtime.
 */
export async function prepareClaudeExecution(
  input: AgentRunRequest,
  context: BackendContext,
  options: ClaudeBackendOptions = {},
): Promise<PreparedBackend> {
  context.signal.throwIfAborted();
  const request = parseAgentRunRequest(input);
  if (request.backend !== "claude") {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "Claude requires a Claude request",
    );
  }
  const platform = claudePlatform();
  const candidate = getBackendCandidate("claude");

  // Deliberately no installer, PATH discovery, version subprocess or fallback.
  const executablePath = request.installation.executablePath;
  if (
    request.installation.policy !== "preinstalled" ||
    executablePath === undefined ||
    request.installation.version !== candidate.cliVersion
  ) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Claude requires an explicit preinstalled executable and the fixed CLI version",
    );
  }

  await validateRunRequest(request, context.host);
  context.signal.throwIfAborted();

  // Same rejection executeClaude applies: a required control or a host native
  // deny rule is unqualified policy this composition cannot enforce.
  if (
    context.host.policy.requiredControls.length > 0 ||
    request.policy.requiredControls.length > 0 ||
    (context.host.policy.enforcedNativeDenyRules.claude?.length ?? 0) > 0
  ) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Claude preparation cannot qualify native policy controls",
    );
  }

  const runtime = options.runtime;
  if (runtime === undefined) {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Claude production requires an explicit host runtime",
    );
  }
  // Early pin/entry/hostNode check; executeClaude repeats it before spawning.
  assertResolvableExecutable(request, runtime);
  await access(executablePath, constants.X_OK);
  if (!(await stat(executablePath)).isFile()) {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "Claude executable must be a file",
    );
  }
  context.signal.throwIfAborted();

  // The fixed candidate module is located by pin inside the owning
  // distribution package, then imported by that resolved path; only `query` is
  // taken from it. No static real-SDK import.
  const sdkModule = resolveFixedSdkModule(options.sdkRoot);
  const sdkQuery =
    options.query ?? (await loadFixedSdkQuery(sdkModule.modulePath));
  context.signal.throwIfAborted();

  // One-shot: a prepared backend starts at most one execution, so a repeated
  // call cannot duplicate cleanup, stream controls or artifact side effects.
  let started = false;
  const execute: PreparedBackend["execute"] = (emit) => {
    if (started) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "Claude prepared execution is one-shot",
      );
    }
    started = true;
    return executeClaude({
      request,
      context,
      runtime,
      query: sdkQuery,
      resolveCredential: options.resolveCredential,
      emit,
    });
  };

  return {
    descriptor: {
      id: "claude",
      version: candidate.cliVersion,
      sdkPackage: sdkModule.packageName,
      sdkVersion: sdkModule.version,
      platform,
      architecture: process.arch,
      // Honest capability: the supervisor covers direct children only.
      capabilities: new Set(["direct-child-only"]),
    },
    execute,
  };
}

function claudePlatform(): "linux" | "win32" {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "win32") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "Claude platform is not qualified",
    );
  }
  return platform;
}

function assertResolvableExecutable(
  request: AgentRunRequest,
  runtime: NonNullable<ExecuteClaudeOptions["runtime"]>,
): void {
  try {
    resolveExecutable({
      backend: "claude",
      installation: request.installation,
      entry: runtime.entry,
      hostNode: runtime.hostNode,
    });
  } catch (error) {
    if (error instanceof ExecutableResolutionError) {
      throw new ContractValidationError(
        error.code === "INVALID_EXECUTABLE"
          ? "INVALID_INPUT"
          : "UNSUPPORTED_CAPABILITY",
        "Claude host runtime must be an explicitly confirmed preinstalled executable",
      );
    }
    throw error;
  }
}

function resolveFixedSdkModule(sdkRoot: string | undefined): ResolvedSdkModule {
  try {
    return resolveSdkModule("claude", sdkRoot);
  } catch (error) {
    if (error instanceof SdkResolutionError) {
      throw new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "The pinned Claude SDK is not installed at the dependency layout",
      );
    }
    throw error;
  }
}

/** Loads the pinned module by its validated path and takes only `query`. */
async function loadFixedSdkQuery(modulePath: string): Promise<typeof query> {
  let loaded: unknown;
  try {
    loaded = await import(modulePath);
  } catch {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "The pinned Claude SDK module could not be loaded",
    );
  }
  const moduleQuery =
    typeof loaded === "object" && loaded !== null
      ? (loaded as { readonly query?: unknown }).query
      : undefined;
  if (typeof moduleQuery !== "function") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "The pinned Claude SDK does not expose the fixed query() export",
    );
  }
  return moduleQuery as typeof query;
}
