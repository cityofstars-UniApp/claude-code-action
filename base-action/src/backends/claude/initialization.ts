import { ContractValidationError, type BackendContext } from "../../contracts";
import {
  buildRuntimeEnvironment,
  buildClaudeRuntimeEnvironment,
} from "../../runtime/environment";
import { installPlugins } from "../../install-plugins";
import { validateEnvironmentVariables } from "../../validate-env";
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
    const { signal, context, configDir } = input;
    signal.throwIfAborted();
    if (!isClaudeInitializationSource(input)) reject();
    // Do not read settings files, print settings, or call the legacy home writer
    // (which deliberately enables all project MCP servers for legacy callers).
    if (options.settings !== undefined || typeof options.execute !== "function")
      reject();
    if (
      Object.keys(options.credentialRefs ?? {}).some(
        (name) =>
          name !== "CLAUDE_MAIN_API_KEY" && name !== "CLAUDE_SUBAGENT_API_KEY",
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
    const initializedEnv = buildClaudeRuntimeEnvironment(runtime);
    validateEnvironmentVariables(initializedEnv);
    signal.throwIfAborted();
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
