import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { validateBranchName } from "./branch";
import { resolveSafeSymlinkTarget } from "./symlink-target";

const MAX_GIT_OUTPUT_BYTES = 512 * 1024 * 1024;

// These make Git act on `cwd`, rather than a repository inherited from a hook
// or an earlier shell command. Credential-related variables and host config are
// deliberately left in place so push can use the checkout's credentials.
const REPOSITORY_LOCATOR_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
] as const;

type GitOptions = {
  cwd: string;
  input?: Buffer | string;
  indexFile?: string;
  signal?: AbortSignal;
  maxOutputBytes?: number;
};

type TreeEntry = {
  mode: "100644" | "100755" | "120000" | "160000";
  oid: string;
  path: string;
};

export type AgentTaskChangesOptions = {
  cwd: string;
  workspace: string;
  baseSha: string;
  branch: string;
  signal?: AbortSignal;
};

type WorkspaceFile = {
  relativePath: string;
  absolutePath: string;
  executable: boolean;
};

function fail(message: string): never {
  throw new Error(`Agent task changes: ${message}`);
}

function abortError(): Error {
  const error = new Error("Agent task changes were aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

function gitPathForConfig(path: string): string {
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

function gitEnvironment(indexFile?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of REPOSITORY_LOCATOR_VARIABLES) delete env[name];
  env.GIT_TERMINAL_PROMPT = "0";
  if (indexFile !== undefined) env.GIT_INDEX_FILE = indexFile;
  // `cwd` is the already-resolved repository directory. Git otherwise rejects
  // runner-created checkouts on Windows as "dubious ownership".
  env.GIT_CONFIG_COUNT = env.GIT_CONFIG_COUNT ?? "0";
  return env;
}

function runGit(args: string[], options: GitOptions): Promise<Buffer> {
  throwIfAborted(options.signal);

  const cwd = options.cwd;
  const commandArgs = [
    "-c",
    `safe.directory=${gitPathForConfig(cwd)}`,
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    ...args,
  ];
  const maxOutputBytes = options.maxOutputBytes ?? MAX_GIT_OUTPUT_BYTES;
  const env = gitEnvironment(options.indexFile);

  return new Promise<Buffer>((resolvePromise, rejectPromise) => {
    let settled = false;
    let outputBytes = 0;
    const stdout: Buffer[] = [];

    const child = spawn("git", commandArgs, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const cleanup = () => {
      options.signal?.removeEventListener("abort", onAbort);
    };

    const reject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };

    const succeed = (output: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(output);
    };

    const onAbort = () => {
      child.kill();
      reject(abortError());
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", () => {
      reject(new Error("Agent task changes: unable to run git"));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        child.kill();
        reject(new Error("Agent task changes: git output was too large"));
        return;
      }
      stdout.push(chunk);
    });
    // Drain diagnostics, but never put them in an error: Git can include a
    // credential-bearing remote URL in its stderr.
    child.stderr.resume();
    child.stdin.on("error", () => {
      // A failed command can close stdin before the request has been written.
      // `close` below reports the command's actual result.
    });
    child.once("close", (code) => {
      if (code === 0) {
        succeed(Buffer.concat(stdout));
      } else {
        reject(
          new Error(
            `Agent task changes: git ${args[0] ?? "command"} failed with exit code ${code ?? "unknown"}`,
          ),
        );
      }
    });

    if (options.input === undefined) child.stdin.end();
    else child.stdin.end(options.input);
  });
}

async function resolveRepository(
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  let repository: string;
  try {
    repository = await fs.realpath(resolve(cwd));
  } catch {
    fail("cwd is not a readable directory");
  }

  const stat = await fs.stat(repository);
  if (!stat.isDirectory()) fail("cwd is not a directory");

  try {
    await runGit(["rev-parse", "--git-dir"], { cwd: repository, signal });
  } catch {
    throwIfAborted(signal);
    fail("cwd is not a Git checkout");
  }
  return repository;
}

