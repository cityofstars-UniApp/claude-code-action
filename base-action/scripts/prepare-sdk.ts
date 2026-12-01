#!/usr/bin/env bun
/**
 * Operator-only SDK preparation for base-action.
 *
 * Prepares exactly one backend's SDK from the manifest and lockfile committed in
 * this repository, so a machine can run that backend offline. It is never part
 * of an execution: a preinstalled (or any other) agent run must neither download
 * nor upgrade an SDK, and nothing under `src/` imports this file.
 *
 * Usage: bun run base-action/scripts/prepare-sdk.ts <claude|codex|codebuddy>
 *
 * The SDK version is fixed here and re-checked against the manifest, so a run
 * cannot install a version this repository has not pinned. The install always
 * uses the committed lockfile (`--frozen-lockfile`), skips package lifecycle
 * scripts (`--ignore-scripts`) and omits optional dependencies
 * (`--omit optional`).
 *
 * Backends differ in what a prepared package contains:
 *
 * - `claude` prepares base-action's own manifest. The optional per-platform
 *   Claude Agent SDK package carries a bundled CLI binary that stays out, since
 *   every run passes an explicit Claude Code executable path.
 * - `codex` prepares only the Codex SDK package; the `codex` CLI binary is a
 *   separate optional platform package and is not installed here.
 * - `codebuddy` prepares the complete upstream `@tencent-ai/agent-sdk` package,
 *   which ships the CodeBuddy CLI itself. Nothing is stripped from that package;
 *   this step is preparation, not the preinstalled execution path.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKEND_CANDIDATES, type BackendId } from "../src/backends/registry";

interface SdkManifest {
  sdkPackage: string;
  /** Exact version this repository validated against a backend CLI. */
  sdkVersion: string;
  /** Directory whose package.json declares `sdkPackage`. */
  manifestDir: string;
  /** What the prepared package does and does not contain. */
  contents: string;
}

const BASE_ACTION_DIR = join(import.meta.dir, "..");

const BACKEND_IDS = ["claude", "codex", "codebuddy"] as const;

const SDK_MANIFESTS: Record<BackendId, SdkManifest> = {
  claude: {
    ...BACKEND_CANDIDATES.claude,
    manifestDir: BASE_ACTION_DIR,
    contents:
      "base-action's own manifest; the bundled optional platform CLI binary is omitted because every run passes an explicit Claude Code executable path",
  },
  codex: {
    ...BACKEND_CANDIDATES.codex,
    manifestDir: join(BASE_ACTION_DIR, "runtime-sdks", "codex"),
    contents:
      "the Codex SDK; the codex CLI is a separate optional platform package and is not prepared here",
  },
  codebuddy: {
    ...BACKEND_CANDIDATES.codebuddy,
    manifestDir: join(BASE_ACTION_DIR, "runtime-sdks", "codebuddy"),
    contents:
      "the complete upstream SDK package, which includes the CodeBuddy CLI; nothing is stripped from it",
  },
};

const INSTALL_ARGS = [
  "install",
  "--frozen-lockfile",
  "--ignore-scripts",
  "--omit",
  "optional",
] as const;

class PrepareSdkError extends Error {}

/** Bad command line, where the usage text is the useful part of the message. */
class UsageError extends PrepareSdkError {}

function isBackendId(value: string): value is BackendId {
  return (BACKEND_IDS as readonly string[]).includes(value);
}

function usage(): string {
  const backends = BACKEND_IDS.map(
    (id) =>
      `  ${id.padEnd(10)} ${SDK_MANIFESTS[id].sdkPackage}@${SDK_MANIFESTS[id].sdkVersion}`,
  ).join("\n");
  return [
    "Usage: bun run base-action/scripts/prepare-sdk.ts <backend>",
    "",
    "Operator preparation only. Installs one backend's SDK from its committed",
    "manifest and lockfile so later runs need no download. A preinstalled run",
    "never calls this script.",
    "",
    "Backends (exactly one; the SDK version is fixed by this repository):",
    backends,
  ].join("\n");
}

