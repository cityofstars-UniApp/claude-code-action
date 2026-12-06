import {
  accessSync,
  constants,
  lstatSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  spawn as spawnChild,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { settleWithin } from "./cleanup";
import {
  mountTargetDirectories,
  resolveMountPlan,
  type IsolatedCliMount,
  type MountPlan,
} from "./mount-plan";

const BWRAP_PATH = "/usr/bin/bwrap";
const TERMINATE_GRACE_MS = 250;
const KILL_WAIT_MS = 2_000;
const PROBE_TIMEOUT_MS = 5_000;
const WORKSPACE_GIT_MASK = "/dev/null";
const INVALID_OPTIONS = "Invalid isolated CLI options";
const UNAVAILABLE = "Isolated CLI controls are unavailable";
const PROBE_FAILED = "Isolated CLI runtime probe failed";

const REQUIRED_SYSTEM_DIRECTORIES = ["/usr", "/bin"] as const;
const OPTIONAL_SYSTEM_DIRECTORIES = [
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
] as const;
const OPTIONAL_SYSTEM_FILES = [
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/host.conf",
  "/etc/gai.conf",
  "/etc/passwd",
  "/etc/group",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/ssl/certs",
  "/etc/ssl/cert.pem",
  "/etc/ssl/openssl.cnf",
  "/etc/ca-certificates.conf",
  "/etc/pki/tls/certs",
  "/etc/pki/tls/cert.pem",
  "/etc/pki/tls/openssl.cnf",
  "/etc/pki/ca-trust/extracted",
  "/etc/crypto-policies",
  "/etc/localtime",
  "/etc/timezone",
] as const;

const FORBIDDEN_ENV_PREFIXES = [
  "GITHUB_",
  "GH_",
  "ACTIONS_",
  "RUNNER_",
  "INPUT_",
  "LD_",
  "DYLD_",
] as const;
const FORBIDDEN_ENV_NAMES = new Set([
  "BASH_ENV",
  "BUN_OPTIONS",
  "DOCKER_HOST",
  "ENV",
  "NODE_OPTIONS",
  "SSH_AGENT_PID",
  "SSH_AUTH_SOCK",
]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function probeScript(): string {
  return [
    "test -e /proc/1",
    'test -n "$(readlink /proc/self/ns/pid)"',
    'test "$(readlink /proc/self/ns/pid)" != "$1"',
    "test -r /proc/self/status",
    "test -c /dev/null",
    "test -d /tmp",
    "test -d /var/tmp",
    'test "${ISOLATED_CLI_PROBE_SECRET+x}" != x',
    'test "${GITHUB_TOKEN+x}" != x',
    'test "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}" != x',
  ].join(" && ");
}

interface SpawnIsolatedCliBaseOptions {
  readonly home: string;
  readonly runtimeDir: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Treat command as a JavaScript entry and run it with runtimeDir/bin/node. */
  readonly node?: true;
}

/** Backward-compatible single-workspace invocation. */
export interface SpawnIsolatedCliOptions extends SpawnIsolatedCliBaseOptions {
  readonly workspace: string;
  /** Optional stable path where the workspace is mounted inside the sandbox. */
  readonly workspaceTarget?: string;
  /** Sandbox cwd; may be workspaceTarget or a directory below it. */
  readonly cwdTarget?: string;
  readonly readOnly: boolean;
  readonly taskRoot?: never;
  readonly mounts?: never;
}

/** Task-scoped multi-mount invocation with per-entry permissions. */
export interface SpawnIsolatedCliMountOptions
  extends SpawnIsolatedCliBaseOptions {
  readonly taskRoot: string;
  readonly mounts: readonly IsolatedCliMount[];
  /** Must exactly match one of the mount targets. */
  readonly cwdTarget: string;
  readonly workspace?: never;
  readonly workspaceTarget?: never;
  readonly readOnly?: never;
}

export type SpawnIsolatedCliInvocationOptions =
  | SpawnIsolatedCliOptions
  | SpawnIsolatedCliMountOptions;

export interface IsolatedCliProcess {
  readonly process: ChildProcessWithoutNullStreams;
  readonly exited: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>;
  readonly terminate: () => Promise<void>;
}

interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface InspectedOptions {
  readonly hostCwd: string;
  readonly mountPlan: MountPlan;
  readonly home: string;
  readonly runtimeDir: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly node: boolean;
}

function invalidOptions(): Error {
  return new Error(INVALID_OPTIONS);
}

function unavailable(): Error {
  return new Error(UNAVAILABLE);
}

function assertBwrapAvailable(): void {
  if (process.platform !== "linux") throw unavailable();
  try {
    if (!statSync(BWRAP_PATH).isFile()) throw new Error();
    accessSync(BWRAP_PATH, constants.X_OK);
  } catch {
    throw unavailable();
  }
}

function canonicalDirectory(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !isAbsolute(value)
  )
    throw invalidOptions();
  const normalized = resolve(value);
  try {
    const canonical = realpathSync(normalized);
    if (canonical !== normalized || !statSync(canonical).isDirectory())
      throw new Error();
    return canonical;
  } catch {
    throw invalidOptions();
  }
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function overlaps(left: string, right: string): boolean {
  return left === right || isWithin(left, right) || isWithin(right, left);
}

function canonicalHostPath(value: string | undefined): string | undefined {
  if (!value || value.includes("\0") || !isAbsolute(value)) return undefined;
  try {
    return realpathSync(value);
  } catch {
    return undefined;
  }
}

function hostProtectedPath(name: string): string | undefined {
  return canonicalHostPath(process.env[name]);
}

function hostProtectedPaths(): string[] {
  return [
    hostProtectedPath("HOME"),
    hostProtectedPath("RUNNER_TEMP"),
    hostProtectedPath("TMPDIR"),
    hostProtectedPath("TMP"),
    hostProtectedPath("TEMP"),
    canonicalHostPath(tmpdir()),
    canonicalHostPath("/home"),
    canonicalHostPath("/root"),
    canonicalHostPath("/var"),
    canonicalHostPath("/var/tmp"),
  ].filter((path): path is string => path !== undefined);
}

const SYSTEM_READ_ONLY_ROOTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/boot",
] as const;

function assertNotHostControlPath(candidate: string): void {
  if (candidate === resolve("/")) throw invalidOptions();
  for (const root of SYSTEM_READ_ONLY_ROOTS) {
    const canonical = canonicalHostPath(root);
    if (
      canonical &&
      (candidate === canonical || isWithin(canonical, candidate))
    )
      throw invalidOptions();
  }
  for (const protectedPath of hostProtectedPaths()) {
    if (
      protectedPath &&
      (candidate === protectedPath || isWithin(candidate, protectedPath))
    )
      throw invalidOptions();
  }
}

function normalizedSandboxPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !isAbsolute(value)
  ) {
    throw invalidOptions();
  }
  const normalized = resolve(value);
  if (normalized === resolve("/")) throw invalidOptions();
  return normalized;
}