function validObjectId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

async function resolveBaseCommit(
  cwd: string,
  baseSha: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!validObjectId(baseSha)) fail("baseSha must be a full Git object ID");

  let commit: string;
  try {
    commit = (
      await runGit(
        ["rev-parse", "--verify", "--end-of-options", `${baseSha}^{commit}`],
        { cwd, signal },
      )
    )
      .toString("ascii")
      .trim();
  } catch {
    throwIfAborted(signal);
    fail("baseSha does not name a commit");
  }
  if (!validObjectId(commit)) fail("baseSha did not resolve to a commit");
  return commit;
}

function isDotGitComponent(component: string): boolean {
  const folded = component
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ .]+$/u, "");
  return folded === ".git";
}

function assertSafeGitPath(path: string): void {
  if (
    !path ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.startsWith("/") ||
    isAbsolute(path) ||
    /^[A-Za-z]:/.test(path)
  ) {
    fail("snapshot contains an unsafe path");
  }

  for (const component of path.split("/")) {
    if (!component || component === "." || component === "..") {
      fail("snapshot contains an unsafe path");
    }
    if (isDotGitComponent(component)) {
      fail("snapshot contains a .git path");
    }
  }
}

function parseTree(output: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const paths = new Set<string>();

  for (const record of output.toString("utf8").split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) fail("Git returned an invalid tree");
    const fields = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    const [mode, type, oid] = fields;

    if (
      !mode ||
      !type ||
      !oid ||
      !validObjectId(oid) ||
      (mode !== "100644" &&
        mode !== "100755" &&
        mode !== "120000" &&
        mode !== "160000") ||
      (type !== "blob" && type !== "commit") ||
      (mode === "160000") !== (type === "commit")
    ) {
      fail("Git returned an unsupported tree entry");
    }

    assertSafeGitPath(path);
    if (paths.has(path)) fail("Git returned a duplicate tree path");
    paths.add(path);
    entries.push({ mode, oid, path });
  }

  return entries;
}

async function readBlobs(
  cwd: string,
  entries: TreeEntry[],
  signal?: AbortSignal,
): Promise<Map<string, Buffer>> {
  const oids = [...new Set(entries.map(({ oid }) => oid))];
  if (oids.length === 0) return new Map();

  const output = await runGit(["cat-file", "--batch"], {
    cwd,
    signal,
    input: `${oids.join("\n")}\n`,
  });
  const blobs = new Map<string, Buffer>();
  let offset = 0;

  while (offset < output.length) {
    const headerEnd = output.indexOf(0x0a, offset);
    if (headerEnd < 0) fail("Git returned invalid blob data");
    const header = output.toString("latin1", offset, headerEnd).split(" ");
    const [oid, type, sizeText] = header;
    offset = headerEnd + 1;

    if (!oid || type !== "blob" || !sizeText) {
      fail("Git returned an invalid blob");
    }
    const size = Number(sizeText);
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + size > output.length
    ) {
      fail("Git returned invalid blob data");
    }
    blobs.set(oid, output.subarray(offset, offset + size));
    offset += size;
    if (output[offset] !== 0x0a) fail("Git returned invalid blob data");
    offset += 1;
  }

  for (const oid of oids) {
    if (!blobs.has(oid)) fail("Git did not return a committed file");
  }
  return blobs;
}

