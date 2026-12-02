#!/usr/bin/env bun
/**
 * Operator-only SDK preparation for base-action.
 *
 * Prepares every pinned backend SDK from the single manifest and lockfile
 * committed in base-action, so a machine can run any backend offline. It is
 * never part of an execution: a preinstalled (or any other) agent run must
 * neither download nor upgrade an SDK, and nothing under `src/` imports this
 * file.
 *
 * Usage: bun run base-action/scripts/prepare-sdk.ts <claude|codex|codebuddy>
 *
 * The `<backend>` argument is kept for compatibility with existing operator
 * commands. It is validated but does not limit the install: one base-action
 * install prepares all three pinned SDKs together, so no per-backend
 * manifest/lock directory is used or assumed.
 *
 * All three pins are re-checked against base-action/package.json before the
 * install, so a run cannot install a version this repository has not pinned.
 * The install always uses the committed lockfile (`--frozen-lockfile`), skips
 * package lifecycle scripts (`--ignore-scripts`) and omits optional
 * dependencies (`--omit optional`).
 *
 * One install covers all three backends, with different package contents:
 *
 * - Claude's optional per-platform Claude Agent SDK package carries a bundled
 *   CLI binary that stays out, since every run passes an explicit Claude Code
 *   executable path.
 * - The `codex` CLI binary is a separate optional platform package and is not
 *   installed here; only the Codex SDK package is prepared.
 * - The complete upstream `@tencent-ai/agent-sdk` package ships the CodeBuddy
 *   CLI itself. Nothing is stripped from that package; this step is
 *   preparation, not the preinstalled execution path.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKEND_CANDIDATES, type BackendId } from "../src/backends/registry";

interface SdkPin {
  readonly backend: BackendId;
  readonly sdkPackage: string;
  /** Exact version this repository validated against a backend CLI. */
  readonly sdkVersion: string;
}

const BASE_ACTION_DIR = join(import.meta.dir, "..");

const BACKEND_IDS = ["claude", "codex", "codebuddy"] as const;

/**
 * Every candidate pin owned by base-action's single dependency manifest. The
 * list is fixed here so the preparation step cannot silently select a subset.
 */
export const SDK_PINS: readonly SdkPin[] = Object.freeze(
  BACKEND_IDS.map((backend) => {
    const candidate = BACKEND_CANDIDATES[backend];
    return Object.freeze({
      backend,
      sdkPackage: candidate.sdkPackage,
      sdkVersion: candidate.sdkVersion,
    });
  }),
);

/**
 * What the one unified install does and does not contain. Kept in one place so
 * every compatibility invocation reports the same preparation scope.
 */
const CONTENTS =
  "one base-action install: the optional Claude platform CLI binary is omitted; the Codex CLI is a separate optional platform package and is not installed; the CodeBuddy package includes its CLI and is not stripped";

export const INSTALL_ARGS = [
  "install",
  "--frozen-lockfile",
  "--ignore-scripts",
  "--omit",
  "optional",
] as const;

export class PrepareSdkError extends Error {}

/** Bad command line, where the usage text is the useful part of the message. */
export class UsageError extends PrepareSdkError {}

function isBackendId(value: string): value is BackendId {
  return (BACKEND_IDS as readonly string[]).includes(value);
}

function usage(): string {
  const pins = SDK_PINS.map(
    (pin) => `  ${pin.backend.padEnd(10)} ${pin.sdkPackage}@${pin.sdkVersion}`,
  ).join("\n");
  return [
    "Usage: bun run base-action/scripts/prepare-sdk.ts <backend>",
    "",
    "Operator preparation only. One base-action install prepares all three",
    "pinned SDKs from the committed manifest and lockfile so later runs need",
    "no download. The <backend> argument is kept for compatibility; it does",
    "not limit which SDKs are installed. A preinstalled run never calls this",
    "script.",
    "",
    "Backends (exactly one requested for compatibility; all three prepared):",
    pins,
  ].join("\n");
}

/** Returns the requested backend, or "help" when help was requested. */
export function selectBackend(args: readonly string[]): BackendId | "help" {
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

/**
 * Checks the single base-action manifest and lockfile, then every pinned SDK
 * version. A missing lockfile, missing package or mismatched pin fails before
 * any install starts.
 */
export function verifySdkPins(): void {
  const manifestPath = join(BASE_ACTION_DIR, "package.json");
  if (!existsSync(manifestPath)) {
    throw new PrepareSdkError(`manifest ${manifestPath} does not exist`);
  }
  if (!existsSync(join(BASE_ACTION_DIR, "bun.lock"))) {
    throw new PrepareSdkError(
      `${BASE_ACTION_DIR} has no bun.lock; --frozen-lockfile cannot run`,
    );
  }

  for (const pin of SDK_PINS) {
    const declared = readDeclaredVersion(BASE_ACTION_DIR, pin.sdkPackage);
    if (declared !== pin.sdkVersion) {
      throw new PrepareSdkError(
        `${pin.sdkPackage} is declared as ${declared} in ${BASE_ACTION_DIR} but this repository pins ${pin.sdkVersion}`,
      );
    }
  }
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

function runInstall(requestedBackend: BackendId): number {
  if (typeof Bun === "undefined") {
    throw new PrepareSdkError("run this script with Bun");
  }

  console.log(
    `prepare-sdk: requested backend ${requestedBackend} (compatibility argument; one install prepares all pinned SDKs)`,
  );
  console.log(`prepare-sdk: manifest ${BASE_ACTION_DIR}`);
  for (const pin of SDK_PINS) {
    console.log(
      `prepare-sdk: pin ${pin.backend} ${pin.sdkPackage}@${pin.sdkVersion}`,
    );
  }
  console.log(`prepare-sdk: contents ${CONTENTS}`);
  console.log(`prepare-sdk: bun ${INSTALL_ARGS.join(" ")}`);

  const result = Bun.spawnSync({
    cmd: [process.execPath, ...INSTALL_ARGS],
    cwd: BASE_ACTION_DIR,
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

    verifySdkPins();

    const exitCode = runInstall(backend);
    if (exitCode !== 0) {
      console.error(
        `prepare-sdk: bun install failed with exit code ${exitCode}; no pinned SDK was prepared`,
      );
      return exitCode;
    }

    console.log(
      `prepare-sdk: prepared all three pinned SDKs for base-action (requested ${backend}). Runs must not call this script.`,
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

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
