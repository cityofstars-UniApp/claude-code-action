#!/usr/bin/env bun

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve, sep } from "path";
import {
  BACKEND_CANDIDATES,
  BACKEND_SUPPORT_MATRIX,
  SdkResolutionError,
  getBackendCandidate,
  getBackendSupport,
  resolveSdkModule,
} from "../src/backends/registry";
import type {
  AgentPlatform,
  BackendId,
  PolicyProfile,
  SdkResolutionErrorCode,
} from "../src/backends/registry";

/** Every SDK lives in the owning distribution package's own `node_modules`. */
const CLAUDE_PACKAGE_DIR = "node_modules/@anthropic-ai/claude-agent-sdk";
const CODEX_PACKAGE_DIR = "node_modules/@openai/codex-sdk";
const CODEBUDDY_PACKAGE_DIR = "node_modules/@tencent-ai/agent-sdk";

/** The checked-in base-action package and the repository that contains it. */
const BASE_ACTION_ROOT = resolve(import.meta.dir, "..");
const REPOSITORY_ROOT = resolve(BASE_ACTION_ROOT, "..");

let tempRoots: string[] = [];

function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "backend-registry-"));
  tempRoots.push(root);
  return root;
}

function writePackage(
  root: string,
  packageDirectory: string,
  manifest: Record<string, unknown>,
  entryPath = "index.mjs",
): string {
  const packageRoot = join(root, ...packageDirectory.split("/"));
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify(manifest));

  const entry = join(packageRoot, ...entryPath.split("/"));
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "export default 42;\n");

  return packageRoot;
}

function expectResolutionError(
  code: SdkResolutionErrorCode,
  run: () => unknown,
): SdkResolutionError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SdkResolutionError);
    const resolutionError = error as SdkResolutionError;
    expect(resolutionError.code).toBe(code);
    return resolutionError;
  }

  throw new Error(`Expected SdkResolutionError with code ${code}`);
}

/** The canonical path `resolveSdkModule` returns for an existing fixture. */
function canonical(target: string): string {
  return realpathSync.native(target);
}

/**
 * Directory links are junctions on Windows. A junction does not need the
 * symlink privilege, so the containment rule can be exercised there too; on
 * other platforms the same fixture is a normal directory symlink.
 */
function linkDirectory(target: string, linkPath: string): void {
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(
    target,
    linkPath,
    process.platform === "win32" ? "junction" : "dir",
  );
}

function linkFile(target: string, linkPath: string): void {
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, "file");
}

/** Only a missing OS privilege may turn a link test into a skip. */
function isLinkPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "UNKNOWN";
}

/**
 * Probes the platform once. An unsupported privilege skips the link tests that
 * need it, but any other failure is a real fixture defect and is rethrown so a
 * broken test setup cannot hide behind a skip.
 */