function inspectOptions(value: unknown): InspectedOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw invalidOptions();
  const options = value as Partial<SpawnIsolatedCliInvocationOptions>;
  if (
    (options.readOnly !== undefined && typeof options.readOnly !== "boolean") ||
    (options.node !== undefined && options.node !== true) ||
    !Array.isArray(options.args) ||
    options.args.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
    typeof options.env !== "object" ||
    options.env === null ||
    Array.isArray(options.env)
  )
    throw invalidOptions();

  const usesMounts = options.mounts !== undefined;
  const usesLegacyWorkspace = options.workspace !== undefined;
  if (usesMounts === usesLegacyWorkspace) throw invalidOptions();

  let hostCwd: string;
  let mountPlan: MountPlan;
  if (usesMounts) {
    if (
      typeof options.taskRoot !== "string" ||
      typeof options.cwdTarget !== "string" ||
      options.workspaceTarget !== undefined ||
      options.readOnly !== undefined
    ) {
      throw invalidOptions();
    }
    try {
      mountPlan = resolveMountPlan(
        {
          taskRoot: options.taskRoot,
          mounts: options.mounts as readonly IsolatedCliMount[],
          cwdTarget: options.cwdTarget,
        },
        {
          protectedPaths: [...SYSTEM_READ_ONLY_ROOTS, ...hostProtectedPaths()],
        },
      );
    } catch {
      throw invalidOptions();
    }
    hostCwd = mountPlan.taskRoot;
  } else {
    if (
      typeof options.readOnly !== "boolean" ||
      options.taskRoot !== undefined ||
      options.mounts !== undefined
    ) {
      throw invalidOptions();
    }
    const workspace = canonicalDirectory(options.workspace);
    const workspaceTarget =
      options.workspaceTarget === undefined
        ? workspace
        : normalizedSandboxPath(options.workspaceTarget);
    const cwdTarget =
      options.cwdTarget === undefined
        ? workspaceTarget
        : normalizedSandboxPath(options.cwdTarget);
    if (
      cwdTarget !== workspaceTarget &&
      !isWithin(workspaceTarget, cwdTarget)
    ) {
      throw invalidOptions();
    }
    assertNotHostControlPath(workspace);
    mountPlan = Object.freeze({
      taskRoot: workspace,
      mounts: Object.freeze([
        Object.freeze({
          scope: "head" as const,
          source: workspace,
          target: workspaceTarget,
          readOnly: options.readOnly,
        }),
      ]),
      cwdTarget,
    });
    hostCwd = workspace;
  }

  const home = canonicalDirectory(options.home);
  const runtimeDir = canonicalDirectory(options.runtimeDir);
  if (
    usesMounts &&
    (!isWithin(mountPlan.taskRoot, home) ||
      !isWithin(mountPlan.taskRoot, runtimeDir))
  ) {
    throw invalidOptions();
  }
  for (const mount of mountPlan.mounts) {
    if (overlaps(mount.source, home) || overlaps(mount.source, runtimeDir)) {
      throw invalidOptions();
    }
  }
  if (overlaps(home, runtimeDir)) throw invalidOptions();
  assertNotHostControlPath(home);
  assertNotHostControlPath(runtimeDir);

  if (
    typeof options.command !== "string" ||
    options.command.length === 0 ||
    options.command.includes("\0") ||
    !isAbsolute(options.command)
  )
    throw invalidOptions();

  let command: string;
  let runtimeCommand: string;
  try {
    command = realpathSync(resolve(options.command));
    runtimeCommand = join(runtimeDir, relative(runtimeDir, command));
    if (
      command !== runtimeCommand ||
      !isWithin(runtimeDir, command) ||
      !statSync(command).isFile()
    )
      throw new Error();
  } catch {
    throw invalidOptions();
  }

  if (options.node === true) {
    const node = join(runtimeDir, "bin", "node");
    try {
      if (!isWithin(runtimeDir, realpathSync(node))) throw new Error();
      accessSync(node, constants.X_OK);
      if (!statSync(node).isFile()) throw new Error();
      accessSync(command, constants.R_OK);
    } catch {
      throw invalidOptions();
    }
  } else {
    try {
      accessSync(command, constants.X_OK);
    } catch {
      throw invalidOptions();
    }
  }

  const env: Record<string, string> = Object.create(null);
  for (const [name, envValue] of Object.entries(options.env)) {
    if (
      !ENV_NAME.test(name) ||
      typeof envValue !== "string" ||
      envValue.includes("\0")
    )
      throw invalidOptions();
    env[name] = envValue;
  }

  return Object.freeze({
    hostCwd,
    mountPlan,
    home,
    runtimeDir,
    command,
    args: Object.freeze([...options.args]),
    env: Object.freeze(env),
    node: options.node === true,
  });
}

