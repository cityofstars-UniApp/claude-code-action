import { realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  dirname as posixDirname,
  isAbsolute as isPosixAbsolute,
  resolve as resolvePosix,
} from "node:path/posix";
import {
  RESULT_IPC_DIRECTORY_NAME,
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
} from "./result-ipc-contract";

const INVALID_MOUNT_PLAN = "Invalid isolated CLI mount plan";
const SANDBOX_MOUNT_ROOT = "/agent";
const MOUNT_SCOPES = [
  "head",
  "base",
  "review",
  "worktree",
  RESULT_IPC_SCOPE,
] as const;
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

export type IsolatedCliMountScope = (typeof MOUNT_SCOPES)[number];

export interface IsolatedCliMount {
  readonly scope: IsolatedCliMountScope;
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

export interface ResolveMountPlanInput {
  readonly taskRoot: string;
  readonly mounts: readonly IsolatedCliMount[];
  readonly cwdTarget: string;
}

export interface ResolveMountPlanOptions {
  /** Override only for deterministic tests; production defaults to host controls. */
  readonly protectedPaths?: readonly string[];
}

export interface ResolvedMount {
  readonly scope: IsolatedCliMountScope;
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

export interface MountPlan {
  readonly taskRoot: string;
  readonly mounts: readonly ResolvedMount[];
  readonly cwdTarget: string;
}

function invalidMountPlan(): never {
  throw new Error(INVALID_MOUNT_PLAN);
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

function canonicalDirectory(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !isAbsolute(value)
  ) {
    return invalidMountPlan();
  }

  const normalized = resolve(value);
  try {
    const canonical = realpathSync(normalized);
    if (canonical !== normalized || !statSync(canonical).isDirectory())
      throw new Error();
    return canonical;
  } catch {
    return invalidMountPlan();
  }
}

function canonicalExistingPath(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !isAbsolute(value)
  ) {
    return undefined;
  }
  try {
    return realpathSync(value);
  } catch {
    return undefined;
  }
}

function defaultProtectedPaths(): readonly string[] {
  return [
    ...SYSTEM_READ_ONLY_ROOTS,
    process.env.HOME,
    process.env.RUNNER_TEMP,
    process.env.TMPDIR,
    process.env.TMP,
    process.env.TEMP,
    tmpdir(),
    "/home",
    "/root",
    "/var",
    "/var/tmp",
  ].filter((path): path is string => path !== undefined);
}

function assertNotProtected(
  candidate: string,
  protectedPaths: readonly string[],
): void {
  for (const value of protectedPaths) {
    const protectedPath = canonicalExistingPath(value);
    if (
      protectedPath &&
      (candidate === protectedPath || isWithin(candidate, protectedPath))
    ) {
      invalidMountPlan();
    }
  }
}

function normalizedSandboxTarget(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\\") ||
    !isPosixAbsolute(value)
  ) {
    return invalidMountPlan();
  }

  const normalized = resolvePosix(value);
  if (
    normalized !== value ||
    (normalized !== SANDBOX_MOUNT_ROOT &&
      !normalized.startsWith(`${SANDBOX_MOUNT_ROOT}/`)) ||
    normalized === SANDBOX_MOUNT_ROOT
  ) {
    return invalidMountPlan();
  }
  return normalized;
}

function isScope(value: unknown): value is IsolatedCliMountScope {
  return (
    typeof value === "string" && MOUNT_SCOPES.some((scope) => scope === value)
  );
}

/**
 * Validates task-scoped mount entries and returns an immutable plan. Sources
 * must be canonical directories strictly below taskRoot. Targets are virtual
 * Linux paths below /agent, and cwdTarget must exactly match one of them. The
 * result IPC mount is restricted to taskRoot/ipc -> /agent/ipc. A worktree may
 * be combined only with the single auxiliary IPC mount.
 */