function canCreateLinks(kind: "dir" | "file"): boolean {
  const probeRoot = mkdtempSync(join(tmpdir(), "backend-registry-link-probe-"));

  try {
    const target = join(probeRoot, "target");
    if (kind === "dir") {
      mkdirSync(target);
      linkDirectory(target, join(probeRoot, "link"));
    } else {
      writeFileSync(target, "probe\n");
      linkFile(target, join(probeRoot, "link"));
    }
    return true;
  } catch (error) {
    if (isLinkPermissionError(error)) {
      return false;
    }
    throw error;
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

const canLinkDirectories = canCreateLinks("dir");
const canLinkFiles = canCreateLinks("file");

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("candidate pin registry", () => {
  test("registers exactly the fixed Claude, Codex and CodeBuddy candidates", () => {
    expect(Object.keys(BACKEND_CANDIDATES).sort()).toEqual([
      "claude",
      "codebuddy",
      "codex",
    ]);

    expect(BACKEND_CANDIDATES.claude).toMatchObject({
      backend: "claude",
      sdkPackage: "@anthropic-ai/claude-agent-sdk",
      sdkVersion: "0.3.333",
      cliVersion: "2.1.333",
      sdkLocation: "dependency",
    });
    expect(BACKEND_CANDIDATES.codex).toMatchObject({
      backend: "codex",
      sdkPackage: "@openai/codex-sdk",
      sdkVersion: "0.172.0",
      cliVersion: "0.172.0",
      sdkLocation: "dependency",
    });
    expect(BACKEND_CANDIDATES.codebuddy).toMatchObject({
      backend: "codebuddy",
      sdkPackage: "@tencent-ai/agent-sdk",
      sdkVersion: "0.3.308",
      cliVersion: "2.188.0",
      sdkLocation: "dependency",
    });
    // One dependency layout serves all three backends.
    expect(
      new Set(
        Object.values(BACKEND_CANDIDATES).map(
          (candidate) => candidate.sdkLocation,
        ),
      ),
    ).toEqual(new Set(["dependency"]));
  });

  test("records audit evidence without claiming compatibility", () => {
    expect(BACKEND_CANDIDATES.codebuddy.evidence).toContain(
      "bundled-cli-manifest-version-match",
    );
    expect(BACKEND_CANDIDATES.claude.evidence).not.toContain(
      "bundled-cli-manifest-version-match",
    );

    for (const backend of ["claude", "codex", "codebuddy"] as const) {
      expect(BACKEND_CANDIDATES[backend].evidence).toContain(
        "sdk-cli-compatibility-unverified",
      );
    }
  });

  test("looks up a candidate by backend and rejects unknown backends", () => {
    expect(getBackendCandidate("codex")).toBe(BACKEND_CANDIDATES.codex);

    expectResolutionError("INVALID_BACKEND", () =>
      getBackendCandidate("other" as BackendId),
    );
  });
});

describe("candidate support matrix", () => {
  test("keeps every OS/backend/profile combination candidate", () => {
    expect(BACKEND_SUPPORT_MATRIX).toHaveLength(18);

    const combinations = new Set<string>();
    for (const entry of BACKEND_SUPPORT_MATRIX) {
      combinations.add(`${entry.backend}/${entry.platform}/${entry.profile}`);

      expect(entry.status).toBe("candidate");
      expect(entry.verified).toBe(false);
      expect(entry.realControlVerified).toBe(false);
      expect(entry.persistence).not.toBe("verified");
      expect(entry.processTreeControl).not.toBe("verified");

      if (entry.platform === "win32") {
        expect(entry.persistence).toBe("unsupported");
        expect(entry.processTreeControl).toBe("unsupported");
        expect(entry.notes).toContain("windows-persistence-unsupported");
        expect(entry.notes).toContain(
          "windows-process-tree-control-unsupported",
        );
      } else {
        expect(entry.persistence).toBe("candidate");
        expect(entry.processTreeControl).toBe("candidate");
      }
    }

    expect(combinations.size).toBe(18);
    expect(
      new Set(BACKEND_SUPPORT_MATRIX.map((entry) => entry.status)),
    ).toEqual(new Set(["candidate"]));
  });

  test("looks up one matrix entry and rejects unknown combinations", () => {
    expect(getBackendSupport("codex", "win32", "read-only")).toMatchObject({
      backend: "codex",
      platform: "win32",
      profile: "read-only",
      status: "candidate",
      persistence: "unsupported",
      processTreeControl: "unsupported",
    });

    expect(() =>
      getBackendSupport(
        "codex",
        "darwin" as AgentPlatform,
        "read-only" as PolicyProfile,
      ),
    ).toThrow("Unknown backend support combination");
  });
});

describe("resolveSdkModule", () => {
  test("resolves Claude from the base package dependency layout", () => {
    const root = createRoot();
    const packageRoot = writePackage(root, CLAUDE_PACKAGE_DIR, {
      name: "@anthropic-ai/claude-agent-sdk",
      version: "0.3.333",
      main: "index.mjs",
    });

    expect(resolveSdkModule("claude", root)).toEqual({
      backend: "claude",
      modulePath: canonical(join(packageRoot, "index.mjs")),
      packageName: "@anthropic-ai/claude-agent-sdk",
      version: "0.3.333",
    });
  });

  test("resolves Codex from the package dependency layout", () => {
    const root = createRoot();
    const packageRoot = writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      main: "index.mjs",
    });

    expect(resolveSdkModule("codex", root)).toEqual({
      backend: "codex",
      modulePath: canonical(join(packageRoot, "index.mjs")),
      packageName: "@openai/codex-sdk",
      version: "0.172.0",
    });
  });

  test("resolves CodeBuddy from the package dependency layout", () => {
    const root = createRoot();
    const packageRoot = writePackage(root, CODEBUDDY_PACKAGE_DIR, {
      name: "@tencent-ai/agent-sdk",
      version: "0.3.308",
      main: "index.mjs",
    });

    expect(resolveSdkModule("codebuddy", root)).toEqual({
      backend: "codebuddy",
      modulePath: canonical(join(packageRoot, "index.mjs")),
      packageName: "@tencent-ai/agent-sdk",
      version: "0.3.308",
    });
  });

  test("resolves all three backends from one unified layout", () => {
    const root = createRoot();
    const claudeRoot = writePackage(root, CLAUDE_PACKAGE_DIR, {
      name: "@anthropic-ai/claude-agent-sdk",
      version: "0.3.333",
      main: "index.mjs",
    });
    const codexRoot = writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      main: "index.mjs",
    });
    const codeBuddyRoot = writePackage(root, CODEBUDDY_PACKAGE_DIR, {
      name: "@tencent-ai/agent-sdk",
      version: "0.3.308",
      main: "index.mjs",
    });

    expect(resolveSdkModule("claude", root).modulePath).toBe(
      canonical(join(claudeRoot, "index.mjs")),
    );
    expect(resolveSdkModule("codex", root).modulePath).toBe(
      canonical(join(codexRoot, "index.mjs")),
    );
    expect(resolveSdkModule("codebuddy", root).modulePath).toBe(
      canonical(join(codeBuddyRoot, "index.mjs")),
    );
  });

  test("keeps two distribution roots separate", () => {
    const firstRoot = createRoot();
    const secondRoot = createRoot();
    const firstPackage = writePackage(firstRoot, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      main: "index.mjs",
    });
    const secondPackage = writePackage(
      secondRoot,
      CODEX_PACKAGE_DIR,
      {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        exports: { ".": "./dist/second-entry.mjs" },
      },
      "dist/second-entry.mjs",
    );

    expect(resolveSdkModule("codex", firstRoot).modulePath).toBe(
      canonical(join(firstPackage, "index.mjs")),
    );
    expect(resolveSdkModule("codex", secondRoot).modulePath).toBe(
      canonical(join(secondPackage, "dist", "second-entry.mjs")),
    );
  });

  test("resolves an import-only exports map", () => {
    // The exact shape of `@openai/codex-sdk@0.172.0`: the root export carries
    // only `import` and `types`, so CommonJS resolution has nothing to follow.
    const root = createRoot();
    const packageRoot = writePackage(
      root,
      CODEX_PACKAGE_DIR,
      {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        type: "module",
        module: "./dist/index.js",
        types: "./dist/index.d.ts",
        exports: {
          ".": {
            import: "./dist/index.js",
            types: "./dist/index.d.ts",
          },
        },
      },
      "dist/index.js",
    );

    expect(resolveSdkModule("codex", root)).toEqual({
      backend: "codex",
      modulePath: canonical(join(packageRoot, "dist", "index.js")),
      packageName: "@openai/codex-sdk",
      version: "0.172.0",
    });
  });

  test("prefers the default condition over the legacy entry fields", () => {
    const root = createRoot();
    const packageRoot = writePackage(
      root,
      CLAUDE_PACKAGE_DIR,
      {
        name: "@anthropic-ai/claude-agent-sdk",
        version: "0.3.333",
        main: "./legacy.cjs",
        exports: {
          ".": {
            types: "./sdk.d.ts",
            default: "./sdk.mjs",
          },
        },
      },
      "sdk.mjs",
    );

    expect(resolveSdkModule("claude", root)).toEqual({
      backend: "claude",
      modulePath: canonical(join(packageRoot, "sdk.mjs")),
      packageName: "@anthropic-ai/claude-agent-sdk",
      version: "0.3.333",
    });
  });

  test("does not bypass an exports map that hides the root entry", () => {
    const root = createRoot();
    writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      main: "index.mjs",
      exports: { ".": null },
    });
    expectResolutionError("SDK_MANIFEST_INVALID", () =>
      resolveSdkModule("codex", root),
    );
  });

  test("rejects a manifest that declares no usable entry", () => {
    const root = createRoot();
    writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
    });

    expectResolutionError("SDK_MANIFEST_INVALID", () =>
      resolveSdkModule("codex", root),
    );
  });

  test("rejects a declared entry that leaves the owning package", () => {
    const root = createRoot();
    writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      exports: { ".": "../escape.mjs" },
    });

    expectResolutionError("SDK_NOT_FOUND", () =>
      resolveSdkModule("codex", root),
    );
  });

  test("rejects a declared entry that does not exist", () => {
    const root = createRoot();
    writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      exports: { ".": "./dist/missing.js" },
    });

    expectResolutionError("SDK_NOT_FOUND", () =>
      resolveSdkModule("codex", root),
    );
  });

  test("throws for a missing package without creating or installing anything", () => {
    const root = createRoot();
    const before = readdirSync(root);

    const error = expectResolutionError("SDK_NOT_FOUND", () =>
      resolveSdkModule("codex", root),
    );

    expect(error.message).toContain("@openai/codex-sdk");
    expect(error.message).toContain("node_modules");
    expect(readdirSync(root)).toEqual(before);
  });

  test("does not fall back to a package installed above the distribution root", () => {
    const outer = createRoot();
    writePackage(outer, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      main: "index.mjs",
    });
    const root = join(outer, "distribution");
    mkdirSync(root, { recursive: true });

    expectResolutionError("SDK_NOT_FOUND", () =>
      resolveSdkModule("codex", root),
    );
  });

  test("rejects a package version other than the candidate pin", () => {
    const root = createRoot();
    writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.1",
      main: "index.mjs",
    });

    const error = expectResolutionError("SDK_VERSION_MISMATCH", () =>
      resolveSdkModule("codex", root),
    );

    expect(error.message).toContain("0.172.1");
    expect(error.message).toContain("0.172.0");
  });

  test("rejects a manifest whose package name does not match", () => {
    const root = createRoot();
    writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/not-the-codex-sdk",
      version: "0.172.0",
      main: "index.mjs",
    });

    expectResolutionError("SDK_NAME_MISMATCH", () =>
      resolveSdkModule("codex", root),
    );
  });

  test("rejects a matching manifest without a usable version", () => {
    const root = createRoot();
    writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      main: "index.mjs",
    });

    expectResolutionError("SDK_MANIFEST_INVALID", () =>
      resolveSdkModule("codex", root),
    );
  });

  test("requires an absolute trusted root", () => {
    expectResolutionError("INVALID_TRUSTED_ROOT", () =>
      resolveSdkModule("claude", "relative/root"),
    );
    expectResolutionError("INVALID_TRUSTED_ROOT", () =>
      resolveSdkModule("claude", ""),
    );
  });

  test("rejects an unknown backend before touching the filesystem", () => {
    expectResolutionError("INVALID_BACKEND", () =>
      resolveSdkModule("other" as BackendId, createRoot()),
    );
  });
});

