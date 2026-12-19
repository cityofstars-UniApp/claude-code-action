import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { spawnIsolatedCli } from "../../base-action/src/runtime/isolated-cli";
import { WorkflowRuntimeError } from "./workflow-runtime";

const REGISTRY = "https://registry.npmjs.org";
const LOCKFILE = "bun.lock";
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGES = 4096;
const INSTALL_TIMEOUT_MS = 600_000;
export const GENERATED_DEPENDENCY_DIRECTORIES = [
  "node_modules",
  ".bun",
  ".npm",
  ".pnpm-store",
  ".yarn",
  ".cache",
] as const;

type Failure =
  | "missing-lockfile"
  | "unsupported-lockfile"
  | "unsafe-tree"
  | "install-failed"
  | "timeout"
  | "cancelled"
  | "cleanup-failed";
export interface DependencyPreparationEvidence {
  readonly manager: "bun";
  readonly lockfile: typeof LOCKFILE;
  readonly lockfileSha256?: string;
  readonly durationMs: number;
  readonly status: "installed" | "failed";
  readonly failure?: Failure;
  readonly cleanup: "succeeded" | "failed";
}

const PACKAGE_NAME = "(?:@[a-z0-9_-][a-z0-9_.-]*/)?[a-z0-9_-][a-z0-9_.-]*";
const PACKAGE = new RegExp(`^${PACKAGE_NAME}$`, "i");
const RESOLUTION = new RegExp(
  `^(${PACKAGE_NAME})@(\\d+\\.\\d+\\.\\d+(?:-[a-z0-9.-]+)?(?:\\+[a-z0-9.-]+)?)$`,
  "i",
);
const RANGE = new RegExp(
  `^(?:npm:${PACKAGE_NAME}@)?[0-9xX*~^<>=|.+ a-z-]+$`,
  "i",
);

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error();
  return value as Record<string, unknown>;
}

function dependencyTable(value: unknown) {
  const table = object(value);
  for (const [name, range] of Object.entries(table)) {
    if (!PACKAGE.test(name) || typeof range !== "string" || !RANGE.test(range))
      throw new Error();
  }
  return table;
}

function validateInputs(manifestText: string, lockText: string) {
  const manifest = object(JSON.parse(manifestText));
  // The install never reads repository config, lifecycle scripts, patch files,
  // local packages, or workspace members. Bun still verifies the frozen lock.
  const installManifest: Record<string, unknown> = {};
  for (const key of ["name", "version"] as const) {
    if (key in manifest) {
      if (typeof manifest[key] !== "string") throw new Error();
      installManifest[key] = manifest[key];
    }
  }
  for (const key of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    if (key in manifest) installManifest[key] = dependencyTable(manifest[key]);
  }
  if (
    ["workspaces", "overrides", "resolutions", "patchedDependencies"].some(
      (key) => key in manifest,
    )
  )
    throw new Error();
  const lock = object(Bun.JSONC.parse(lockText));
  const workspaces = Object.keys(object(lock.workspaces));
  if (
    lock.lockfileVersion !== 1 ||
    ![0, 1, undefined].includes(lock.configVersion as number | undefined) ||
    Object.keys(lock).some(
      (key) =>
        ![
          "lockfileVersion",
          "configVersion",
          "workspaces",
          "packages",
        ].includes(key),
    ) ||
    workspaces.length !== 1 ||
    workspaces[0] !== ""
  )
    throw new Error();
  const resolutions = Object.values(object(lock.packages));
  if (resolutions.length > MAX_PACKAGES) throw new Error();
  const tarballs = new Set<string>();
  for (const entry of resolutions) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 4 ||
      entry[1] !== "" ||
      typeof entry[0] !== "string" ||
      typeof entry[3] !== "string" ||
      !/^sha512-[a-zA-Z0-9+/]{86}==$/.test(entry[3])
    )
      throw new Error();
    const match = RESOLUTION.exec(entry[0]);
    if (!match) throw new Error();
    const name = match[1]!;
    const version = match[2]!;
    tarballs.add(`/${name}/-/${name.split("/").at(-1)}-${version}.tgz`);
  }
  return { installManifest, tarballs };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readInput(path: string): Promise<string> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_INPUT_BYTES) throw new Error();
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await handle.readFile(),
    );
  } finally {
    await handle.close();
  }
}

