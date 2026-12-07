import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const SYSTEM_READ_ONLY_ROOTS = Object.freeze([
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
] as const);

export const HOST_PROTECTED_PATH_ENV_NAMES = Object.freeze([
  "HOME",
  "RUNNER_TEMP",
  "TMPDIR",
  "TMP",
  "TEMP",
] as const);

export const FIXED_HOST_PROTECTED_PATHS = Object.freeze([
  "/home",
  "/root",
  "/var",
  "/var/tmp",
] as const);

export interface ProtectedPathPolicy {
  readonly systemReadOnlyRoots: readonly string[];
  readonly hostProtectedPaths: readonly string[];
}

function isWithin(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
  );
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

function canonicalExistingPaths(values: readonly unknown[]): readonly string[] {
  return Object.freeze(
    values
      .map(canonicalExistingPath)
      .filter((path): path is string => path !== undefined),
  );
}

/**
 * Captures the host's protected-path policy. Invalid, relative, empty, NUL,
 * and nonexistent paths are ignored, matching the previous per-check
 * canonicalization behavior.
 */
export function createProtectedPathPolicy(
  environment: NodeJS.ProcessEnv = process.env,
  temporaryDirectory: string = tmpdir(),
): ProtectedPathPolicy {
  const hostValues = [
    ...HOST_PROTECTED_PATH_ENV_NAMES.map((name) => environment[name]),
    temporaryDirectory,
    ...FIXED_HOST_PROTECTED_PATHS,
  ];

  return Object.freeze({
    systemReadOnlyRoots: canonicalExistingPaths(SYSTEM_READ_ONLY_ROOTS),
    hostProtectedPaths: canonicalExistingPaths(hostValues),
  });
}

/** Returns the paths protected by the mount-source containment rule. */
export function mountProtectedPaths(
  policy: ProtectedPathPolicy = createProtectedPathPolicy(),
): readonly string[] {
  return Object.freeze([
    ...policy.systemReadOnlyRoots,
    ...policy.hostProtectedPaths,
  ]);
}

/**
 * Mount sources may not equal or contain a protected path. A source located
 * below a protected path is allowed, preserving the previous mount semantics.
 */
export function isProtectedMountPath(
  candidate: string,
  protectedPaths: readonly string[],
): boolean {
  for (const value of protectedPaths) {
    const protectedPath = canonicalExistingPath(value);
    if (
      protectedPath &&
      (candidate === protectedPath || isWithin(candidate, protectedPath))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Host-control paths reject descendants of system read-only roots, while
 * host-private roots reject candidates that equal or contain them. The root
 * path is always invalid. These directional rules differ from mount sources
 * and must remain distinct to preserve current behavior.
 */
export function isProtectedHostControlPath(
  candidate: string,
  policy: ProtectedPathPolicy = createProtectedPathPolicy(),
): boolean {
  if (candidate === "/" || candidate === resolve("/")) return true;
  for (const root of policy.systemReadOnlyRoots) {
    if (candidate === root || isWithin(root, candidate)) return true;
  }
  for (const protectedPath of policy.hostProtectedPaths) {
    if (candidate === protectedPath || isWithin(candidate, protectedPath)) {
      return true;
    }
  }
  return false;
}
