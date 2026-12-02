/**
 * CodeBuddy backend composition.
 *
 * `createCodeBuddyBackend().prepare()` is the production entry. It applies the
 * registry gate before any host validation, executable probe, SDK import or
 * `query()` call. Every CodeBuddy profile is still a candidate, so it rejects
 * unconditionally today.
 *
 * `prepareCodeBuddyExecution()` is the host-internal composition the gate
 * delegates to once a profile qualifies. It re-checks the real capabilities the
 * public SDK cannot provide and rejects before doing any setup work. It takes no
 * SDK or query override, so a caller cannot inject a fake transport to bypass
 * the gate.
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
} from "../registry";
import {
  assertCodeBuddyInstallation,
  assertCodeBuddyProductionCapabilities,
  assertCodeBuddyRequestSupported,
  executeCodeBuddy,
  type CodeBuddyQueryFn,
  type CodeBuddySdkModule,
} from "./execution";

/**
 * Host-only layout anchor. It names the distribution package root whose
 * `node_modules` owns the pinned SDK dependency, so the engine that composes
 * this backend can state it explicitly. It is not an Action input, a request
 * field, the working directory or an environment value, and an omitted value
 * keeps the directly used base-action package root.
 */
export interface CodeBuddyBackendOptions {
  readonly sdkRoot?: string;
}

/**
 * Candidate pins are not qualifications. The only accepted option is the
 * layout anchor above: there is no injected query or SDK, so a host cannot turn
 * an unverified profile into a supported one. Use `executeCodeBuddy()` for
 * offline reducer/transport tests.
 */
export function createCodeBuddyBackend(
  options: CodeBuddyBackendOptions = {},
): AgentBackend {
  return {
    id: "codebuddy",
    async prepare(input, context) {
      context.signal.throwIfAborted();
      const request = parseAgentRunRequest(input);
      if (request.backend !== "codebuddy") {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "CodeBuddy requires a CodeBuddy request",
        );
      }
      const platform = codeBuddyPlatform();
      const support = getBackendSupport(
        "codebuddy",
        platform,
        request.policy.profile,
      );
      if (!support.verified || !support.realControlVerified) {
        throw new ContractValidationError(
          "UNSUPPORTED_POLICY",
          "CodeBuddy policy profile is not registry-verified (candidate only)",
        );
      }
      // The public SDK exposes no spawn hook, PID or close, and its abort only
      // fires between messages, so it can never stand in for qualified
      // process-tree supervision.
      if (support.processTreeControl !== "verified") {
        throw new ContractValidationError(
          "UNSUPPORTED_CAPABILITY",
          "CodeBuddy production requires qualified process-tree supervision",
        );
      }

      return prepareCodeBuddyExecution(request, context, options);
    },
  };
}

/**
 * Host-internal production composition, like `prepareCodexExecution()`.
 *
 * It makes no qualification claim on its own: the registry gate belongs to
 * `createCodeBuddyBackend()`. It deliberately takes no SDK, query or capability
 * override; the only option is the layout anchor for the pinned dependency. The
 * capability check runs before path validation, the executable probe, the
 * fixed-module import and `query()`, so even a future registry-verified profile
 * stays rejected while a required control is missing.
 */
export async function prepareCodeBuddyExecution(
  input: AgentRunRequest,
  context: BackendContext,
  options: CodeBuddyBackendOptions = {},
): Promise<PreparedBackend> {
  context.signal.throwIfAborted();
  const request = parseAgentRunRequest(input);
  if (request.backend !== "codebuddy") {
    throw new ContractValidationError(
      "INVALID_INPUT",
      "CodeBuddy requires a CodeBuddy request",
    );
  }
  const platform = codeBuddyPlatform();

  // Fail closed before any setup: the public SDK cannot provide environment
  // isolation, bounded cancellation or process supervision. Three booleans are
  // checked, so a future partial qualification still rejects, and no request
  // shape has to be valid first.
  assertCodeBuddyProductionCapabilities();

  const candidate = getBackendCandidate("codebuddy");
  assertCodeBuddyInstallation(request, candidate.cliVersion);
  // Reject unsupported schema/MCP/argv/policy controls before path resolution.
  assertCodeBuddyRequestSupported(request, context);
  await validateRunRequest(request, context.host);
  context.signal.throwIfAborted();

  const sdkQuery = await loadFixedCodeBuddyQuery(options.sdkRoot);
  context.signal.throwIfAborted();

  // One-shot: a prepared backend starts at most one execution, so a repeated
  // call cannot duplicate cleanup, events or SDK session state.
  let started = false;
  const execute: PreparedBackend["execute"] = (emit) => {
    if (started) {
      throw new ContractValidationError(
        "INVALID_INPUT",
        "CodeBuddy prepared execution is one-shot",
      );
    }
    started = true;
    return executeCodeBuddy({ request, context, query: sdkQuery, emit });
  };

  return {
    descriptor: {
      id: "codebuddy",
      version: candidate.cliVersion,
      sdkPackage: candidate.sdkPackage,
      sdkVersion: candidate.sdkVersion,
      platform,
      architecture: process.arch,
      // Honest capability: not a claim that any control is enforced.
      capabilities: new Set([
        "sdk-managed-process",
        "no-public-close",
        "unbounded-abort",
        "ambient-env-merge",
      ]),
    },
    execute,
  };
}

function codeBuddyPlatform(): "linux" | "win32" {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "win32") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "CodeBuddy platform is not qualified",
    );
  }
  return platform;
}

/**
 * Resolves the fixed dependency inside the owning distribution package, then
 * imports that exact path. Only the `query` export is taken. No static import
 * of the optional package, no install, PATH search or fallback.
 */
async function loadFixedCodeBuddyQuery(
  sdkRoot: string | undefined,
): Promise<CodeBuddyQueryFn> {
  let resolved;
  try {
    resolved = resolveSdkModule("codebuddy", sdkRoot);
  } catch (error) {
    if (error instanceof SdkResolutionError) {
      throw new ContractValidationError(
        "UNSUPPORTED_CAPABILITY",
        "The pinned CodeBuddy SDK is not installed at the dependency layout",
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
      "The pinned CodeBuddy SDK module could not be loaded",
    );
  }
  const query =
    typeof loaded === "object" && loaded !== null
      ? (loaded as Partial<CodeBuddySdkModule>).query
      : undefined;
  if (typeof query !== "function") {
    throw new ContractValidationError(
      "UNSUPPORTED_CAPABILITY",
      "The pinned CodeBuddy SDK does not expose the fixed query() export",
    );
  }
  return query as CodeBuddyQueryFn;
}