/** Returns the selected backend, or "help" when help was requested. */
function selectBackend(args: readonly string[]): BackendId | "help" {
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      return "help";
    }
    if (arg.startsWith("-")) {
      throw new UsageError(
        `unknown option ${arg}; only one backend id is accepted`,
      );
    }
    positional.push(arg);
  }

  if (positional.length === 0) {
    throw new UsageError(
      `select exactly one backend: ${BACKEND_IDS.join(", ")}`,
    );
  }
  if (positional.length > 1) {
    throw new UsageError(
      `select exactly one backend, received ${positional.join(" ")}`,
    );
  }

  const backend = positional[0];
  if (backend === undefined || !isBackendId(backend)) {
    throw new UsageError(
      `unknown backend ${backend ?? ""}; expected one of ${BACKEND_IDS.join(", ")}`,
    );
  }
  return backend;
}

function readDeclaredVersion(manifestDir: string, sdkPackage: string): string {
  const manifestPath = join(manifestDir, "package.json");
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (error) {
    throw new PrepareSdkError(
      `cannot read ${manifestPath}: ${(error as Error).message}`,
    );
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new PrepareSdkError(
      `${manifestPath} is not valid JSON: ${(error as Error).message}`,
    );
  }
  if (typeof manifest !== "object" || manifest === null) {
    throw new PrepareSdkError(`${manifestPath} is not a JSON object`);
  }

  const dependencies = (manifest as { dependencies?: unknown }).dependencies;
  if (typeof dependencies !== "object" || dependencies === null) {
    throw new PrepareSdkError(`${manifestPath} declares no dependencies`);
  }

  const declared = (dependencies as Record<string, unknown>)[sdkPackage];
  if (typeof declared !== "string") {
    throw new PrepareSdkError(`${manifestPath} does not declare ${sdkPackage}`);
  }
  return declared;
}

function verifyManifest(manifest: SdkManifest): string {
  if (!existsSync(manifest.manifestDir)) {
    throw new PrepareSdkError(
      `manifest directory ${manifest.manifestDir} does not exist`,
    );
  }
  if (!existsSync(join(manifest.manifestDir, "bun.lock"))) {
    throw new PrepareSdkError(
      `${manifest.manifestDir} has no bun.lock; --frozen-lockfile cannot run`,
    );
  }

  const declared = readDeclaredVersion(
    manifest.manifestDir,
    manifest.sdkPackage,
  );
  if (declared !== manifest.sdkVersion) {
    throw new PrepareSdkError(
      `${manifest.sdkPackage} is declared as ${declared} in ${manifest.manifestDir} but this repository pins ${manifest.sdkVersion}`,
    );
  }
  return declared;
}

/** Public packages need no model, GitHub or IDE credentials during preparation. */
function installerEnvironment(): Record<string, string> {
  const allowed = new Set([
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
  ]);
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && allowed.has(entry[0].toUpperCase()),
    ),
  );
}

function runInstall(manifest: SdkManifest): number {
  if (typeof Bun === "undefined") {
    throw new PrepareSdkError("run this script with Bun");
  }

  console.log(
    `prepare-sdk: installing ${manifest.sdkPackage}@${manifest.sdkVersion}`,
  );
  console.log(`prepare-sdk: manifest ${manifest.manifestDir}`);
  console.log(`prepare-sdk: contents ${manifest.contents}`);
  console.log(`prepare-sdk: bun ${INSTALL_ARGS.join(" ")}`);

  const result = Bun.spawnSync({
    cmd: [process.execPath, ...INSTALL_ARGS],
    cwd: manifest.manifestDir,
    env: installerEnvironment(),
    stdio: ["inherit", "inherit", "inherit"],
  });

  if (!result.success) {
    return result.exitCode ?? 1;
  }
  return 0;
}

function main(args: readonly string[]): number {
  try {
    const backend = selectBackend(args);
    if (backend === "help") {
      console.log(usage());
      return 0;
    }

    const manifest = SDK_MANIFESTS[backend];
    verifyManifest(manifest);

    const exitCode = runInstall(manifest);
    if (exitCode !== 0) {
      console.error(
        `prepare-sdk: bun install failed with exit code ${exitCode}; ${backend} was not prepared`,
      );
      return exitCode;
    }

    console.log(
      `prepare-sdk: prepared ${manifest.sdkPackage}@${manifest.sdkVersion} for ${backend}. Runs must not call this script.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`prepare-sdk: ${error.message}`);
      console.error(usage());
      return 1;
    }
    if (error instanceof PrepareSdkError) {
      console.error(`prepare-sdk: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

process.exitCode = main(process.argv.slice(2));
