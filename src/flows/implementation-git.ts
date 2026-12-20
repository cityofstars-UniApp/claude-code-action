import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "../github/utils/sanitizer";
import { repositoryFetchEnvironment } from "../github/pr-review-repository-context";

const exec = promisify(execFile);
const SHA = /^[0-9a-f]{40}$/;
const OWNER_REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_COMMITS = 20;
const MAX_FILES = 200;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DIFF_BYTES = 10 * MAX_FILE_BYTES;

async function excludePreparedDependencyTree(gitDir: string) {
  const info = join(gitDir, "info");
  await mkdir(info, { recursive: true });
  await writeFile(join(info, "exclude"), "/node_modules/\n", { flag: "a" });
}

export type ImplementationGitRemote =
  | {
      readonly kind: "github";
      readonly fullName: string;
      readonly token: string;
    }
  | { readonly kind: "local-fixture"; readonly path: string };

export class ImplementationGitError extends Error {
  constructor(
    readonly code:
      | "BASE_NOT_FOUND"
      | "BASE_REWRITTEN"
      | "WORKSPACE_SETUP_FAILED"
      | "INVALID_COMMIT_HISTORY"
      | "UNCOMMITTED_CHANGES"
      | "PUBLICATION_POLICY_VIOLATION"
      | "TASK_CONFLICT"
      | "BRANCH_PUSH_FAILED",
    message: string,
    readonly dirtyPaths?: readonly string[],
  ) {
    super(message);
    this.name = "ImplementationGitError";
  }
}

function remoteConfiguration(remote: ImplementationGitRemote) {
  if (remote.kind === "local-fixture") {
    if (!isAbsolute(remote.path))
      throw new Error("The fixture Git remote must be absolute.");
    return { url: remote.path, extra: {} };
  }
  if (
    !OWNER_REPOSITORY.test(remote.fullName) ||
    remote.fullName.split("/").some((part) => part === "." || part === "..") ||
    !remote.token ||
    /[\s\0]/u.test(remote.token)
  ) {
    throw new Error("The implementation Git remote is invalid.");
  }
  const authorization = Buffer.from(`x-access-token:${remote.token}`).toString(
    "base64",
  );
  return {
    url: `https://github.com/${remote.fullName}.git`,
    extra: {
      ...repositoryFetchEnvironment(process.env, authorization),
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    },
  };
}

function implementationGitEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
    ...(process.platform === "win32"
      ? { SYSTEMROOT: process.env.SYSTEMROOT }
      : {}),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_LFS_SKIP_SMUDGE: "1",
    LC_ALL: "C",
  };
}

async function checkedGit(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  extra?: NodeJS.ProcessEnv,
  maxBuffer = MAX_FILE_BYTES,
  preserveOutput = false,
): Promise<string> {
  const options = {
    cwd,
    signal,
    timeout: 120_000,
    maxBuffer,
    env: { ...implementationGitEnvironment(), ...extra },
  };
  const safeDirectories =
    process.platform === "win32"
      ? [
          cwd,
          ...args.filter((arg) => isAbsolute(arg) && arg.endsWith(".git")),
        ].flatMap((path) => [
          "-c",
          `safe.directory=${path.replaceAll("\\", "/")}`,
        ])
      : [];
  const result = await exec("git", [...safeDirectories, ...args], options);
  return preserveOutput ? result.stdout : result.stdout.trimEnd();
}

async function requireDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory())
    throw new Error("Invalid Git directory");
}

async function readMetadata(path: string, limit: number): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit)
      throw new Error("Invalid Git metadata");
    return (await handle.readFile("utf8")).trimEnd();
  } finally {
    await handle.close();
  }
}

function missingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

async function workspaceHead(dotGit: string): Promise<string> {
  const head = await readMetadata(join(dotGit, "HEAD"), 1024);
  if (SHA.test(head)) return head;
  const branch = /^ref: (refs\/heads\/[A-Za-z0-9._/-]+)$/.exec(head)?.[1];
  if (branch === undefined) throw new Error("Invalid Git HEAD");
  const components = branch.split("/");
  if (
    components.some(
      (part) => !part || part.startsWith(".") || part.endsWith(".lock"),
    )
  ) {
    throw new Error("Invalid branch ref");
  }
  let parent = dotGit;
  try {
    for (const part of components.slice(0, -1)) {
      parent = join(parent, part);
      await requireDirectory(parent);
    }
    const ref = await readMetadata(join(parent, components.at(-1)!), 1024);
    if (SHA.test(ref)) return ref;
    throw new Error("Invalid branch ref");
  } catch (error) {
    if (!missingFile(error)) throw error;
  }
  const packed = await readMetadata(
    join(dotGit, "packed-refs"),
    MAX_FILE_BYTES,
  );
  const sha = packed
    .split("\n")
    .find((line) => line.endsWith(` ${branch}`))
    ?.split(" ")[0];
  if (sha === undefined || !SHA.test(sha))
    throw new Error("Invalid packed ref");
  return sha;
}

