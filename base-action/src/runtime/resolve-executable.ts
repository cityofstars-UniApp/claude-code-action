import {
  constants,
  accessSync,
  openSync,
  closeSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, extname, isAbsolute } from "node:path";
import { getBackendCandidate, type BackendId } from "../backends/registry";
import type { InstallationSpec } from "../contracts";

export type ExecutableResolutionErrorCode =
  | "INSTALLER_UNAVAILABLE"
  | "INVALID_EXECUTABLE"
  | "CLI_PIN_MISMATCH"
  | "NODE_PATH_REQUIRED";

export class ExecutableResolutionError extends Error {
  constructor(readonly code: ExecutableResolutionErrorCode) {
    super(
      {
        INSTALLER_UNAVAILABLE: "Managed runtime installation is unavailable",
        INVALID_EXECUTABLE:
          "Host executable is not an accessible absolute file",
        CLI_PIN_MISMATCH: "Host CLI version does not match the registry pin",
        NODE_PATH_REQUIRED:
          "JavaScript entry requires an explicitly confirmed host Node executable",
      }[code],
    );
    this.name = "ExecutableResolutionError";
  }
}

export interface ResolveExecutableOptions {
  readonly backend: BackendId;
  readonly installation: InstallationSpec;
  readonly entry?: { readonly kind: "native" | "node-script" };
  /** Host attestation, never inferred from PATH, a shebang or process.execPath. */
  readonly hostNode?: { readonly path: string; readonly confirmed: true };
}

export interface ResolvedExecutable {
  readonly backend: BackendId;
  readonly executablePath: string;
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly requiresNode: boolean;
  readonly version: string;
  /** A declared pin is not binary-version or protocol qualification. */
  readonly versionEvidence: "host-declared-registry-pin";
}

const RESOLVED = new WeakSet<object>();
const JS_EXTENSIONS = new Set([".js", ".cjs", ".mjs"]);
const SHIM_EXTENSIONS = new Set([".cmd", ".bat", ".ps1", ".sh", ".bash"]);

export function isResolvedExecutable(
  value: unknown,
): value is ResolvedExecutable {
  return typeof value === "object" && value !== null && RESOLVED.has(value);
}

function checkedFile(path: unknown, executable: boolean): string {
  if (typeof path !== "string" || path.includes("\0") || !isAbsolute(path)) {
    throw new ExecutableResolutionError("INVALID_EXECUTABLE");
  }
  const real = realpathSync(path);
  if (!statSync(real).isFile())
    throw new ExecutableResolutionError("INVALID_EXECUTABLE");
  accessSync(real, constants.R_OK | (executable ? constants.X_OK : 0));
  return real;
}

function nativeFile(path: string): void {
  const extension = extname(path).toLowerCase();
  if (
    SHIM_EXTENSIONS.has(extension) ||
    JS_EXTENSIONS.has(extension) ||
    (process.platform === "win32" && extension !== ".exe")
  )
    throw new ExecutableResolutionError("INVALID_EXECUTABLE");
  // Even an extensionless POSIX shell shim must not become a native entry.
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(2);
    readSync(fd, header, 0, 2, 0);
    if (header.toString() === "#!")
      throw new ExecutableResolutionError("INVALID_EXECUTABLE");
  } finally {
    closeSync(fd);
  }
}

/** Offline filesystem checks only: no CLI execution, SDK resolution, install or PATH lookup. */
export function resolveExecutable(
  options: ResolveExecutableOptions,
): ResolvedExecutable {
  try {
    if (options.installation.policy !== "preinstalled") {
      throw new ExecutableResolutionError("INSTALLER_UNAVAILABLE");
    }
    const pin = getBackendCandidate(options.backend).cliVersion;
    if (options.installation.version !== pin)
      throw new ExecutableResolutionError("CLI_PIN_MISMATCH");
    const requiresNode = options.entry?.kind === "node-script";
    if (
      options.entry !== undefined &&
      !["native", "node-script"].includes(options.entry.kind)
    ) {
      throw new ExecutableResolutionError("INVALID_EXECUTABLE");
    }
    const executablePath = checkedFile(
      options.installation.executablePath,
      !requiresNode,
    );
    let command = executablePath;
    if (requiresNode) {
      if (!JS_EXTENSIONS.has(extname(executablePath).toLowerCase())) {
        throw new ExecutableResolutionError("INVALID_EXECUTABLE");
      }
      if (options.hostNode?.confirmed !== true)
        throw new ExecutableResolutionError("NODE_PATH_REQUIRED");
      command = checkedFile(options.hostNode.path, true);
      if (!["node", "node.exe"].includes(basename(command).toLowerCase())) {
        throw new ExecutableResolutionError("NODE_PATH_REQUIRED");
      }
      nativeFile(command);
    } else {
      nativeFile(executablePath);
    }
    const resolved: ResolvedExecutable = Object.freeze({
      backend: options.backend,
      executablePath,
      command,
      prefixArgs: Object.freeze(requiresNode ? [executablePath] : []),
      requiresNode,
      version: pin,
      versionEvidence: "host-declared-registry-pin",
    });
    RESOLVED.add(resolved);
    return resolved;
  } catch (error) {
    if (error instanceof ExecutableResolutionError) throw error;
    throw new ExecutableResolutionError("INVALID_EXECUTABLE");
  }
}
