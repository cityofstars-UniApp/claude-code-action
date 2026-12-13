/**
 * Fixed candidate registry for the Claude, Codex, CodeBuddy and local Fake backends.
 *
 * Every version entry is a candidate pin. It records the SDK/CLI pair this
 * checkout is pointed at, not a verified support claim. Every
 * OS/backend/profile combination stays `candidate` (and Windows persistence
 * and process-tree control stay `unsupported`) until the qualification
 * evidence required by docs/history/2026-12-01-multi-cli-architecture/MULTI_CLI_ARCHITECTURE.md exists.
 *
 * `resolveSdkModule()` only inspects packages that are already installed. It
 * never downloads, installs, spawns a CLI, switches backends or falls back to
 * another package location. A missing or unexpected package is an error.
 */
import { existsSync, readFileSync, realpathSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { fileURLToPath } from "url";

export type BackendId = "claude" | "codex" | "codebuddy" | "fake";

export type AgentPlatform = "linux" | "win32";

export type PolicyProfile =
  | "read-only"
  | "workspace-write"
  | "external-sandbox";

/**
 * `candidate` means the pin or control has not been exercised against a real
 * backend. `unsupported` means the current implementation deliberately does
 * not offer the control.
 */
export type VerificationState = "candidate" | "verified" | "unsupported";

/**
 * Every backend's SDK is resolved as a normal dependency of the distribution
 * package that owns it, so one install layout describes all three backends.
 * There is no per-backend runtime directory and no second layout to select.
 */
export type SdkLocation = "dependency" | "builtin";

export interface BackendVersionCandidate {
  readonly backend: BackendId;
  readonly sdkPackage: string;
  readonly sdkVersion: string;
  readonly cliVersion: string;
  readonly sdkLocation: SdkLocation;
  readonly evidence: readonly string[];
}

export interface BackendSupportEntry {
  readonly backend: BackendId;
  readonly platform: AgentPlatform;
  readonly profile: PolicyProfile;
  readonly status: "candidate";
  readonly verified: false;
  readonly realControlVerified: false;
  readonly persistence: VerificationState;
  readonly processTreeControl: VerificationState;
  readonly notes: readonly string[];
}

export interface ResolvedSdkModule {
  readonly backend: BackendId;
  readonly modulePath: string;
  /** The candidate's `sdkPackage`, read back from the resolved package. */
  readonly packageName: string;
  readonly version: string;
}

export type SdkResolutionErrorCode =
  | "INVALID_BACKEND"
  | "INVALID_TRUSTED_ROOT"
  | "SDK_NOT_FOUND"
  | "SDK_MANIFEST_NOT_FOUND"
  | "SDK_MANIFEST_INVALID"
  | "SDK_NAME_MISMATCH"
  | "SDK_VERSION_MISMATCH";

/**
 * Typed failure for SDK resolution. Messages contain package names and paths
 * only; they never include credentials or process output.
 */
export class SdkResolutionError extends Error {
  readonly code: SdkResolutionErrorCode;

  constructor(
    code: SdkResolutionErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SdkResolutionError";
    this.code = code;
  }
}

const BACKEND_IDS: readonly BackendId[] = [
  "claude",
  "codex",
  "codebuddy",
  "fake",
];

const PLATFORMS: readonly AgentPlatform[] = ["linux", "win32"];

const PROFILES: readonly PolicyProfile[] = [
  "read-only",
  "workspace-write",
  "external-sandbox",
];

/**
 * Candidate pins only. The CodeBuddy SDK's bundled `cli/package.json` was
 * audited and matches the observed global CLI version, but none of these
 * pairs has been run against a model or a real runner yet. Each pin lives in
 * the owning distribution package's `dependencies`, exactly like Claude's.
 */
export const BACKEND_CANDIDATES: Readonly<
  Record<BackendId, BackendVersionCandidate>
> = Object.freeze({
  claude: Object.freeze({
    backend: "claude",
    sdkPackage: "@anthropic-ai/claude-agent-sdk",
    sdkVersion: "0.3.333",
    cliVersion: "2.1.333",
    sdkLocation: "dependency",
    evidence: Object.freeze([
      "local-cli-version-observed",
      "sdk-cli-compatibility-unverified",
    ]),
  }),
  codex: Object.freeze({
    backend: "codex",
    sdkPackage: "@openai/codex-sdk",
    sdkVersion: "0.172.0",
    cliVersion: "0.172.0",
    sdkLocation: "dependency",
    evidence: Object.freeze([
      "local-cli-version-observed",
      "sdk-cli-compatibility-unverified",
    ]),
  }),
  codebuddy: Object.freeze({
    backend: "codebuddy",
    sdkPackage: "@tencent-ai/agent-sdk",
    sdkVersion: "0.3.308",
    cliVersion: "2.188.0",
    sdkLocation: "dependency",
    evidence: Object.freeze([
      "local-cli-version-observed",
      "bundled-cli-manifest-version-match",
      "sdk-cli-compatibility-unverified",
    ]),
  }),
  fake: Object.freeze({
    backend: "fake",
    sdkPackage: "builtin:local-fake",
    sdkVersion: "1",
    cliVersion: "local-fake@1",
    sdkLocation: "builtin",
    evidence: Object.freeze(["local-deterministic-test-backend"]),
  }),
});

function buildSupportMatrix(): readonly BackendSupportEntry[] {
  const entries: BackendSupportEntry[] = [];

  for (const backend of BACKEND_IDS) {
    for (const platform of PLATFORMS) {
      for (const profile of PROFILES) {
        const windows = platform === "win32";
        entries.push(
          Object.freeze({
            backend,
            platform,
            profile,
            status: "candidate",
            verified: false,
            realControlVerified: false,
            persistence: windows ? "unsupported" : "candidate",
            processTreeControl: windows ? "unsupported" : "candidate",
            notes: windows
              ? Object.freeze([
                  "windows-persistence-unsupported",
                  "windows-process-tree-control-unsupported",
                ])
              : Object.freeze([]),
          }),
        );
      }
    }
  }

  return Object.freeze(entries);
}

/**
 * OS/backend/profile candidate matrix. No entry is verified, and no entry
 * claims that a real policy control is enforced.
 */
export const BACKEND_SUPPORT_MATRIX: readonly BackendSupportEntry[] =
  buildSupportMatrix();

const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));