function policyViolation(message: string): never {
  throw new ImplementationGitError("PUBLICATION_POLICY_VIOLATION", message);
}

async function copyObjects(input: {
  readonly source: string;
  readonly destination: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { source, destination, cwd, env, signal } = input;
  await requireDirectory(source);
  await mkdir(destination, { mode: 0o700 });
  const packs: string[] = [];
  for (const directory of await readdir(source)) {
    if (directory !== "pack" && !/^[0-9a-f]{2}$/.test(directory)) continue;
    const from = join(source, directory);
    const to = join(destination, directory);
    await requireDirectory(from);
    await mkdir(to, { mode: 0o700 });
    for (const entry of await readdir(from)) {
      signal.throwIfAborted();
      const isPack = directory === "pack";
      if (
        !(isPack ? /^pack-[0-9a-f]{40}\.pack$/ : /^[0-9a-f]{38}$/).test(entry)
      )
        continue;
      const path = join(from, entry);
      if (!(await lstat(path)).isFile()) throw new Error("Invalid Git object");
      const copy = join(to, entry);
      await copyFile(path, copy, constants.COPYFILE_EXCL);
      if (isPack) packs.push(copy);
    }
  }
  for (const pack of packs) {
    await checkedGit(cwd, ["index-pack", "--strict", pack], signal, env);
  }
}

function checkPath(path: string): void {
  if (
    !path ||
    path.includes("\\") ||
    /[\x00-\x1f\x7f\ufffd]/u.test(path) ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part.toLowerCase() === ".git",
      ) ||
    redactSecrets(path) !== path
  )
    policyViolation("A changed path is unsafe.");
}

async function validateCommitChain(input: {
  readonly preinstallDependencies?: boolean;
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly credentials: readonly string[];
}) {
  const { cwd, base, head, env, signal } = input;
  const git = (args: readonly string[], limit?: number) =>
    checkedGit(cwd, args, signal, env, limit);
  const range = await git([
    "rev-list",
    "--reverse",
    "--topo-order",
    `--max-count=${MAX_COMMITS + 1}`,
    `${base}..${head}`,
  ]);
  const shas = range === "" ? [] : range.split("\n");
  if (shas.length > MAX_COMMITS)
    policyViolation("The commit count exceeds 20.");
  let previous = base;
  let diffBytes = 0;
  const diffDigest = createHash("sha256");
  const changedPaths = new Set<string>();
  const reviewPaths = new Set<string>();
  const commits: { sha: string; message: string }[] = [];
  for (const sha of shas) {
    const parents = await git(["rev-list", "--parents", "-n1", sha]);
    if (parents !== `${sha} ${previous}`) {
      throw new ImplementationGitError(
        "INVALID_COMMIT_HISTORY",
        "The task commits must form a linear chain from the frozen base.",
      );
    }
    const rawMessage = await git(["cat-file", "commit", sha]);
    const headerEnd = rawMessage.indexOf("\n\n");
    const message = headerEnd < 0 ? "" : rawMessage.slice(headerEnd + 2);
    if (
      !message ||
      Buffer.byteLength(message) > 16_384 ||
      /[\x00-\x08\x0b-\x1f\x7f\ufffd]/u.test(message) ||
      redactSecrets(rawMessage) !== rawMessage ||
      input.credentials.some((key) => key && rawMessage.includes(key))
    )
      policyViolation(
        "A commit message or header violates publication policy.",
      );
    const changes = (
      await git([
        "diff-tree",
        "--raw",
        "-r",
        "-z",
        "--no-commit-id",
        "--no-renames",
        "--no-abbrev",
        previous,
        sha,
      ])
    ).split("\0");
    for (let index = 0; index + 1 < changes.length; index += 2) {
      const path = changes[index + 1]!;
      checkPath(path);
      if (
        input.preinstallDependencies &&
        (path === "node_modules" || path.startsWith("node_modules/"))
      ) {
        policyViolation("The commit includes the prepared dependency tree.");
      }
      if (input.credentials.some((key) => key && path.includes(key)))
        policyViolation("A changed path contains a runtime credential.");
      changedPaths.add(path);
      if (changedPaths.size > MAX_FILES)
        policyViolation("The changed file count exceeds 200.");
      const header =
        /^:(000000|100644|100755|120000|160000) (000000|100644|100755|120000|160000) ([a-f0-9]{40}) ([a-f0-9]{40}) [AMDT]$/.exec(
          changes[index]!,
        );
      if (header === null) policyViolation("The Git change is unsupported.");
      const [, oldMode, newMode, oldObject, newObject] = header;
      if (
        [oldMode, newMode].some(
          (mode) => mode === "120000" || mode === "160000",
        )
      )
        policyViolation("The commit changes a symlink or submodule.");
      for (const [mode, object] of [
        [oldMode, oldObject],
        [newMode, newObject],
      ] as const) {
        if (mode === "000000") continue;
        if (Number(await git(["cat-file", "-s", object!])) > MAX_FILE_BYTES) {
          policyViolation("A changed file exceeds 1 MiB.");
        }
      }
      if (newMode !== "000000") {
        const content = await git(["cat-file", "blob", newObject!]);
        if (
          redactSecrets(content) !== content ||
          input.credentials.some((key) => key && content.includes(key))
        )
          policyViolation("A changed file contains a secret pattern.");
      }
      if (
        newMode === "100755" ||
        oldMode === "100755" ||
        /^\.(?:github|agents|codex|claude)\//u.test(path) ||
        /(?:^|\/)(?:[^/]*\.lockb?|[^/]*-lock\.(?:json|yaml)|dist\/|generated\/)/u.test(
          path,
        )
      ) {
        reviewPaths.add(path);
      }
    }
    try {
      // The fixed arguments turn off any external diff and bound the captured output.
      const diff = await checkedGit(
        cwd,
        [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--binary",
          "--no-renames",
          previous,
          sha,
          "--",
        ],
        signal,
        env,
        MAX_DIFF_BYTES + 1,
        true,
      );
      diffBytes += Buffer.byteLength(diff);
      diffDigest.update(diff);
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
      )
        throw error;
      policyViolation("The commit diff exceeds 10 MiB.");
    }
    if (diffBytes > MAX_DIFF_BYTES)
      policyViolation("The total diff exceeds 10 MiB.");
    previous = sha;
    commits.push({ sha, message });
  }
  if (previous !== head)
    throw new ImplementationGitError(
      "INVALID_COMMIT_HISTORY",
      "The task HEAD is outside the frozen base history.",
    );
  return {
    commits,
    changedPaths: [...changedPaths].sort(),
    reviewPaths: [...reviewPaths].sort(),
    diffBytes,
    diffDigest: diffDigest.digest("hex"),
  };
}

