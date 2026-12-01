#!/usr/bin/env bun

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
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

const CLAUDE_PACKAGE_DIR = "node_modules/@anthropic-ai/claude-agent-sdk";
const CODEX_PACKAGE_DIR = "runtime-sdks/codex/node_modules/@openai/codex-sdk";
const CODEBUDDY_PACKAGE_DIR =
  "runtime-sdks/codebuddy/node_modules/@tencent-ai/agent-sdk";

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
      sdkLocation: "runtime-sdks",
    });
    expect(BACKEND_CANDIDATES.codebuddy).toMatchObject({
      backend: "codebuddy",
      sdkPackage: "@tencent-ai/agent-sdk",
      sdkVersion: "0.3.308",
      cliVersion: "2.188.0",
      sdkLocation: "runtime-sdks",
    });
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
      modulePath: join(packageRoot, "index.mjs"),
      packageName: "@anthropic-ai/claude-agent-sdk",
      version: "0.3.333",
    });
  });

  test("resolves Codex only from runtime-sdks/codex", () => {
    const root = createRoot();
    const packageRoot = writePackage(root, CODEX_PACKAGE_DIR, {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      main: "index.mjs",
    });

    expect(resolveSdkModule("codex", root)).toEqual({
      backend: "codex",
      modulePath: join(packageRoot, "index.mjs"),
      packageName: "@openai/codex-sdk",
      version: "0.172.0",
    });
  });

  test("resolves CodeBuddy only from runtime-sdks/codebuddy", () => {
    const root = createRoot();
    const packageRoot = writePackage(root, CODEBUDDY_PACKAGE_DIR, {
      name: "@tencent-ai/agent-sdk",
      version: "0.3.308",
      main: "index.mjs",
    });

    expect(resolveSdkModule("codebuddy", root)).toEqual({
      backend: "codebuddy",
      modulePath: join(packageRoot, "index.mjs"),
      packageName: "@tencent-ai/agent-sdk",
      version: "0.3.308",
    });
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
      modulePath: join(packageRoot, "dist", "index.js"),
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
      modulePath: join(packageRoot, "sdk.mjs"),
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

  test("rejects a declared entry that leaves the fixed layout", () => {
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
    expect(error.message).toContain("runtime-sdks");
    expect(readdirSync(root)).toEqual(before);
  });

  test("does not fall back to a package installed above runtime-sdks", () => {
    const root = createRoot();
    writePackage(root, "node_modules/@openai/codex-sdk", {
      name: "@openai/codex-sdk",
      version: "0.172.0",
      main: "index.mjs",
    });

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