function systemMountArgs(): string[] {
  const args: string[] = [];
  for (const source of REQUIRED_SYSTEM_DIRECTORIES) {
    try {
      if (!statSync(source).isDirectory()) throw new Error();
    } catch {
      throw unavailable();
    }
    args.push("--ro-bind", source, source);
  }
  for (const source of OPTIONAL_SYSTEM_DIRECTORIES) {
    try {
      if (statSync(source).isDirectory())
        args.push("--ro-bind", source, source);
    } catch {
      // Optional compatibility paths vary across Linux distributions.
    }
  }
  for (const source of OPTIONAL_SYSTEM_FILES) {
    try {
      statSync(source);
      args.push("--ro-bind", source, source);
    } catch {
      // The resolver and certificate stores are deliberately minimal.
    }
  }
  return args;
}

function filteredEnv(options: InspectedOptions): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(options.env)) {
    const upper = name.toUpperCase();
    if (
      FORBIDDEN_ENV_NAMES.has(upper) ||
      FORBIDDEN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
    )
      continue;
    env[name] = value;
  }
  env.HOME = options.home;
  env.TMPDIR = "/tmp";
  env.TMP = "/tmp";
  env.TEMP = "/tmp";
  env.PWD = options.mountPlan.cwdTarget;
  env.PATH = [
    join(options.runtimeDir, "bin"),
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
  ].join(":");
  return env;
}