function dirtyPathDetails(
  staged: string,
  unstaged: string,
  credentials: readonly string[],
): readonly string[] {
  const paths = new Set<string>();
  for (const [output, prefix] of [
    [staged, 0],
    [unstaged, 3],
  ] as const) {
    for (let start = 0; start < output.length && paths.size < 12; ) {
      const end = output.indexOf("\0", start);
      if (end < 0) break;
      const path = output.slice(start + prefix, end);
      start = end + 1;
      const safe =
        path.length > 240 ||
        credentials.some((key) => key && path.includes(key))
          ? "[redacted path]"
          : redactSecrets(path).replace(/[\p{C}]/gu, "?");
      paths.add(safe);
    }
  }
  return Object.freeze([...paths]);
}

async function assertCleanWorkspace(input: {
  readonly preinstallDependencies?: boolean;
  readonly credentials: readonly string[];
  readonly cwd: string;
  readonly workspace: string;
  readonly agentIndex: string;
  readonly checkRepository: string;
  readonly cleanIndex: string;
  readonly head: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
}): Promise<void> {
  const {
    cwd,
    workspace,
    agentIndex,
    checkRepository,
    cleanIndex,
    head,
    env,
    signal,
  } = input;
  try {
    if (!(await lstat(agentIndex)).isFile())
      throw new Error("Invalid agent index");
  } catch (error) {
    if (!missingFile(error)) throw error;
  }
  const flags = [`--work-tree=${workspace}`];
  const staged = await checkedGit(
    cwd,
    [
      ...flags,
      "diff",
      "--cached",
      "--no-renames",
      "--name-only",
      "-z",
      "--no-ext-diff",
      head,
      "--",
    ],
    signal,
    { ...env, GIT_INDEX_FILE: agentIndex, GIT_OPTIONAL_LOCKS: "0" },
  );
  const cleanEnv = {
    ...env,
    GIT_INDEX_FILE: cleanIndex,
    GIT_OPTIONAL_LOCKS: "0",
  };
  await checkedGit(
    cwd,
    ["init", "--bare", "--template=", checkRepository],
    signal,
  );
  if (input.preinstallDependencies)
    await excludePreparedDependencyTree(checkRepository);
  await checkedGit(
    checkRepository,
    ["update-ref", "--no-deref", "HEAD", head],
    signal,
    cleanEnv,
  );
  await checkedGit(checkRepository, ["read-tree", head], signal, cleanEnv);
  const unstaged = await checkedGit(
    checkRepository,
    [
      ...flags,
      "status",
      "--porcelain=v1",
      "--no-renames",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=all",
    ],
    signal,
    cleanEnv,
  );
  if (staged !== "" || unstaged !== "")
    throw new ImplementationGitError(
      "UNCOMMITTED_CHANGES",
      "The task workspace has uncommitted changes.",
      dirtyPathDetails(staged, unstaged, input.credentials),
    );
}