async function prepareEmptyWorkspace(workspace: string): Promise<string> {
  const absolute = resolve(workspace);
  let stat;
  try {
    stat = await fs.lstat(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await fs.mkdir(absolute, { recursive: true });
    return absolute;
  }

  if (stat.isSymbolicLink()) fail("workspace must not be a symbolic link");
  if (!stat.isDirectory()) fail("workspace must be a directory");
  if ((await fs.readdir(absolute)).length !== 0) {
    fail("workspace must be empty");
  }
  return absolute;
}

async function collectWorkspaceFiles(
  workspace: string,
  selectedPaths?: ReadonlySet<string>,
  allowSafeSymlinks = false,
): Promise<WorkspaceFile[]> {
  let root;
  try {
    root = await fs.lstat(workspace);
  } catch {
    fail("workspace is not readable");
  }
  if (root.isSymbolicLink()) fail("snapshot contains a symbolic link");
  if (!root.isDirectory()) fail("workspace is not a directory");

  const files: WorkspaceFile[] = [];
  const selectedDirectories = new Set<string>();
  for (const file of selectedPaths ?? []) {
    let end = file.lastIndexOf("/");
    while (end !== -1) {
      selectedDirectories.add(file.slice(0, end));
      end = file.lastIndexOf("/", end - 1);
    }
  }

  const walk = async (directory: string, prefix: string): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      assertSafeGitPath(relativePath);
      if (
        selectedPaths &&
        !selectedPaths.has(relativePath) &&
        !selectedDirectories.has(relativePath)
      )
        continue;
      const absolutePath = join(directory, entry.name);
      const stat = await fs.lstat(absolutePath);

      if (stat.isSymbolicLink()) {
        if (!allowSafeSymlinks) fail("snapshot contains a symbolic link");
        const resolvedTarget = resolveSafeSymlinkTarget(
          workspace,
          absolutePath,
          await fs.readlink(absolutePath),
        );
        if (resolvedTarget === undefined) {
          fail("snapshot contains an unsafe symbolic link");
        }
        files.push({ relativePath, absolutePath, executable: false });
        continue;
      }
      if (stat.isDirectory()) {
        await walk(absolutePath, relativePath);
        continue;
      }
      if (!stat.isFile()) fail("snapshot contains an unsupported file type");

      files.push({
        relativePath,
        absolutePath,
        executable: (stat.mode & 0o111) !== 0,
      });
    }
  };

  await walk(workspace, "");
  return files;
}

