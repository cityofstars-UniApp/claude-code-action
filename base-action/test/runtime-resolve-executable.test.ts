import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKEND_CANDIDATES } from "../src/backends/registry";
import {
  isResolvedExecutable,
  resolveExecutable,
  type ResolveExecutableOptions,
} from "../src/runtime/resolve-executable";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runtime-executable-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function options(path: string): ResolveExecutableOptions {
  return {
    backend: "codex",
    installation: {
      policy: "preinstalled",
      executablePath: path,
      version: BACKEND_CANDIDATES.codex.cliVersion,
    },
  };
}

describe("runtime executable resolution", () => {
  test("checks files and registry pin without ever executing the entry", () => {
    const root = fixture();
    const path = join(
      root,
      process.platform === "win32" ? "unused.exe" : "unused",
    );
    // Invalid binary is intentional: resolver inspects files, never executes --version.
    writeFileSync(path, "not an executable binary");
    chmodSync(path, 0o700);
    const resolved = resolveExecutable(options(path));
    expect(resolved.command).toBe(realpathSync(path));
    expect(resolved.version).toBe(BACKEND_CANDIDATES.codex.cliVersion);
    expect(resolved.versionEvidence).toBe("host-declared-registry-pin");
    expect(resolved.requiresNode).toBe(false);
    expect(isResolvedExecutable(resolved)).toBe(true);
    expect(isResolvedExecutable({ ...resolved })).toBe(false);
    expect(Object.isFrozen(resolved.prefixArgs)).toBe(true);
  });

  test("rejects auto and managed without an installer, missing/mismatched versions and PATH names", () => {
    for (const policy of ["auto", "managed"] as const) {
      expect(() =>
        resolveExecutable({ ...options("node"), installation: { policy } }),
      ).toThrow("installation is unavailable");
    }
    for (const version of [undefined, "latest", "0.0.0"]) {
      expect(() =>
        resolveExecutable({
          ...options("node"),
          installation: { ...options("node").installation, version },
        }),
      ).toThrow("registry pin");
    }
    for (const path of [
      "node",
      fixture(),
      join(fixture(), "missing-secret-path"),
    ]) {
      expect(() => resolveExecutable(options(path))).toThrow(
        "accessible absolute file",
      );
    }
  });

  test("JavaScript requires a structured entry and explicit confirmed Node path", () => {
    const script = join(fixture(), "entry.mjs");
    writeFileSync(
      script,
      "throw new Error('must never execute during resolution')",
    );
    expect(() => resolveExecutable(options(script))).toThrow(
      "accessible absolute file",
    );
    expect(() =>
      resolveExecutable({ ...options(script), entry: { kind: "node-script" } }),
    ).toThrow("explicitly confirmed");
    const nodePath =
      process.platform === "win32"
        ? "C:/Program Files/nodejs/node.exe"
        : "/usr/bin/node";
    const resolved = resolveExecutable({
      ...options(script),
      entry: { kind: "node-script" },
      hostNode: { path: nodePath, confirmed: true },
    });
    expect(resolved.command).toBe(realpathSync(nodePath));
    expect(resolved.prefixArgs).toEqual([realpathSync(script)]);
    expect(resolved.requiresNode).toBe(true);
  });

  test("rejects shell shims and canonical symlink targets", () => {
    const root = fixture();
    for (const name of [
      "shim.cmd",
      "shim.bat",
      "shim.ps1",
      "shim.sh",
      process.platform === "win32" ? "shebang.exe" : "shebang",
    ]) {
      const path = join(root, name);
      writeFileSync(path, "#!/bin/sh\necho never\n");
      chmodSync(path, 0o700);
      expect(() => resolveExecutable(options(path))).toThrow(
        "accessible absolute file",
      );
    }
    // Directory junctions need no symlink privilege on Windows.
    const target = fixture();
    symlinkSync(
      target,
      join(root, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(() => resolveExecutable(options(join(root, "link")))).toThrow(
      "accessible absolute file",
    );
  });

  test.skipIf(process.platform === "win32")(
    "requires executable access for native files",
    () => {
      const path = join(fixture(), "no-exec");
      writeFileSync(path, "data");
      chmodSync(path, 0o600);
      expect(() => resolveExecutable(options(path))).toThrow(
        "accessible absolute file",
      );
    },
  );

  test("filesystem errors contain no raw path or cause", () => {
    try {
      resolveExecutable(options(join(fixture(), "secret-path")));
    } catch (error) {
      expect(String(error)).not.toContain("secret-path");
      expect((error as Error).cause).toBeUndefined();
    }
  });
});