/** Host-owned Git storage and a clean independent checkout for each attempt. */
export async function prepareImplementationGit(input: {
  readonly preinstallDependencies?: boolean;
  readonly hostRoot: string;
  readonly remote: ImplementationGitRemote;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly taskBranch: string;
  readonly signal: AbortSignal;
  readonly credentials?: readonly string[];
}) {
  if (!SHA.test(input.baseSha))
    throw new ImplementationGitError(
      "BASE_NOT_FOUND",
      "The frozen base SHA is invalid.",
    );
  const { url, extra } = remoteConfiguration(input.remote);
  const { signal } = input;
  await mkdir(input.hostRoot, { mode: 0o700 });
  const objectStore = join(input.hostRoot, "objects.git");
  const baseRef = `refs/heads/${input.baseBranch}`;
  const taskRef = `refs/heads/${input.taskBranch}`;
  try {
    await checkedGit(input.hostRoot, ["check-ref-format", baseRef], signal);
    await checkedGit(input.hostRoot, ["check-ref-format", taskRef], signal);
    await checkedGit(
      input.hostRoot,
      ["init", "--bare", "--template=", objectStore],
      signal,
    );
  } catch {
    signal.throwIfAborted();
    throw new ImplementationGitError(
      "WORKSPACE_SETUP_FAILED",
      "The Host Git store could not be initialized.",
    );
  }
  async function verifyBase(signal = input.signal): Promise<string> {
    try {
      await checkedGit(
        objectStore,
        [
          "-c",
          "http.followRedirects=false",
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          "--",
          url,
          `+${baseRef}:refs/agent/base-tip`,
        ],
        signal,
        extra,
      );
    } catch {
      signal.throwIfAborted();
      throw new ImplementationGitError(
        "BASE_NOT_FOUND",
        "The base branch could not be fetched.",
      );
    }
    const tip = await checkedGit(
      objectStore,
      ["rev-parse", "--verify", "refs/agent/base-tip^{commit}"],
      signal,
    );
    try {
      await checkedGit(
        objectStore,
        ["merge-base", "--is-ancestor", input.baseSha, tip],
        signal,
      );
    } catch {
      signal.throwIfAborted();
      throw new ImplementationGitError(
        "BASE_REWRITTEN",
        "The frozen base is outside the current base branch history.",
      );
    }
    return tip;
  }
  await verifyBase();
  // The checkout clones this frozen ref, including its complete history.
  await checkedGit(objectStore, ["update-ref", baseRef, input.baseSha], signal);
  await checkedGit(objectStore, ["symbolic-ref", "HEAD", baseRef], signal);
  const sealLocations = new Map<string, string>();
  return Object.freeze({
    objectStore,
    verifyBase,
    async seal(
      workspace: string,
      candidateRoot: string,
      signal = input.signal,
    ) {
      const dotGit = join(workspace, ".git");
      try {
        await requireDirectory(workspace);
        await requireDirectory(dotGit);
        const headSha = await workspaceHead(dotGit);
        await mkdir(candidateRoot, { mode: 0o700 });
        const objects = join(candidateRoot, "objects");
        const env = {
          GIT_OBJECT_DIRECTORY: objects,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: join(objectStore, "objects"),
        };
        await copyObjects({
          source: join(dotGit, "objects"),
          destination: objects,
          cwd: objectStore,
          env,
          signal,
        });
        await checkedGit(
          objectStore,
          ["fsck", "--no-reflogs", "--no-dangling", headSha],
          signal,
          env,
        );
        await checkedGit(
          objectStore,
          ["merge-base", "--is-ancestor", input.baseSha, headSha],
          signal,
          env,
        );
        const evidence = await validateCommitChain({
          preinstallDependencies: input.preinstallDependencies,
          credentials: input.credentials ?? [],
          cwd: objectStore,
          base: input.baseSha,
          head: headSha,
          env,
          signal,
        });
        await assertCleanWorkspace({
          preinstallDependencies: input.preinstallDependencies,
          credentials: input.credentials ?? [],
          cwd: objectStore,
          workspace,
          agentIndex: join(dotGit, "index"),
          checkRepository: join(candidateRoot, "check.git"),
          cleanIndex: join(candidateRoot, "index"),
          head: headSha,
          env,
          signal,
        });
        sealLocations.set(headSha, objects);
        return Object.freeze({
          headSha,
          baseSha: input.baseSha,
          objects,
          ...evidence,
        });
      } catch (error) {
        if (error instanceof ImplementationGitError) throw error;
        signal.throwIfAborted();
        throw new ImplementationGitError(
          "INVALID_COMMIT_HISTORY",
          "The Host could not validate the local Git state.",
        );
      }
    },
    async push(headSha: string, signal = input.signal): Promise<void> {
      const objects = sealLocations.get(headSha);
      if (objects === undefined || headSha === input.baseSha) {
        throw new ImplementationGitError(
          "INVALID_COMMIT_HISTORY",
          "A sealed, changed commit is required for publication.",
        );
      }
      try {
        await checkedGit(
          objectStore,
          [
            "-c",
            "http.followRedirects=false",
            "push",
            "--no-force",
            "--porcelain",
            // An empty expected ref requires creation and cannot authorize an update.
            `--force-with-lease=${taskRef}:`,
            "--",
            url,
            `${headSha}:${taskRef}`,
          ],
          signal,
          {
            ...extra,
            GIT_OBJECT_DIRECTORY: objects,
            GIT_ALTERNATE_OBJECT_DIRECTORIES: join(objectStore, "objects"),
          },
        );
      } catch (error) {
        signal.throwIfAborted();
        const output =
          typeof error === "object" && error !== null && "stdout" in error
            ? String(error.stdout)
            : "";
        const rejectedRef = output.split(/\r?\n/).some((line) => {
          const [flag, ref, reason] = line.split("\t");
          return (
            flag === "!" &&
            ref?.endsWith(`:${taskRef}`) &&
            /^\[rejected\] \((?:stale info|already exists|non-fast-forward|fetch first)\)$/.test(
              reason ?? "",
            )
          );
        });
        const stderr =
          typeof error === "object" && error !== null && "stderr" in error
            ? String(error.stderr)
            : "";
        const reason = /authenticat|permission denied|\b(?:401|403)\b/i.test(
          stderr,
        )
          ? "Git authentication or authorization failed."
          : /could not resolve|failed to connect|timed out|connection reset/i.test(
                stderr,
              )
            ? "The Git remote could not be reached."
            : output.includes("[remote rejected]")
              ? "The Git server rejected publication."
              : "Git could not publish the task branch.";
        throw new ImplementationGitError(
          rejectedRef ? "TASK_CONFLICT" : "BRANCH_PUSH_FAILED",
          rejectedRef
            ? "The remote task ref no longer satisfies the creation lease."
            : reason,
        );
      }
    },
    async checkout(workspace: string, signal = input.signal): Promise<void> {
      try {
        await checkedGit(
          input.hostRoot,
          [
            "clone",
            "--no-local",
            "--no-checkout",
            "--no-tags",
            "--template=",
            "--",
            objectStore,
            workspace,
          ],
          signal,
        );
        await checkedGit(workspace, ["remote", "remove", "origin"], signal);
        if (input.preinstallDependencies) {
          // Preserve offline base lineage without keeping a remote URL or credentials.
          await checkedGit(
            workspace,
            [
              "update-ref",
              `refs/remotes/origin/${input.baseBranch}`,
              input.baseSha,
            ],
            signal,
          );
        }
        await checkedGit(
          workspace,
          ["config", "user.name", "Managed Issue Agent"],
          signal,
        );
        await checkedGit(
          workspace,
          ["config", "user.email", "agent@users.noreply.github.com"],
          signal,
        );
        await checkedGit(
          workspace,
          ["switch", "-c", input.taskBranch, input.baseSha],
          signal,
        );
        if (input.preinstallDependencies)
          await excludePreparedDependencyTree(join(workspace, ".git"));
        if (
          (await checkedGit(
            workspace,
            ["status", "--porcelain", "--untracked-files=all"],
            signal,
          )) !== ""
        ) {
          throw new Error("Initial checkout is dirty");
        }
      } catch {
        signal.throwIfAborted();
        throw new ImplementationGitError(
          "WORKSPACE_SETUP_FAILED",
          "The frozen Git workspace could not be prepared.",
        );
      }
    },
  });
}
