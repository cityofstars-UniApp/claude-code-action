import { realpathSync, statSync } from "node:fs";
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
import { CONTEXT_MOUNT_SCOPE, CONTEXT_MOUNT_TARGET } from "./context-mount";
import {
  isProtectedMountPath,
  mountProtectedPaths,
} from "./protected-path-policy";

const INVALID_MOUNT_PLAN = "Invalid isolated CLI mount plan";
const SANDBOX_MOUNT_ROOT = "/agent";
const MOUNT_SCOPES = [
  "head",
  "base",
  "review",
  "worktree",
  "dependency-tools",
  CONTEXT_MOUNT_SCOPE,
  RESULT_IPC_SCOPE,
] as const;
export type IsolatedCliMountScope = (typeof MOUNT_SCOPES)[number];
export type IsolatedCliMountKind = "directory" | "file";

export interface IsolatedCliMount {
  readonly scope: IsolatedCliMountScope;
  /** Defaults to directory for backward compatibility. */
  readonly kind?: IsolatedCliMountKind;
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

export interface ResolveMountPlanInput {
  readonly taskRoot: string;
  readonly mounts: readonly IsolatedCliMount[];
  readonly cwdTarget: string;
  /** Fixed, host-owned read-only roots outside the per-stage task root. */
  readonly sharedRoots?: readonly string[];
}

export interface ResolveMountPlanOptions {
  /** Override only for deterministic tests; production defaults to host controls. */
  readonly protectedPaths?: readonly string[];
}

export interface ResolvedMount {
  readonly scope: IsolatedCliMountScope;
  readonly kind: IsolatedCliMountKind;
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

function canonicalFile(value: unknown): string {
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
    if (canonical !== normalized || !statSync(canonical).isFile())
      throw new Error();
    return canonical;
  } catch {
    return invalidMountPlan();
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
 * be combined with read-only context and result IPC mounts.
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

  const rawSharedRoots = input.sharedRoots ?? [];
  if (
    !Array.isArray(rawSharedRoots) ||
    rawSharedRoots.length > 8 ||
    rawSharedRoots.some((path) => typeof path !== "string")
  ) {
    invalidMountPlan();
  }
  const sharedRoots = rawSharedRoots.map((path) => canonicalDirectory(path));

  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    return invalidMountPlan();
  }
  const protectedPaths = options.protectedPaths ?? mountProtectedPaths();
  if (
    !Array.isArray(protectedPaths) ||
    protectedPaths.some((path) => typeof path !== "string")
  ) {
    return invalidMountPlan();
  }
  if (isProtectedMountPath(taskRoot, protectedPaths)) invalidMountPlan();
  if (
    new Set(sharedRoots).size !== sharedRoots.length ||
    sharedRoots.some(
      (root) =>
        overlaps(root, taskRoot) || isProtectedMountPath(root, protectedPaths),
    )
  ) {
    invalidMountPlan();
  }

  if (!Array.isArray(input.mounts) || input.mounts.length === 0)
    return invalidMountPlan();

  const sources: string[] = [];
  const targets: string[] = [];
  const scopes = new Map<IsolatedCliMountScope, IsolatedCliMountKind>();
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

    const kind = rawMount.kind ?? "directory";
    if (kind !== "directory" && kind !== "file") invalidMountPlan();
    const existingKind = scopes.get(rawMount.scope);
    if (existingKind !== undefined) {
      if (
        rawMount.scope !== CONTEXT_MOUNT_SCOPE ||
        existingKind !== "file" ||
        kind !== "file"
      ) {
        invalidMountPlan();
      }
    } else {
      scopes.set(rawMount.scope, kind);
    }

    const expectedReadOnly = rawMount.scope !== "worktree";
    if (rawMount.readOnly !== expectedReadOnly) invalidMountPlan();

    const source =
      kind === "file"
        ? canonicalFile(rawMount.source)
        : canonicalDirectory(rawMount.source);
    const inTaskRoot = isWithin(taskRoot, source);
    const inSharedRoot = sharedRoots.some(
      (root) => source === root || isWithin(root, source),
    );
    if (!inTaskRoot && !inSharedRoot) invalidMountPlan();
    if (rawMount.scope === "worktree" && (!inTaskRoot || kind !== "directory"))
      invalidMountPlan();
    if (isProtectedMountPath(source, protectedPaths)) invalidMountPlan();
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
        kind,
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
          mount.scope !== "worktree" &&
          mount.scope !== "dependency-tools" &&
          mount.scope !== RESULT_IPC_SCOPE &&
          mount.scope !== CONTEXT_MOUNT_SCOPE,
      )
    ) {
      invalidMountPlan();
    }
  } else if (!scopes.has("head")) {
    invalidMountPlan();
  }

  const dependencyTools = mounts.find(
    ({ scope }) => scope === "dependency-tools",
  );
  if (
    dependencyTools !== undefined &&
    (!scopes.has("worktree") ||
      dependencyTools.kind !== "directory" ||
      dependencyTools.source !== join(taskRoot, "dependency-tools") ||
      dependencyTools.target !== "/agent/dependency-tools")
  )
    invalidMountPlan();

  const ipcMount = mounts.find((mount) => mount.scope === RESULT_IPC_SCOPE);
  if (
    ipcMount !== undefined &&
    (ipcMount.source !== join(taskRoot, RESULT_IPC_DIRECTORY_NAME) ||
      ipcMount.target !== RESULT_IPC_MOUNT_TARGET)
  ) {
    invalidMountPlan();
  }

  const cwdTarget = normalizedSandboxTarget(input.cwdTarget);
  if (
    !targets.includes(cwdTarget) ||
    cwdTarget === RESULT_IPC_MOUNT_TARGET ||
    cwdTarget === CONTEXT_MOUNT_TARGET
  )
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
    let current =
      mount.kind === "file" ? posixDirname(mount.target) : mount.target;
    while (current.startsWith(`${SANDBOX_MOUNT_ROOT}/`)) {
      directories.add(current);
      current = posixDirname(current);
    }
    directories.add(SANDBOX_MOUNT_ROOT);
    if (mount.kind === "directory") directories.add(mount.target);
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