async function validateInstalledTree(root: string, signal: AbortSignal) {
  if (!(await lstat(root)).isDirectory()) throw new Error();
  const pending = [root];
  while (pending.length > 0) {
    signal.throwIfAborted();
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isSymbolicLink()) {
        if (isAbsolute(await readlink(path))) throw new Error();
        const target = relative(root, await realpath(path));
        if (target === ".." || target.startsWith(`..${sep}`)) throw new Error();
      } else if (!entry.isFile()) throw new Error();
    }
  }
}

const BUN_WRAPPER = `#!/bin/sh
for arg do
  case "$arg" in
    --no-env-file|--config=*|--tsconfig-override=*) continue ;;
    --version) exec /agent/dependency-tools/bun --version ;;
    -*) break ;;
    test|run|*.ts|*.js|*.mjs|*.cjs) exec /agent/dependency-tools/bun --no-install "$@" ;;
    *) break ;;
  esac
done
echo 'Bun package management is disabled in this workspace.' >&2
exit 64
`;

export async function prepareImplementationDependencies(input: {
  readonly workspace: string;
  readonly workflowSignal: AbortSignal;
  readonly record: (evidence: DependencyPreparationEvidence) => void;
  readonly fetchTarball?: typeof fetch;
  readonly timeoutMs?: number;
  readonly removeScratch?: (path: string) => Promise<void>;
}): Promise<void> {
  const started = performance.now();
  const timeout = AbortSignal.timeout(input.timeoutMs ?? INSTALL_TIMEOUT_MS);
  const signal = AbortSignal.any([input.workflowSignal, timeout]);
  const stage = dirname(input.workspace);
  let scratch: string | undefined;
  let digest: string | undefined;
  let failure: Failure | undefined;
  let category: Failure = "unsafe-tree";
  let cleanup: DependencyPreparationEvidence["cleanup"] = "succeeded";
  try {
    signal.throwIfAborted();
    const destination = join(input.workspace, "node_modules");
    if (await exists(destination)) throw new Error();
    category = "unsupported-lockfile";
    for (const name of [
      "bun.lockb",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "deno.lock",
    ]) {
      if (await exists(join(input.workspace, name))) throw new Error();
    }
    const lockPath = join(input.workspace, LOCKFILE);
    if (!(await exists(lockPath))) {
      category = "missing-lockfile";
      throw new Error();
    }
    const lock = await readInput(lockPath);
    digest = createHash("sha256").update(lock).digest("hex");
    const { installManifest, tarballs } = validateInputs(
      await readInput(join(input.workspace, "package.json")),
      lock,
    );
    category = "install-failed";
    scratch = await mkdtemp(join(stage, "deps-"));
    const work = join(scratch, "work");
    const home = join(scratch, "home");
    const tools = join(stage, "dependency-tools");
    const runtime = join(scratch, "runtime");
    await mkdir(work, { mode: 0o700 });
    await mkdir(home, { mode: 0o700 });
    await mkdir(runtime, { mode: 0o700 });
    await mkdir(join(tools, "bin"), { recursive: true, mode: 0o700 });
    const bun = join(tools, "bun");
    await copyFile(process.execPath, bun, constants.COPYFILE_EXCL);
    await chmod(bun, 0o500);
    await writeFile(join(tools, "bin", "bun"), BUN_WRAPPER, {
      mode: 0o500,
      flag: "wx",
    });
    const runner = join(runtime, "install.ts");
    // Keep the installer's entry point out of the later Agent tools mount.
    await copyFile(
      join(import.meta.dir, "dependency-install-sandbox.ts"),
      runner,
    );
    await writeFile(join(work, LOCKFILE), lock);
    await writeFile(
      join(work, "package.json"),
      JSON.stringify(installManifest),
    );
    const socketDirectory = await open(
      work,
      constants.O_DIRECTORY | constants.O_RDONLY,
    );
    try {
      const broker = Bun.serve({
        unix: `/proc/self/fd/${socketDirectory.fd}/registry.sock`,
        async fetch(request) {
          const url = new URL(request.url);
          try {
            const path = decodeURIComponent(url.pathname);
            if (request.method !== "GET" || url.search || !tarballs.has(path))
              return new Response(null, { status: 403 });
            const response = await (input.fetchTarball ?? fetch)(
              `${REGISTRY}${path}`,
              { redirect: "error", signal },
            );
            if (!response.ok) {
              await response.body?.cancel();
              return new Response(null, { status: 502 });
            }
            const length = response.headers.get("content-length");
            return new Response(response.body, {
              headers:
                length !== null && !response.headers.has("content-encoding")
                  ? { "content-length": length }
                  : undefined,
            });
          } catch {
            return new Response(null, { status: 502 });
          }
        },
      });
      try {
        signal.throwIfAborted();
        // Use a separate read-only runtime mount. The cache is private to home.
        await copyFile(bun, join(runtime, "bun"));
        const child = spawnIsolatedCli({
          offline: true,
          workspace: work,
          workspaceTarget: "/agent/install",
          readOnly: false,
          home,
          runtimeDir: runtime,
          command: join(runtime, "bun"),
          args: ["--no-env-file", runner],
          env: { BUN_CONFIG_NO_TELEMETRY: "1", CI: "1" },
        });
        child.process.stdin.end();
        child.process.stdout.resume();
        child.process.stderr.resume();
        const abort = () => {
          void child.terminate().catch(() => {});
        };
        let onAbort!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
          onAbort = () => {
            abort();
            reject(signal.reason);
          };
        });
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          if (signal.aborted) onAbort();
          if ((await Promise.race([child.exited, cancelled])).code !== 0)
            throw new Error();
          signal.throwIfAborted();
        } finally {
          signal.removeEventListener("abort", onAbort);
          try {
            await child.terminate();
          } catch {
            cleanup = "failed";
            failure = "cleanup-failed";
            throw new Error();
          }
        }
      } finally {
        await broker.stop(true);
      }
    } finally {
      await socketDirectory.close();
    }
    category = "unsafe-tree";
    const installed = join(work, "node_modules");
    if (tarballs.size === 0) await mkdir(installed, { recursive: true });
    await validateInstalledTree(installed, signal);
    for (const table of [
      installManifest.dependencies,
      installManifest.devDependencies,
    ]) {
      if (table === undefined) continue;
      for (const name of Object.keys(object(table))) {
        if (!(await lstat(join(installed, name))).isDirectory())
          throw new Error();
      }
    }
    signal.throwIfAborted();
    await rename(installed, destination);
  } catch {
    failure ??= input.workflowSignal.aborted
      ? "cancelled"
      : timeout.aborted
        ? "timeout"
        : category;
  } finally {
    const remove = (path: string) => rm(path, { recursive: true, force: true });
    const cleanupFailed = () => {
      cleanup = "failed";
      failure = "cleanup-failed";
    };
    if (scratch !== undefined)
      await (input.removeScratch ?? remove)(scratch).catch(cleanupFailed);
    if (failure !== undefined || signal.aborted) {
      failure ??= input.workflowSignal.aborted ? "cancelled" : "timeout";
      await Promise.all([
        remove(input.workspace).catch(cleanupFailed),
        remove(join(stage, "dependency-tools")).catch(cleanupFailed),
      ]);
    }
    input.record({
      manager: "bun",
      lockfile: LOCKFILE,
      lockfileSha256: digest,
      status: failure === undefined ? "installed" : "failed",
      durationMs: Math.round(performance.now() - started),
      failure,
      cleanup,
    });
  }
  if (failure !== undefined) {
    throw new WorkflowRuntimeError(
      "DEPENDENCY_PREPARATION_FAILED",
      "context",
      `Locked Bun dependency preparation failed (${failure}).`,
    );
  }
}
