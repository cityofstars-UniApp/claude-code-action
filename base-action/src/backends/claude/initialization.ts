import { join } from "node:path";
import { ContractValidationError, type BackendContext } from "../../contracts";
import {
  buildRuntimeEnvironment,
  buildClaudeRuntimeEnvironment,
} from "../../runtime/environment";
import { installPlugins } from "../../install-plugins";
import { validateEnvironmentVariables } from "../../validate-env";
import { setupWorkloadIdentity } from "../../workload-identity";
import { isClaudeInitializationSource } from "./execution";

export interface ClaudeInitializationContext {
  readonly runDir: string;
  readonly configDir: string;
  readonly executablePath?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly context: BackendContext;
}

/** Host-internal preparation only, never a request/backendOptions callback. */
export type ClaudeInitializer = (
  input: ClaudeInitializationContext,
) => Promise<ClaudeInitializedEnvironment | void>;

export type ClaudeInitializedEnvironment = Readonly<
  Record<string, string | undefined>
>;
const INITIALIZED_ENVIRONMENTS = new WeakMap<
  object,
  ClaudeInitializationContext
>();

/** Only this controlled initializer may supply a replacement environment. */
export function isClaudeInitializedEnvironment(
  value: unknown,
  input: ClaudeInitializationContext,
): value is ClaudeInitializedEnvironment {
  if (typeof value !== "object" || value === null) return false;
  const source = INITIALIZED_ENVIRONMENTS.get(value);
  return (
    source !== undefined &&
    source.context === input.context &&
    source.runDir === input.runDir &&
    source.configDir === input.configDir &&
    source.env === input.env &&
    source.signal === input.signal &&
    source.executablePath === input.executablePath
  );
}

export interface ClaudeInitializationOptions {
  /** Explicit system allowlist, filtered by buildRuntimeEnvironment. */
  readonly system?: Readonly<Record<string, string | undefined>>;
  /** Only direct Anthropic API key/OAuth credentials are supported here. */
  readonly credentialRefs?: Readonly<Record<string, string>>;
  readonly resolveCredential?: (ref: string) => string;
  /** Explicit federation metadata only; no ambient authentication fallback. */
  readonly federation?: Readonly<{
    ruleId: string;
    organizationId: string;
    serviceAccountId?: string;
    workspaceId?: string;
    scope?: string;
    audience?: string;
  }>;
  /** Issuer credentials stay private to WIF, including background refresh. */
  readonly oidc?: Readonly<{ url: string; token: string }>;
  /** Settings are deliberately unsupported until a safe subset is qualified. */
  readonly settings?: string;
  readonly marketplaces?: string;
  readonly plugins?: string;
  /** Required even for an empty plugin list: no implicit process spawn. */
  readonly execute: (input: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly cwd: string;
    readonly signal: AbortSignal;
  }) => Promise<void>;
}

function reject(): never {
  throw new ContractValidationError(
    "UNSUPPORTED_POLICY",
    "Claude internal initialization configuration is unsupported",
  );
}

/** Offline-testable composition; does not qualify the production backend. */
export function createClaudeInitializer(
  options: ClaudeInitializationOptions,
): ClaudeInitializer {
  return async (input) => {
    const { signal, context, configDir, runDir } = input;
    signal.throwIfAborted();
    if (!isClaudeInitializationSource(input)) reject();
    // Do not read settings files, print settings, or call the legacy home writer
    // (which deliberately enables all project MCP servers for legacy callers).
    if (options.settings !== undefined || typeof options.execute !== "function")
      reject();
    if (
      Object.keys(options.credentialRefs ?? {}).some(
        (name) =>
          name !== "ANTHROPIC_API_KEY" && name !== "CLAUDE_CODE_OAUTH_TOKEN",
      )
    )
      reject();
    const runtime = buildRuntimeEnvironment({
      host: context.host,
      configDir,
      system: options.system,
      credentialRefs: options.credentialRefs,
      resolveCredential: options.resolveCredential,
    });
    // Rebuild from authorized inputs; never merge callback-supplied auth/config.
    const childEnv: NodeJS.ProcessEnv = {
      ...buildClaudeRuntimeEnvironment(runtime),
    };
    const federation = options.federation;
    if (federation !== undefined) {
      const fields = {
        ANTHROPIC_FEDERATION_RULE_ID: federation.ruleId,
        ANTHROPIC_ORGANIZATION_ID: federation.organizationId,
        ANTHROPIC_SERVICE_ACCOUNT_ID: federation.serviceAccountId,
        ANTHROPIC_WORKSPACE_ID: federation.workspaceId,
        ANTHROPIC_SCOPE: federation.scope,
        ANTHROPIC_OIDC_AUDIENCE: federation.audience,
      };
      if (!federation.ruleId?.trim() || !federation.organizationId?.trim())
        reject();
      for (const [name, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        if (typeof value !== "string" || /[\u0000\r\n]/.test(value)) reject();
        childEnv[name] = value;
      }
    }
    validateEnvironmentVariables(childEnv);
    signal.throwIfAborted();
    // Keep issuer URL/token in a private mutable environment: WIF refresh needs
    // them, but plugin/query processes must never receive either name.
    const identityEnv: NodeJS.ProcessEnv = { ...childEnv };
    if (options.oidc !== undefined) {
      identityEnv.ACTIONS_ID_TOKEN_REQUEST_URL = options.oidc.url;
      identityEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN = options.oidc.token;
    }
    await setupWorkloadIdentity({
      env: identityEnv,
      tokenDir: join(runDir, "claude-workload-identity"),
      signal,
      strictCleanup: true,
      deferFileCleanupOnAbort: true,
      registerCleanup: (stop) =>
        context.registerCleanup(stop, { critical: true, timeoutMs: 1000 }),
    });
    signal.throwIfAborted();
    for (const name of [
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_CONFIG_DIR",
      "ANTHROPIC_PROFILE",
    ]) {
      if (identityEnv[name] !== undefined) childEnv[name] = identityEnv[name];
    }
    // One branded immutable snapshot is shared by plugins and query; arbitrary
    // callbacks cannot use their return value to override isolation or auth.
    const identity = Object.fromEntries(
      Object.entries(childEnv).filter(
        ([name]) =>
          name.startsWith("ANTHROPIC_") && name !== "ANTHROPIC_API_KEY",
      ),
    );
    const initializedEnv = buildClaudeRuntimeEnvironment(runtime, identity);
    INITIALIZED_ENVIRONMENTS.set(initializedEnv, Object.freeze({ ...input }));
    const hasPlugins = Boolean(
      options.marketplaces?.trim() || options.plugins?.trim(),
    );
    if (hasPlugins && !input.executablePath) reject();
    await installPlugins(
      options.marketplaces,
      options.plugins,
      input.executablePath ?? "unused-no-plugins",
      {
        signal,
        execute: async (executable, args) => {
          signal.throwIfAborted();
          await options.execute({
            executable,
            args,
            env: initializedEnv,
            cwd: configDir,
            signal,
          });
          signal.throwIfAborted();
        },
      },
    );
    signal.throwIfAborted();
    return initializedEnv;
  };
}