/**
 * Links are followed and then contained. A package directory, a `node_modules`
 * tree, a manifest or an entry that resolves outside its owning distribution
 * package must fail even when the linked content carries the pinned name and
 * version. Links that stay inside the distribution — Bun's `node_modules/.bun`
 * store in particular — must keep working, and the returned entry must be the
 * canonical file. Windows uses junctions for directory fixtures so the suite
 * does not need the symlink privilege; file links are probed once and skipped
 * only when the OS refuses to create them.
 */
describe("link containment in the dependency layout", () => {
  test.skipIf(!canLinkDirectories)(
    "rejects a package directory link that resolves outside the distribution",
    () => {
      const externalRoot = createRoot();
      const externalPackage = writePackage(externalRoot, CODEX_PACKAGE_DIR, {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        main: "index.mjs",
      });

      const root = createRoot();
      linkDirectory(
        externalPackage,
        join(root, ...CODEX_PACKAGE_DIR.split("/")),
      );

      const error = expectResolutionError("SDK_NOT_FOUND", () =>
        resolveSdkModule("codex", root),
      );
      expect(error.message).toContain("@openai/codex-sdk");
      // Rejecting the link must not delete or rewrite the external package.
      expect(existsSync(join(externalPackage, "index.mjs"))).toBe(true);
    },
  );

  test.skipIf(!canLinkDirectories)(
    "rejects a node_modules link that resolves outside the distribution",
    () => {
      const externalRoot = createRoot();
      writePackage(externalRoot, CODEX_PACKAGE_DIR, {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        main: "index.mjs",
      });

      const root = createRoot();
      linkDirectory(
        join(externalRoot, "node_modules"),
        join(root, "node_modules"),
      );

      expectResolutionError("SDK_NOT_FOUND", () =>
        resolveSdkModule("codex", root),
      );
    },
  );

  test.skipIf(!canLinkDirectories)(
    "accepts a node_modules link that stays inside the distribution",
    () => {
      const root = createRoot();
      const storedPackage = writePackage(
        root,
        "store/node_modules/@openai/codex-sdk",
        {
          name: "@openai/codex-sdk",
          version: "0.172.0",
          main: "index.mjs",
        },
      );
      linkDirectory(
        join(root, "store", "node_modules"),
        join(root, "node_modules"),
      );

      expect(resolveSdkModule("codex", root).modulePath).toBe(
        canonical(join(storedPackage, "index.mjs")),
      );
    },
  );

  test.skipIf(!canLinkDirectories)(
    "allows a package link that stays inside node_modules, like Bun's store",
    () => {
      const root = createRoot();
      const storeDirectory =
        "node_modules/.bun/@openai+codex-sdk@0.172.0/node_modules/@openai/codex-sdk";
      const storedPackage = writePackage(
        root,
        storeDirectory,
        {
          name: "@openai/codex-sdk",
          version: "0.172.0",
          exports: { ".": "./dist/index.js" },
        },
        "dist/index.js",
      );
      linkDirectory(storedPackage, join(root, ...CODEX_PACKAGE_DIR.split("/")));

      const resolved = resolveSdkModule("codex", root);

      expect(resolved).toEqual({
        backend: "codex",
        modulePath: canonical(join(storedPackage, "dist", "index.js")),
        packageName: "@openai/codex-sdk",
        version: "0.172.0",
      });
      expect(
        resolved.modulePath.startsWith(
          canonical(join(root, "node_modules")) + sep,
        ),
      ).toBe(true);
      // The returned entry is canonical: no link segment survives.
      expect(realpathSync.native(resolved.modulePath)).toBe(
        resolved.modulePath,
      );
    },
  );

  test.skipIf(!canLinkFiles)(
    "rejects a manifest link that resolves outside the package",
    () => {
      const externalRoot = createRoot();
      const externalManifest = join(externalRoot, "package.json");
      writeFileSync(
        externalManifest,
        JSON.stringify({
          name: "@openai/codex-sdk",
          version: "0.172.0",
          main: "index.mjs",
        }),
      );

      const root = createRoot();
      const packageRoot = writePackage(root, CODEX_PACKAGE_DIR, {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        main: "index.mjs",
      });
      const manifestPath = join(packageRoot, "package.json");
      rmSync(manifestPath);
      linkFile(externalManifest, manifestPath);

      expectResolutionError("SDK_MANIFEST_NOT_FOUND", () =>
        resolveSdkModule("codex", root),
      );
    },
  );

  test.skipIf(!canLinkFiles)(
    "allows a manifest link that stays inside the package",
    () => {
      const root = createRoot();
      const packageRoot = writePackage(root, CLAUDE_PACKAGE_DIR, {
        name: "@anthropic-ai/claude-agent-sdk",
        version: "0.3.333",
        main: "index.mjs",
      });
      const manifestPath = join(packageRoot, "package.json");
      const realManifest = join(packageRoot, "manifest.json");
      renameSync(manifestPath, realManifest);
      linkFile(realManifest, manifestPath);

      expect(resolveSdkModule("claude", root)).toEqual({
        backend: "claude",
        modulePath: canonical(join(packageRoot, "index.mjs")),
        packageName: "@anthropic-ai/claude-agent-sdk",
        version: "0.3.333",
      });
    },
  );

  test.skipIf(!canLinkFiles)(
    "rejects an entry link that resolves outside the owning package",
    () => {
      const externalRoot = createRoot();
      const externalEntry = join(externalRoot, "external.mjs");
      writeFileSync(externalEntry, "export default 'external';\n");

      const root = createRoot();
      const packageRoot = writePackage(root, CODEX_PACKAGE_DIR, {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        main: "index.mjs",
      });
      const entryPath = join(packageRoot, "index.mjs");
      rmSync(entryPath);
      linkFile(externalEntry, entryPath);

      expectResolutionError("SDK_NOT_FOUND", () =>
        resolveSdkModule("codex", root),
      );
    },
  );

  test.skipIf(!canLinkFiles)(
    "rejects an entry link into a sibling package in the same node_modules",
    () => {
      const root = createRoot();
      const sibling = writePackage(root, CODEBUDDY_PACKAGE_DIR, {
        name: "@tencent-ai/agent-sdk",
        version: "0.3.308",
        main: "index.mjs",
      });
      const packageRoot = writePackage(root, CODEX_PACKAGE_DIR, {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        main: "index.mjs",
      });
      const entryPath = join(packageRoot, "index.mjs");
      rmSync(entryPath);
      linkFile(join(sibling, "index.mjs"), entryPath);

      expectResolutionError("SDK_NOT_FOUND", () =>
        resolveSdkModule("codex", root),
      );
    },
  );

  test.skipIf(!canLinkFiles)(
    "allows an entry link that stays inside the package and returns the real file",
    () => {
      const root = createRoot();
      const packageRoot = writePackage(root, CODEX_PACKAGE_DIR, {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        main: "index.mjs",
      });
      const realEntry = join(packageRoot, "dist", "real.mjs");
      mkdirSync(dirname(realEntry), { recursive: true });
      writeFileSync(realEntry, "export default 42;\n");
      const entryPath = join(packageRoot, "index.mjs");
      rmSync(entryPath);
      linkFile(realEntry, entryPath);

      expect(resolveSdkModule("codex", root).modulePath).toBe(
        canonical(realEntry),
      );
    },
  );

  test.skipIf(!canLinkDirectories)(
    "accepts a trusted root that is itself a link to the distribution",
    () => {
      const realRoot = createRoot();
      const packageRoot = writePackage(realRoot, CODEX_PACKAGE_DIR, {
        name: "@openai/codex-sdk",
        version: "0.172.0",
        main: "index.mjs",
      });
      const linkedRoot = join(createRoot(), "linked-distribution");
      linkDirectory(realRoot, linkedRoot);

      expect(resolveSdkModule("codex", linkedRoot)).toEqual({
        backend: "codex",
        modulePath: canonical(join(packageRoot, "index.mjs")),
        packageName: "@openai/codex-sdk",
        version: "0.172.0",
      });
    },
  );
});