/**
 * The package root of this checked-in base-action source layout. It is the
 * default for a directly used base-action only; the root action passes its own
 * distribution root explicitly. A caller can pass a different trusted root, for
 * example an installed mirror or an offline test fixture, but that root must
 * use the same `node_modules` layout.
 */
const DEFAULT_BASE_ACTION_ROOT = resolve(MODULE_DIRECTORY, "..", "..");

export function getBackendCandidate(
  backend: BackendId,
): BackendVersionCandidate {
  const candidate = BACKEND_CANDIDATES[backend];
  if (!candidate) {
    throw new SdkResolutionError(
      "INVALID_BACKEND",
      `Unknown backend: ${String(backend)}`,
    );
  }
  return candidate;
}

export function getBackendSupport(
  backend: BackendId,
  platform: AgentPlatform,
  profile: PolicyProfile,
): BackendSupportEntry {
  for (const entry of BACKEND_SUPPORT_MATRIX) {
    if (
      entry.backend === backend &&
      entry.platform === platform &&
      entry.profile === profile
    ) {
      return entry;
    }
  }

  throw new Error(
    `Unknown backend support combination: ${backend}/${platform}/${profile}`,
  );
}

/**
 * Resolves an already-installed SDK package for `backend`.
 *
 * All three backends are looked up as a normal dependency of the distribution
 * package that owns them, that is
 * `<packageRoot>/node_modules/<sdkPackage>`. Upward module resolution is
 * deliberately rejected so a missing dependency cannot silently use a copy from
 * a parent directory, another package or a caller-provided location.
 *
 * The entry point is read from the installed package's own manifest: the root
 * `exports` entry resolved through the first usable condition, then the legacy
 * `module` and `main` fields. `createRequire().resolve()` cannot stand in for
 * that, because it resolves under CommonJS conditions and therefore fails for
 * a package whose `exports` map publishes only `import` and `types` — which is
 * exactly `@openai/codex-sdk` 0.172.0. Bun's two-argument
 * `import.meta.resolve()` did not return during verification, so this module
 * does not rely on it; reading the manifest is the supported route. Reading
 * the manifest also keeps the pin check independent of an `exports` map that
 * hides `package.json`.
 *
 * Links are followed, then checked. `node_modules` may be a link only when it
 * still resolves inside the distribution package, and the SDK package may be a
 * link only when it still resolves inside that `node_modules`. That second rule
 * keeps Bun's install layout usable — Bun stores packages under
 * `node_modules/.bun` and links the package name into place — while a package
 * directory (or junction) that points outside the dependency tree is rejected
 * even when it carries a valid name and version. The manifest and the entry
 * file are checked the same way: their real paths must stay inside the
 * canonical package, so a linked manifest or entry cannot substitute external
 * content. The returned `modulePath` is the canonical entry, not the link.
 *
 * `trustedRoot` replaces the base-action package root and must be absolute.
 * The root action passes its own distribution root; a directly used
 * base-action keeps the default. Any missing package, undeclared entry, entry
 * outside the owning package, linked layout outside the distribution, wrong
 * package name or version other than the candidate pin throws
 * `SdkResolutionError`.
 */
