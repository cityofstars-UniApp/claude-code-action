import { isAbsolute, parse } from "node:path";
import { isTrustedHostContext, type TrustedHostContext } from "../contracts";

export class RuntimeEnvironmentError extends Error {
  readonly code = "INVALID_RUNTIME_ENVIRONMENT";

  constructor() {
    super("Runtime environment is not authorized by the host");
    this.name = "RuntimeEnvironmentError";
  }
}

export type RuntimeEnvironment = Readonly<Record<string, string>>;

export interface RuntimeEnvironmentOptions {
  readonly host: TrustedHostContext;
  /** Host-owned, per-run configuration directory; never the operator's home. */
  readonly configDir: string;
  /** Explicit host input only. No ambient process.env fallback. */
  readonly system?: Readonly<Record<string, string | undefined>>;
  /** Destination env name -> internal credential reference. */
  readonly credentialRefs?: Readonly<Record<string, string>>;
  readonly resolveCredential?: (ref: string) => string;
}

const SYSTEM_NAMES = new Map(
  [
    "PATH",
    "SystemRoot",
    "ComSpec",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
  ].map((name) => [name.toUpperCase(), name]),
);
const ENVIRONMENTS = new WeakSet<object>();

const CLAUDE_FIELDS = new Set([
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
  "ANTHROPIC_SCOPE",
  "ANTHROPIC_OIDC_AUDIENCE",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_CONFIG_DIR",
  "ANTHROPIC_PROFILE",
]);

/** Host-internal derivation, not an arbitrary environment rebranding channel. */
export function buildClaudeRuntimeEnvironment(
  source: RuntimeEnvironment,
  identity: Readonly<Record<string, string | undefined>> = {},
): RuntimeEnvironment {
  if (!isRuntimeEnvironment(source)) throw new RuntimeEnvironmentError();
  const env = { ...source };
  for (const [name, value] of Object.entries(identity)) {
    if (
      !CLAUDE_FIELDS.has(name) ||
      (value !== undefined && (!validValue(value) || /[\r\n]/.test(value)))
    )
      throw new RuntimeEnvironmentError();
    if (value !== undefined) env[name] = value;
  }
  env.TMPDIR = source.HOME!;
  env.TMP = source.HOME!;
  env.TEMP = source.HOME!;
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  env.CLAUDE_CODE_DISABLE_AGENT_VIEW = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  Object.freeze(env);
  ENVIRONMENTS.add(env);
  return env;
}

/** Only environments constructed here may cross the supervisor boundary. */
export function isRuntimeEnvironment(
  value: unknown,
): value is RuntimeEnvironment {
  return typeof value === "object" && value !== null && ENVIRONMENTS.has(value);
}

function validValue(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

function credentialName(name: string): boolean {
  // Grants cannot turn the credential channel into a runtime/config channel.
  return (
    /^[A-Z_][A-Z0-9_]*$/.test(name) &&
    /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIALS?|AUTH)(?:_|$)/.test(
      name,
    ) &&
    !/^(?:NODE_|BUN_|DENO_|NPM_|YARN_|PNPM_|PYTHON|RUBY|PERL|LD_|DYLD_|BASH_|ENV$)/.test(
      name,
    ) &&
    !/(?:^|_)(?:OPTIONS?|CONFIG|COMMAND|EXEC|SHELL|PRELOAD|PATH)(?:_|$)/.test(
      name,
    )
  );
}

/** Complete replacement env. Does not read personal configuration or ambient secrets. */
export function buildRuntimeEnvironment(
  options: RuntimeEnvironmentOptions,
): RuntimeEnvironment {
  try {
    if (
      !isTrustedHostContext(options.host) ||
      !validValue(options.configDir) ||
      !isAbsolute(options.configDir)
    )
      throw new RuntimeEnvironmentError();

    const env: Record<string, string> = Object.create(null);
    // Bun/Windows can synthesize the parent's PATH when it is absent. An
    // explicit empty value prevents this fallback without authorizing search.
    env.PATH = "";
    env.TEMP = options.configDir;
    env.TMP = options.configDir;
    env.TMPDIR = options.configDir;
    if (process.platform === "win32") {
      const root = parse(options.configDir).root;
      env.HOMEDRIVE = root.replace(/[\\/]$/, "");
      env.HOMEPATH = options.configDir.slice(env.HOMEDRIVE.length);
    }
    const seen = new Set<string>();
    for (const [name, value] of Object.entries(options.system ?? {})) {
      const upper = name.toUpperCase();
      const canonical = SYSTEM_NAMES.get(upper);
      // Unknown ambient names are stripped, including GitHub/OIDC/IDE tokens.
      if (canonical === undefined || value === undefined) continue;
      if (seen.has(upper) || !validValue(value))
        throw new RuntimeEnvironmentError();
      seen.add(upper);
      env[canonical] = value;
    }

    const refs = Object.entries(options.credentialRefs ?? {});
    // Authorize the entire mapping before asking the host for any secret value.
    for (const [name, ref] of refs) {
      if (
        !credentialName(name) ||
        typeof ref !== "string" ||
        !options.host.credentialGrants.get(ref)?.envNames.has(name) ||
        !options.resolveCredential
      )
        throw new RuntimeEnvironmentError();
    }
    for (const [name, ref] of refs) {
      const value = options.resolveCredential!(ref);
      if (!validValue(value) || value.length === 0)
        throw new RuntimeEnvironmentError();
      env[name] = value;
    }

    for (const name of [
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "XDG_CONFIG_HOME",
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
      "CODEBUDDY_CONFIG_DIR",
    ])
      env[name] = options.configDir;

    Object.freeze(env);
    ENVIRONMENTS.add(env);
    return env;
  } catch {
    // Host resolver failures may contain credentials. Never retain their cause.
    throw new RuntimeEnvironmentError();
  }
}
