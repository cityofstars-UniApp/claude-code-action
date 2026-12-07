import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIXED_HOST_PROTECTED_PATHS,
  HOST_PROTECTED_PATH_ENV_NAMES,
  SYSTEM_READ_ONLY_ROOTS,
  createProtectedPathPolicy,
  isProtectedHostControlPath,
  isProtectedMountPath,
  mountProtectedPaths,
} from "../src/runtime/protected-path-policy";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "protected-path-policy-"));
  roots.push(root);
  return root;
}

function directory(root: string, name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return realpathSync(path);
}

test("keeps the fixed system and host path classifications canonical", () => {
  expect(SYSTEM_READ_ONLY_ROOTS).toEqual([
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
  ]);
  expect(HOST_PROTECTED_PATH_ENV_NAMES).toEqual([
    "HOME",
    "RUNNER_TEMP",
    "TMPDIR",
    "TMP",
    "TEMP",
  ]);
  expect(FIXED_HOST_PROTECTED_PATHS).toEqual([
    "/home",
    "/root",
    "/var",
    "/var/tmp",
  ]);
});

test("collects every protected environment path and the temporary fallback", () => {
  const root = fixture();
  const environment: NodeJS.ProcessEnv = {};
  const expected: string[] = [];
  for (const name of HOST_PROTECTED_PATH_ENV_NAMES) {
    const path = directory(root, `env-${name.toLowerCase()}`);
    environment[name] = path;
    expected.push(path);
  }
  const fallback = directory(root, "fallback-temp");
  expected.push(fallback);

  const policy = createProtectedPathPolicy(environment, fallback);
  expect(policy.hostProtectedPaths).toEqual(expect.arrayContaining(expected));
  expect(Object.isFrozen(policy)).toBe(true);
  expect(Object.isFrozen(policy.systemReadOnlyRoots)).toBe(true);
  expect(Object.isFrozen(policy.hostProtectedPaths)).toBe(true);
  expect(mountProtectedPaths(policy)).toEqual([
    ...policy.systemReadOnlyRoots,
    ...policy.hostProtectedPaths,
  ]);
});

test("ignores invalid and nonexistent protected values", () => {
  const root = fixture();
  const fallback = directory(root, "fallback-temp");
  const missing = join(root, "missing");
  const policy = createProtectedPathPolicy(
    {
      HOME: "",
      RUNNER_TEMP: "relative",
      TMPDIR: missing,
      TMP: `${join(root, "nul")}\0tail`,
      TEMP: undefined,
    },
    fallback,
  );

  expect(policy.hostProtectedPaths).not.toContain("");
  expect(policy.hostProtectedPaths).not.toContain("relative");
  expect(policy.hostProtectedPaths).not.toContain(missing);
  expect(policy.hostProtectedPaths).toContain(fallback);
});

test("preserves mount containment and host-control direction differences", () => {
  const root = fixture();
  const systemRoot = directory(root, "system");
  const hostPath = directory(root, "host");
  const systemChild = join(systemRoot, "child");
  const hostChild = join(hostPath, "child");
  const mountProtected = [systemRoot, hostPath];
  const hostPolicy = {
    systemReadOnlyRoots: [systemRoot],
    hostProtectedPaths: [hostPath],
  };

  expect(isProtectedMountPath(systemRoot, mountProtected)).toBe(true);
  expect(isProtectedMountPath(hostPath, mountProtected)).toBe(true);
  expect(isProtectedMountPath(root, mountProtected)).toBe(true);
  expect(isProtectedMountPath(systemChild, mountProtected)).toBe(false);
  expect(isProtectedMountPath(hostChild, mountProtected)).toBe(false);

  expect(isProtectedHostControlPath(systemRoot, hostPolicy)).toBe(true);
  expect(isProtectedHostControlPath(systemChild, hostPolicy)).toBe(true);
  expect(isProtectedHostControlPath(root, hostPolicy)).toBe(true);
  expect(isProtectedHostControlPath(hostPath, hostPolicy)).toBe(true);
  expect(isProtectedHostControlPath(hostChild, hostPolicy)).toBe(false);
  expect(
    isProtectedHostControlPath("/", {
      systemReadOnlyRoots: [],
      hostProtectedPaths: [],
    }),
  ).toBe(true);
});

test("detects protected paths for task roots and mount sources", () => {
  const root = fixture();
  const taskRoot = directory(root, "task");
  const taskProtected = directory(taskRoot, "protected");
  expect(isProtectedMountPath(taskRoot, [taskProtected])).toBe(true);

  const source = directory(root, "source");
  const sourceProtected = directory(source, "protected");
  expect(isProtectedMountPath(source, [sourceProtected])).toBe(true);
});