export function resolveSdkModule(
  backend: BackendId,
  trustedRoot?: string,
): ResolvedSdkModule {
  const candidate = getBackendCandidate(backend);
  if (candidate.sdkLocation !== "dependency") {
    throw new SdkResolutionError(
      "INVALID_BACKEND",
      `${backend} uses a builtin runtime and has no SDK module`,
    );
  }
  const anchor = getResolutionAnchor(trustedRoot);
  const nodeModulesRoot = join(anchor, "node_modules");

  // `node_modules` may be a link (a mirrored install is allowed to do that),
  // but only into the distribution package it belongs to. A link to any other
  // tree would let that tree provide every pinned SDK.
  const canonicalNodeModulesRoot = canonicalPath(nodeModulesRoot);
  if (!isInside(canonicalPath(anchor), canonicalNodeModulesRoot)) {
    throw new SdkResolutionError(
      "SDK_NOT_FOUND",
      `The dependency layout for ${backend} at ${nodeModulesRoot} resolves outside the distribution package ${anchor}`,
    );
  }

  const packageRoot = join(nodeModulesRoot, ...candidate.sdkPackage.split("/"));

  if (!existsSync(packageRoot)) {
    throw new SdkResolutionError(
      "SDK_NOT_FOUND",
      `Unable to find ${candidate.sdkPackage} for ${backend} at the dependency layout ${packageRoot}`,
    );
  }

  // The package itself may be a link, as long as it resolves inside the same
  // canonical `node_modules`. A package linked from anywhere else is an
  // injected copy regardless of the name and version it declares.
  const canonicalPackageRoot = canonicalPath(packageRoot);
  if (!isInside(canonicalNodeModulesRoot, canonicalPackageRoot)) {
    throw new SdkResolutionError(
      "SDK_NOT_FOUND",
      `The package ${candidate.sdkPackage} for ${backend} at ${packageRoot} resolves outside the dependency layout ${nodeModulesRoot}`,
    );
  }

  const manifestPath = join(packageRoot, "package.json");
  assertManifestInsidePackage(manifestPath, canonicalPackageRoot, candidate);

  const manifest = readCandidateManifest(manifestPath, candidate);

  const declaredEntry = findDeclaredEntry(manifest);
  if (declaredEntry === undefined) {
    throw new SdkResolutionError(
      "SDK_MANIFEST_INVALID",
      `The manifest for ${candidate.sdkPackage} for ${backend} declares no usable module entry`,
    );
  }

  const entryPath = resolve(packageRoot, declaredEntry);
  if (!isInside(packageRoot, entryPath)) {
    throw new SdkResolutionError(
      "SDK_NOT_FOUND",
      `The declared entry of ${candidate.sdkPackage} for ${backend} is outside the owning package at ${packageRoot}`,
    );
  }
  if (!existsSync(entryPath)) {
    throw new SdkResolutionError(
      "SDK_NOT_FOUND",
      `The declared entry of ${candidate.sdkPackage} for ${backend} does not exist at ${entryPath}`,
    );
  }

  // Return the canonical target so a link inside the package (or Bun's store)
  // resolves to the real file, and reject an entry link that leaves the
  // canonical package even though its lexical path was inside.
  const modulePath = canonicalExistingPath(entryPath);
  if (modulePath === undefined || !isInside(canonicalPackageRoot, modulePath)) {
    throw new SdkResolutionError(
      "SDK_NOT_FOUND",
      `The declared entry of ${candidate.sdkPackage} for ${backend} at ${entryPath} resolves outside the owning package at ${canonicalPackageRoot}`,
    );
  }

  return {
    backend,
    modulePath,
    packageName: candidate.sdkPackage,
    version: manifest.version,
  };
}