/**
 * The real install layouts, not fixtures. The root distribution's dependencies
 * are installed wherever this suite runs; the base-action package only has its
 * own `node_modules` when that package was installed on its own, so its case is
 * skipped instead of turning a fixture-only checkout red.
 */
describe("installed distribution layouts", () => {
  const baseActionInstalled = [
    "@anthropic-ai/claude-agent-sdk",
    "@openai/codex-sdk",
    "@tencent-ai/agent-sdk",
  ].every((name) =>
    existsSync(join(BASE_ACTION_ROOT, "node_modules", ...name.split("/"))),
  );

  test("resolves the three pinned SDKs from the root distribution package", () => {
    for (const backend of ["claude", "codex", "codebuddy"] as const) {
      const candidate = BACKEND_CANDIDATES[backend];
      const resolved = resolveSdkModule(backend, REPOSITORY_ROOT);

      expect(resolved.packageName).toBe(candidate.sdkPackage);
      expect(resolved.version).toBe(candidate.sdkVersion);
      expect(existsSync(resolved.modulePath)).toBe(true);
      expect(resolved.modulePath).toBe(
        realpathSync.native(resolved.modulePath),
      );
      expect(
        resolved.modulePath.startsWith(
          canonical(join(REPOSITORY_ROOT, "node_modules")) + sep,
        ),
      ).toBe(true);
    }
  });

  test.skipIf(!baseActionInstalled)(
    "resolves the three pinned SDKs from the base-action distribution package",
    () => {
      for (const backend of ["claude", "codex", "codebuddy"] as const) {
        const candidate = BACKEND_CANDIDATES[backend];
        const resolved = resolveSdkModule(backend, BASE_ACTION_ROOT);

        expect(resolved.packageName).toBe(candidate.sdkPackage);
        expect(resolved.version).toBe(candidate.sdkVersion);
        expect(existsSync(resolved.modulePath)).toBe(true);
        expect(resolved.modulePath).toBe(
          realpathSync.native(resolved.modulePath),
        );
        expect(
          resolved.modulePath.startsWith(
            canonical(join(BASE_ACTION_ROOT, "node_modules")) + sep,
          ),
        ).toBe(true);
      }
    },
  );
});