function mountBindArgs(plan: MountPlan): string[] {
  const args: string[] = [];
  for (const directory of mountTargetDirectories(plan))
    args.push("--dir", directory);

  for (const mount of plan.mounts) {
    args.push(
      mount.readOnly ? "--ro-bind" : "--bind",
      mount.source,
      mount.target,
    );
    const gitPath = join(mount.source, ".git");
    const targetGitPath = join(mount.target, ".git");
    try {
      const stat = lstatSync(gitPath);
      if (stat.isSymbolicLink()) throw invalidOptions();
      if (stat.isDirectory()) args.push("--tmpfs", targetGitPath);
      else if (stat.isFile())
        args.push("--ro-bind", WORKSPACE_GIT_MASK, targetGitPath);
      else throw invalidOptions();
    } catch (error) {
      if (error instanceof Error && error.message === INVALID_OPTIONS)
        throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw invalidOptions();
    }
  }
  return args;
}

function childArgs(options: InspectedOptions): string[] {
  const args = [
    "--die-with-parent",
    "--unshare-pid",
    ...systemMountArgs(),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/var/tmp",
    "--tmpfs",
    "/dev/shm",
    ...mountBindArgs(options.mountPlan),
    "--ro-bind",
    options.runtimeDir,
    options.runtimeDir,
    "--bind",
    options.home,
    options.home,
  ];
  args.push(
    "--chdir",
    options.mountPlan.cwdTarget,
    "--",
    options.node ? join(options.runtimeDir, "bin", "node") : options.command,
  );
  if (options.node) args.push(options.command);
  args.push(...options.args);
  return args;
}

function observeExit(child: ChildProcess): Promise<Exit> {
  return new Promise((resolveExit) => {
    let settled = false;
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      if (settled) return;
      settled = true;
      child.off("exit", onExit);
      child.off("error", onError);
      child.off("close", onClose);
      resolveExit({ code, signal });
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(code, signal);
    const onError = () => {
      if (child.pid === undefined) finish(null, null);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(code, signal);
    child.once("exit", onExit);
    child.once("error", onError);
    child.once("close", onClose);
  });
}

async function terminateChild(
  child: ChildProcess,
  exited: Promise<Exit>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // The bounded wait below reports a process that remains observable.
  }
  if (await settleWithin(exited, TERMINATE_GRACE_MS)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // Report only the fixed diagnostic if the child still cannot be reaped.
  }
  if (!(await settleWithin(exited, KILL_WAIT_MS)))
    throw new Error("Isolated CLI process did not terminate");
}

/**
 * Verifies the host bwrap controls without reading ambient process.env or
 * resolving caller credentials. Run this before credential acquisition.
 */
export async function probeIsolatedCli(): Promise<void> {
  try {
    assertBwrapAvailable();
    const hostPidNamespace = readlinkSync("/proc/self/ns/pid");
    if (!/^pid:\[[0-9]+\]$/.test(hostPidNamespace)) throw new Error();
    const child = spawnChild(
      BWRAP_PATH,
      [
        "--die-with-parent",
        "--unshare-pid",
        "--clearenv",
        ...systemMountArgs(),
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--tmpfs",
        "/var/tmp",
        "--tmpfs",
        "/dev/shm",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--chdir",
        "/tmp",
        "--",
        "/bin/sh",
        "-c",
        probeScript(),
        "isolated-cli-probe",
        hostPidNamespace,
      ],
      {
        // A fixed marker proves --clearenv without exposing host state.
        env: { ISOLATED_CLI_PROBE_SECRET: "must-be-cleared" },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    child.stderr.on("error", () => {});
    child.stderr.resume();
    const exited = observeExit(child);
    if (!(await settleWithin(exited, PROBE_TIMEOUT_MS))) {
      await terminateChild(child, exited);
      throw new Error();
    }
    const result = await exited;
    if (result.code !== 0) throw new Error();
  } catch {
    throw new Error(PROBE_FAILED);
  }
}

/**
 * Starts the staged CLI behind bwrap. Call probeIsolatedCli() before exposing
 * any credentials to this process.
 */
export function spawnIsolatedCli(
  options: SpawnIsolatedCliInvocationOptions,
): IsolatedCliProcess {
  try {
    assertBwrapAvailable();
  } catch {
    throw unavailable();
  }

  const inspected = inspectOptions(options);
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnChild(BWRAP_PATH, childArgs(inspected), {
      cwd: inspected.hostCwd,
      // An explicit replacement env keeps ambient credentials out of bwrap
      // without placing secret values on bwrap command line.
      env: filteredEnv(inspected),
      stdio: "pipe",
    });
  } catch {
    throw unavailable();
  }
  const exited = observeExit(child);
  let termination: Promise<void> | undefined;
  return {
    process: child,
    exited,
    terminate() {
      if (!termination) termination = terminateChild(child, exited);
      return termination;
    },
  };
}