/**
 * Requires the real path of an existing manifest to stay inside the canonical
 * package root. A manifest that links outside could publish another package's
 * name, version and entry while the package directory itself looks legitimate.
 * A missing manifest is left to `readCandidateManifest()`, which reports the
 * dedicated `SDK_MANIFEST_NOT_FOUND`.
 */
function assertManifestInsidePackage(
  manifestPath: string,
  canonicalPackageRoot: string,
  candidate: BackendVersionCandidate,
): void {
  if (!existsSync(manifestPath)) {
    return;
  }

  const canonicalManifestPath = canonicalExistingPath(manifestPath);
  if (
    canonicalManifestPath === undefined ||
    !isInside(canonicalPackageRoot, canonicalManifestPath)
  ) {
    throw new SdkResolutionError(
      "SDK_MANIFEST_NOT_FOUND",
      `The package.json for ${candidate.sdkPackage} at ${manifestPath} resolves outside the owning package at ${canonicalPackageRoot}`,
    );
  }
}

/**
 * The distribution package root whose `node_modules` owns the pinned SDKs. One
 * layout serves every backend; a caller can pass its own trusted root, which
 * must be an absolute path, but nothing selects another directory.
 */
function getResolutionAnchor(trustedRoot: string | undefined): string {
  return trustedRoot === undefined
    ? DEFAULT_BASE_ACTION_ROOT
    : validateTrustedRoot(trustedRoot);
}

function validateTrustedRoot(trustedRoot: string): string {
  if (
    typeof trustedRoot !== "string" ||
    trustedRoot.length === 0 ||
    !isAbsolute(trustedRoot)
  ) {
    throw new SdkResolutionError(
      "INVALID_TRUSTED_ROOT",
      "The trusted SDK root must be a non-empty absolute path",
    );
  }

  return resolve(trustedRoot);
}

interface PackageManifest {
  readonly version: string;
  readonly module?: unknown;
  readonly main?: unknown;
  readonly exports?: unknown;
}

/**
 * Conditions tried, in order, when the root `exports` entry is a condition
 * object. `import` wins because every caller loads the result as an ES module;
 * `default` and `require` keep a CommonJS-only package usable instead of
 * failing outright, and `node` covers a runtime-specific entry.
 */
const ENTRY_CONDITIONS: readonly string[] = [
  "import",
  "node",
  "default",
  "require",
];

/** Guards against a self-referential `exports` condition object. */
const MAX_ENTRY_CONDITION_DEPTH = 8;