export function resolveMountPlan(
  input: ResolveMountPlanInput,
  options: ResolveMountPlanOptions = {},
): MountPlan {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalidMountPlan();
  }

  const taskRoot = canonicalDirectory(input.taskRoot);
  if (taskRoot === resolve("/")) invalidMountPlan();

  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    return invalidMountPlan();
  }
  const protectedPaths = options.protectedPaths ?? defaultProtectedPaths();
  if (
    !Array.isArray(protectedPaths) ||
    protectedPaths.some((path) => typeof path !== "string")
  ) {
    return invalidMountPlan();
  }
  assertNotProtected(taskRoot, protectedPaths);

  if (!Array.isArray(input.mounts) || input.mounts.length === 0)
    return invalidMountPlan();

  const sources: string[] = [];
  const targets: string[] = [];
  const scopes = new Set<IsolatedCliMountScope>();
  const mounts: ResolvedMount[] = [];

  for (const rawMount of input.mounts) {
    if (
      typeof rawMount !== "object" ||
      rawMount === null ||
      Array.isArray(rawMount) ||
      !isScope(rawMount.scope) ||
      typeof rawMount.readOnly !== "boolean"
    ) {
      invalidMountPlan();
    }

    if (scopes.has(rawMount.scope)) invalidMountPlan();
    scopes.add(rawMount.scope);

    const expectedReadOnly = rawMount.scope !== "worktree";
    if (rawMount.readOnly !== expectedReadOnly) invalidMountPlan();

    const source = canonicalDirectory(rawMount.source);
    if (!isWithin(taskRoot, source)) invalidMountPlan();
    assertNotProtected(source, protectedPaths);
    if (sources.some((existing) => overlaps(existing, source)))
      invalidMountPlan();
    sources.push(source);

    const target = normalizedSandboxTarget(rawMount.target);
    if (targets.some((existing) => overlaps(existing, target)))
      invalidMountPlan();
    targets.push(target);

    mounts.push(
      Object.freeze({
        scope: rawMount.scope,
        source,
        target,
        readOnly: rawMount.readOnly,
      }),
    );
  }

  if (scopes.has("worktree")) {
    if (scopes.has("head")) invalidMountPlan();
    if (
      mounts.some(
        (mount) =>
          mount.scope !== "worktree" && mount.scope !== RESULT_IPC_SCOPE,
      )
    ) {
      invalidMountPlan();
    }
  } else if (!scopes.has("head")) {
    invalidMountPlan();
  }

  const ipcMount = mounts.find((mount) => mount.scope === RESULT_IPC_SCOPE);
  if (
    ipcMount !== undefined &&
    (ipcMount.source !== join(taskRoot, RESULT_IPC_DIRECTORY_NAME) ||
      ipcMount.target !== RESULT_IPC_MOUNT_TARGET)
  ) {
    invalidMountPlan();
  }

  const cwdTarget = normalizedSandboxTarget(input.cwdTarget);
  if (!targets.includes(cwdTarget) || cwdTarget === RESULT_IPC_MOUNT_TARGET)
    invalidMountPlan();

  return Object.freeze({
    taskRoot,
    mounts: Object.freeze(mounts),
    cwdTarget,
  });
}

/** Returns the target paths whose virtual parent directories must be created. */
export function mountTargetDirectories(plan: MountPlan): readonly string[] {
  const directories = new Set<string>();
  for (const mount of plan.mounts) {
    let current = posixDirname(mount.target);
    while (current.startsWith(`${SANDBOX_MOUNT_ROOT}/`)) {
      directories.add(current);
      current = posixDirname(current);
    }
    directories.add(SANDBOX_MOUNT_ROOT);
    directories.add(mount.target);
  }

  return Object.freeze(
    [...directories].sort((left, right) => {
      const depthDifference = left.split("/").length - right.split("/").length;
      return depthDifference === 0
        ? left.localeCompare(right)
        : depthDifference;
    }),
  );
}