function nativeGitPath(path: string): string {
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

async function hashWorkspaceFiles(
  cwd: string,
  files: WorkspaceFile[],
  signal?: AbortSignal,
): Promise<string[]> {
  const hashes = new Map<string, string>();
  const batch = files.filter(
    ({ absolutePath }) =>
      !absolutePath.includes("\n") && !absolutePath.includes("\r"),
  );
  const single = files.filter((file) => !batch.includes(file));

  if (batch.length > 0) {
    const output = await runGit(
      ["hash-object", "-w", "--no-filters", "--stdin-paths"],
      {
        cwd,
        signal,
        input: `${batch.map((file) => nativeGitPath(file.absolutePath)).join("\n")}\n`,
      },
    );
    const lines = output.toString("ascii").trimEnd().split("\n");
    if (lines.length !== batch.length) {
      fail("Git returned an unexpected number of file IDs");
    }
    for (const [index, file] of batch.entries()) {
      const oid = lines[index]!;
      if (!validObjectId(oid)) fail("Git returned an invalid file ID");
      hashes.set(file.relativePath, oid);
    }
  }

  for (const file of single) {
    const output = await runGit(
      ["hash-object", "-w", "--no-filters", "--", file.absolutePath],
      { cwd, signal },
    );
    const oid = output.toString("ascii").trim();
    if (!validObjectId(oid)) fail("Git returned an invalid file ID");
    hashes.set(file.relativePath, oid);
  }

  return files.map(({ relativePath }) => hashes.get(relativePath)!);
}

async function validateExportedWorkspace(
  workspace: string,
  expected: Set<string>,
  allowSafeSymlinks = false,
): Promise<void> {
  const exported = await collectWorkspaceFiles(
    workspace,
    undefined,
    allowSafeSymlinks,
  );
  if (exported.length !== expected.size)
    fail("exported workspace did not validate");
  for (const { relativePath } of exported) {
    if (!expected.has(relativePath)) {
      fail("exported workspace did not validate");
    }
  }
}

/**
 * Exports the committed tree at `baseSha` into an empty workspace. Reading the
 * blobs directly is equivalent to `git archive`, but it cannot be altered by
 * export-ignore/export-subst attributes or by checkout filters.
 */
export async function createAgentTaskWorkspace(
  cwd: string,
  workspace: string,
  baseSha: string,
  signal?: AbortSignal,
): Promise<void> {
  await exportAgentTaskWorkspace(cwd, workspace, baseSha, signal, false);
}

/** Read-only snapshots may retain tracked symlinks when every target stays in scope. */
export async function createReadOnlyAgentTaskWorkspace(
  cwd: string,
  workspace: string,
  baseSha: string,
  signal?: AbortSignal,
): Promise<void> {
  await exportAgentTaskWorkspace(cwd, workspace, baseSha, signal, true);
}

async function exportAgentTaskWorkspace(
  cwd: string,
  workspace: string,
  baseSha: string,
  signal: AbortSignal | undefined,
  allowSafeSymlinks: boolean,
): Promise<void> {
  throwIfAborted(signal);
  const repository = await resolveRepository(cwd, signal);
  const commit = await resolveBaseCommit(repository, baseSha, signal);
  const tree = parseTree(
    await runGit(["ls-tree", "-r", "-z", commit], {
      cwd: repository,
      signal,
    }),
  );

  if (!allowSafeSymlinks && tree.some(({ mode }) => mode === "120000")) {
    fail("committed tree contains a symbolic link");
  }
  const files = tree.filter(({ mode }) => mode !== "160000");
  const blobs = await readBlobs(repository, files, signal);
  throwIfAborted(signal);
  const destination = await prepareEmptyWorkspace(workspace);
  const directories = new Set<string>([destination]);
  for (const { path } of files) {
    let end = path.lastIndexOf("/");
    while (end !== -1) {
      directories.add(resolve(destination, ...path.slice(0, end).split("/")));
      end = path.lastIndexOf("/", end - 1);
    }
  }

  for (const entry of files) {
    throwIfAborted(signal);
    const blob = blobs.get(entry.oid)!;
    const target = join(destination, ...entry.path.split("/"));
    await fs.mkdir(dirname(target), { recursive: true });
    if (entry.mode === "120000") {
      const targetValue = blob.toString("utf8");
      if (!Buffer.from(targetValue, "utf8").equals(blob)) {
        fail("committed tree contains an unsupported symbolic link target");
      }
      const resolvedTarget = resolveSafeSymlinkTarget(
        destination,
        target,
        targetValue,
      );
      if (resolvedTarget === undefined) {
        fail("snapshot contains an unsafe symbolic link");
      }
      await fs.symlink(
        targetValue,
        target,
        directories.has(resolvedTarget) ? "dir" : "file",
      );
      continue;
    }
    await fs.writeFile(target, blob, {
      flag: "wx",
      mode: entry.mode === "100755" ? 0o755 : 0o644,
    });
    if (entry.mode === "100755") {
      await fs.chmod(target, 0o755).catch(() => {});
    }
  }

  await validateExportedWorkspace(
    destination,
    new Set(files.map(({ path }) => path)),
    allowSafeSymlinks,
  );
}

function indexMode(
  file: WorkspaceFile,
  base: TreeEntry | undefined,
  trackFileMode: boolean,
): string {
  if (!trackFileMode) return base?.mode === "100755" ? "100755" : "100644";
  // Windows has no checkout-visible executable bit. Keep the committed mode
  // when the base file was executable; otherwise an unchanged file would look
  // like a mode edit.
  if (process.platform === "win32" && base?.mode === "100755") return "100755";
  return file.executable ? "100755" : "100644";
}

export async function publishAgentTaskChanges({
  cwd,
  workspace,
  baseSha,
  branch,
  signal,
}: AgentTaskChangesOptions): Promise<boolean> {
  throwIfAborted(signal);
  if (branch.startsWith("refs/")) {
    fail("branch must be a short branch name");
  }
  try {
    validateBranchName(branch);
  } catch {
    fail("branch is not a valid branch name");
  }

  const repository = await resolveRepository(cwd, signal);
  const commit = await resolveBaseCommit(repository, baseSha, signal);
  const workspaceRoot = resolve(workspace);
  throwIfAborted(signal);

  const tree = parseTree(
    await runGit(["ls-tree", "-r", "-z", commit], { cwd: repository }),
  );
  if (tree.some(({ mode }) => mode === "120000")) {
    fail("committed tree contains a symbolic link");
  }

  const baseByPath = new Map(tree.map((entry) => [entry.path, entry]));
  const trackFileMode = await runGit(["config", "--bool", "core.filemode"], {
    cwd: repository,
    signal,
  })
    .then((output) => output.toString("ascii").trim() !== "false")
    .catch(() => true);
  const tempDirectory = await fs.mkdtemp(
    join(tmpdir(), "agent-task-changes-index-"),
  );
  const indexFile = join(tempDirectory, "index");

  try {
    await runGit(["read-tree", commit], {
      cwd: repository,
      indexFile,
      signal,
    });

    // Git parses ignore rules against the snapshot using the temporary index.
    // No checkout, filters, or Git operations inside the agent workspace run.
    const untracked = await runGit(
      [
        `--work-tree=${workspaceRoot}`,
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      { cwd: repository, indexFile, signal },
    );
    const selectedPaths = new Set(baseByPath.keys());
    for (const path of untracked.toString("utf8").split("\0")) {
      if (!path) continue;
      assertSafeGitPath(path);
      selectedPaths.add(path);
    }
    const files = await collectWorkspaceFiles(workspaceRoot, selectedPaths);
    const filesByPath = new Map(files.map((file) => [file.relativePath, file]));
    for (const entry of tree) {
      if (entry.mode !== "160000") continue;
      for (const path of filesByPath.keys()) {
        if (path === entry.path || path.startsWith(`${entry.path}/`)) {
          fail("snapshot modifies a submodule without its Git metadata");
        }
      }
    }
    const hashes = await hashWorkspaceFiles(repository, files, signal);

    const records: Buffer[] = [];
    for (const entry of tree) {
      if (entry.mode === "160000" || filesByPath.has(entry.path)) continue;
      const zero = "0".repeat(entry.oid.length);
      records.push(Buffer.from(`0 ${zero}\t${entry.path}\0`, "utf8"));
    }
    for (const [index, file] of files.entries()) {
      const mode = indexMode(
        file,
        baseByPath.get(file.relativePath),
        trackFileMode,
      );
      records.push(
        Buffer.from(
          `${mode} ${hashes[index]!}\t${file.relativePath}\0`,
          "utf8",
        ),
      );
    }

    if (records.length > 0) {
      await runGit(["update-index", "-z", "--index-info"], {
        cwd: repository,
        indexFile,
        signal,
        input: Buffer.concat(records),
      });
    }

    const treeSha = (
      await runGit(["write-tree"], {
        cwd: repository,
        indexFile,
        signal,
      })
    )
      .toString("ascii")
      .trim();
    const baseTreeSha = (
      await runGit(["rev-parse", `${commit}^{tree}`], {
        cwd: repository,
        signal,
      })
    )
      .toString("ascii")
      .trim();

    if (treeSha === baseTreeSha) return false;
    throwIfAborted(signal);

    const newCommit = (
      await runGit(["commit-tree", treeSha, "-p", commit], {
        cwd: repository,
        indexFile,
        signal,
        input: "Agent task changes\n",
      })
    )
      .toString("ascii")
      .trim();
    if (!validObjectId(newCommit)) fail("Git did not create a commit");
    throwIfAborted(signal);

    await runGit(
      [
        "push",
        "--no-force",
        "--no-verify",
        "--no-follow-tags",
        "--recurse-submodules=no",
        "origin",
        `${newCommit}:refs/heads/${branch}`,
      ],
      { cwd: repository, indexFile, signal },
    );
    return true;
  } finally {
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
}