function readCandidateManifest(
  manifestPath: string,
  candidate: BackendVersionCandidate,
): PackageManifest {
  if (!existsSync(manifestPath)) {
    throw new SdkResolutionError(
      "SDK_MANIFEST_NOT_FOUND",
      `No package.json was found at ${manifestPath} for ${candidate.sdkPackage}`,
    );
  }

  const parsed = parseManifest(manifestPath);

  if (parsed.name !== candidate.sdkPackage) {
    throw new SdkResolutionError(
      "SDK_NAME_MISMATCH",
      `The manifest at ${manifestPath} declares ${String(parsed.name)}, not ${candidate.sdkPackage}`,
    );
  }

  if (typeof parsed.version !== "string" || parsed.version.length === 0) {
    throw new SdkResolutionError(
      "SDK_MANIFEST_INVALID",
      `The manifest at ${manifestPath} has no usable version`,
    );
  }
  if (parsed.version !== candidate.sdkVersion) {
    throw new SdkResolutionError(
      "SDK_VERSION_MISMATCH",
      `${candidate.sdkPackage} for ${candidate.backend} has version ${parsed.version}, expected candidate pin ${candidate.sdkVersion}`,
    );
  }

  return {
    version: parsed.version,
    module: parsed.module,
    main: parsed.main,
    exports: parsed.exports,
  };
}

function parseManifest(manifestPath: string): Record<string, unknown> {
  try {
    const text = readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      return parsed;
    }
  } catch (error) {
    throw new SdkResolutionError(
      "SDK_MANIFEST_INVALID",
      `The manifest at ${manifestPath} is not readable JSON`,
      { cause: error },
    );
  }

  throw new SdkResolutionError(
    "SDK_MANIFEST_INVALID",
    `The manifest at ${manifestPath} is not a JSON object`,
  );
}

/**
 * Picks the entry a caller can `import`. An `exports` map wins over the legacy
 * fields, exactly as a module loader would prefer it.
 */
function findDeclaredEntry(manifest: PackageManifest): string | undefined {
  if (manifest.exports !== undefined) {
    return pickEntryTarget(getRootExport(manifest.exports), 0);
  }
  if (typeof manifest.module === "string" && manifest.module.length > 0) {
    return manifest.module;
  }
  if (typeof manifest.main === "string" && manifest.main.length > 0) {
    return manifest.main;
  }

  return undefined;
}

function getRootExport(exportsField: unknown): unknown {
  if (typeof exportsField === "string") {
    return exportsField;
  }
  if (!isRecord(exportsField)) {
    return undefined;
  }
  if ("." in exportsField) {
    return exportsField["."];
  }

  // A conditions object without subpath keys also describes the root entry.
  const keys = Object.keys(exportsField);
  return keys.some((key) => !key.startsWith(".")) ? exportsField : undefined;
}

function pickEntryTarget(target: unknown, depth: number): string | undefined {
  if (depth > MAX_ENTRY_CONDITION_DEPTH) {
    return undefined;
  }
  if (typeof target === "string") {
    return target.length > 0 ? target : undefined;
  }
  if (!isRecord(target)) {
    return undefined;
  }

  for (const condition of ENTRY_CONDITIONS) {
    if (condition in target) {
      const picked = pickEntryTarget(target[condition], depth + 1);
      if (picked !== undefined) {
        return picked;
      }
    }
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInside(parent: string, child: string): boolean {
  const childRelative = relative(canonicalPath(parent), canonicalPath(child));

  return (
    childRelative.length > 0 &&
    childRelative !== ".." &&
    !childRelative.startsWith(`..${sep}`) &&
    !isAbsolute(childRelative)
  );
}

function canonicalPath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    // The package may not exist yet. The lexical path is enough to reject a
    // resolution that escaped the fixed layout.
    return resolve(target);
  }
}

/**
 * Canonical path of a path that is known to exist. Unlike `canonicalPath()`,
 * a realpath failure is reported instead of being replaced with the lexical
 * path: a link that cannot be followed must not be trusted. Every caller turns
 * `undefined` into a typed `SdkResolutionError`.
 */
function canonicalExistingPath(target: string): string | undefined {
  try {
    return realpathSync.native(target);
  } catch {
    return undefined;
  }
}
