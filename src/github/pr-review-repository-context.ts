import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { createReadOnlyAgentTaskWorkspace } from "./operations/agent-task-changes";
import {
  renderPrAgentDiffHeader,
  type PrAgentReviewSnapshot,
} from "./pr-agent-review";

const execFileAsync = promisify(execFile);

export const MAX_REPOSITORY_CONTEXT_ENTRIES = 100_000;
export const MAX_REPOSITORY_CONTEXT_BYTES = 1024 * 1024 * 1024;
export const REPOSITORY_CONTEXT_ALLOWED_TOOLS = Object.freeze([
  "mcp__review_context__list_files",
  "mcp__review_context__search_text",
  "mcp__review_context__read_file",
  "mcp__review_context__list_review_files",
  "mcp__review_context__read_review_file",
]);

export type PrReviewRepositoryContext = {
  readonly version: 1;
  readonly root: string;
  readonly headPath: string;
  readonly basePath: string;
  readonly reviewPath: string;
  readonly repository: string;
  readonly number: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly changedFiles: number;
  readonly snapshotEntries: number;
  readonly snapshotBytes: number;
  readonly diffBytes: number;
  readonly allowedTools: readonly string[];
};

export interface MaterializePrReviewRepositoryOptions {
  readonly snapshot: PrAgentReviewSnapshot;
  readonly repositoryCwd: string;
  readonly workspaceRoot: string;
  readonly githubToken: string;
  readonly signal?: AbortSignal;
}

function fail(message: string): never {
  throw new Error(`PR review repository context: ${message}`);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error("PR review repository context was aborted");
    error.name = "AbortError";
    throw error;
  }
}

function isWithin(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
  );
}

async function canonicalDirectory(
  value: string,
  label: string,
): Promise<string> {
  if (!isAbsolute(value) || value.includes("\0")) fail(`${label} is invalid`);
  try {
    const canonical = await realpath(resolve(value));
    const stat = await lstat(canonical);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fail(`${label} must be a real directory`);
    }
    return canonical;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("PR review"))
      throw error;
    fail(`${label} is unavailable`);
  }
}

async function hasCommit(
  repositoryCwd: string,
  sha: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    await execFileAsync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: repositoryCwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      timeout: 30_000,
      signal,
    });
    return true;
  } catch {
    throwIfAborted(signal);
    return false;
  }
}

const GIT_FETCH_ENVIRONMENT_NAMES = new Set([
  "PATH",
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

export function repositoryFetchEnvironment(
  source: NodeJS.ProcessEnv,
  authorization: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && GIT_FETCH_ENVIRONMENT_NAMES.has(name)) {
      env[name] = value;
    }
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${authorization}`,
  };
}

function repositoryUrl(fullName: string): string {
  const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    fail("the GitHub server URL is invalid");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    fail("the GitHub server URL is not safe for fetching review commits");
  }
  return `${url.origin}/${fullName}.git`;
}

async function fetchCommit(
  repositoryCwd: string,
  fullName: string,
  sha: string,
  githubToken: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (await hasCommit(repositoryCwd, sha, signal)) return;
  const authorization = Buffer.from(
    `x-access-token:${githubToken}`,
    "utf8",
  ).toString("base64");
  const env = repositoryFetchEnvironment(process.env, authorization);
  try {
    await execFileAsync(
      "git",
      ["fetch", "--no-tags", "--depth=1", repositoryUrl(fullName), sha],
      {
        cwd: repositoryCwd,
        env,
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 120_000,
        signal,
      },
    );
  } catch {
    throwIfAborted(signal);
    fail("an exact pull request review commit could not be fetched");
  }
  if (!(await hasCommit(repositoryCwd, sha, signal))) {
    fail("the fetched pull request review commit did not match the locked SHA");
  }
}

type SnapshotUsage = {
  entries: number;
  bytes: number;
};

async function preflightCommitUsage(
  repositoryCwd: string,
  sha: string,
  usage: SnapshotUsage,
  signal: AbortSignal | undefined,
): Promise<void> {
  let output: string;
  try {
    ({ stdout: output } = await execFileAsync(
      "git",
      ["ls-tree", "-l", "-r", "-z", sha],
      {
        cwd: repositoryCwd,
        encoding: "utf8",
        maxBuffer: 128 * 1024 * 1024,
        timeout: 60_000,
        signal,
      },
    ));
  } catch {
    throwIfAborted(signal);
    fail("a repository snapshot tree could not be inspected");
  }
  for (const record of output.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) fail("Git returned an invalid repository tree");
    const fields = record.slice(0, tab).trim().split(/\s+/);
    if (fields.length !== 4) fail("Git returned an invalid repository tree");
    const [, type, , sizeText] = fields;
    if (type === "commit") continue;
    if (type !== "blob" || !sizeText || !/^[0-9]+$/.test(sizeText)) {
      fail("Git returned an unsupported repository tree entry");
    }
    usage.entries += 1;
    usage.bytes += Number(sizeText);
    if (usage.entries > MAX_REPOSITORY_CONTEXT_ENTRIES) {
      fail("the repository snapshot exceeds its entry budget");
    }
    if (usage.bytes > MAX_REPOSITORY_CONTEXT_BYTES) {
      fail("the repository snapshot exceeds its byte budget");
    }
  }
}

async function inspectSnapshot(
  root: string,
  usage: SnapshotUsage,
): Promise<void> {
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      fail("a repository snapshot directory could not be read");
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        let target: string;
        try {
          target = await readlink(path);
        } catch {
          fail("a repository snapshot symlink could not be inspected");
        }
        if (
          !target ||
          isAbsolute(target) ||
          !isWithin(root, resolve(dirname(path), target))
        ) {
          fail("a repository snapshot contains an unsafe symlink");
        }
        usage.entries += 1;
        usage.bytes += Buffer.byteLength(target);
        if (usage.entries > MAX_REPOSITORY_CONTEXT_ENTRIES) {
          fail("the repository snapshot exceeds its entry budget");
        }
        if (usage.bytes > MAX_REPOSITORY_CONTEXT_BYTES) {
          fail("the repository snapshot exceeds its byte budget");
        }
        continue;
      }
      if (entry.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!entry.isFile())
        fail("a repository snapshot contains an unsupported entry");
      usage.entries += 1;
      if (usage.entries > MAX_REPOSITORY_CONTEXT_ENTRIES) {
        fail("the repository snapshot exceeds its entry budget");
      }
      try {
        const stat = await lstat(path);
        usage.bytes += stat.size;
      } catch {
        fail("a repository snapshot file could not be inspected");
      }
      if (usage.bytes > MAX_REPOSITORY_CONTEXT_BYTES) {
        fail("the repository snapshot exceeds its byte budget");
      }
    }
  }
}

function patchFileName(index: number, path: string): string {
  const base = (path.split("/").at(-1) ?? "patch")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .slice(0, 80);
  const digest = createHash("sha256").update(path).digest("hex").slice(0, 12);
  return `${String(index + 1).padStart(4, "0")}-${base}-${digest}.patch`;
}

async function writeReviewArtifacts(
  reviewPath: string,
  snapshot: PrAgentReviewSnapshot,
): Promise<void> {
  const patchesPath = join(reviewPath, "patches");
  await mkdir(patchesPath, { recursive: true, mode: 0o700 });
  const metadata = {
    version: 1,
    repository: snapshot.repository.fullName,
    number: snapshot.number,
    baseSha: snapshot.baseSha,
    headSha: snapshot.headSha,
    contextMode: snapshot.contextMode,
    changedFiles: snapshot.files.length,
    diffBytes: snapshot.diffBytes,
  };
  const changedFiles = snapshot.files.map((file) => ({
    path: file.path,
    previousPath: file.previousPath,
    status: file.status,
    lineRanges: file.lineRanges,
    hasPatch: file.patch !== null,
  }));
  await writeFile(join(reviewPath, "changes.diff"), snapshot.diff, {
    flag: "wx",
    mode: 0o600,
  });
  await writeFile(
    join(reviewPath, "metadata.json"),
    `${JSON.stringify(metadata, null, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
  await writeFile(
    join(reviewPath, "changed-files.json"),
    `${JSON.stringify(changedFiles, null, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
  for (const [index, file] of snapshot.files.entries()) {
    if (file.patch === null) continue;
    await writeFile(
      join(patchesPath, patchFileName(index, file.path)),
      `${renderPrAgentDiffHeader(file)}\n${file.patch}\n`,
      { flag: "wx", mode: 0o600 },
    );
  }
}

export async function materializePrReviewRepositoryContext(
  options: MaterializePrReviewRepositoryOptions,
): Promise<PrReviewRepositoryContext> {
  throwIfAborted(options.signal);
  if (options.snapshot.contextMode !== "repository") {
    fail("repository context requires repository mode");
  }
  if (
    options.snapshot.headRepository.id !== options.snapshot.repository.id ||
    options.snapshot.headRepository.fullName.toLowerCase() !==
      options.snapshot.repository.fullName.toLowerCase()
  ) {
    fail("repository context does not support fork pull requests");
  }
  if (!options.githubToken) fail("the host GitHub token is unavailable");
  const repositoryCwd = await canonicalDirectory(
    options.repositoryCwd,
    "repository cwd",
  );
  const root = await canonicalDirectory(
    options.workspaceRoot,
    "workspace root",
  );
  const headPath = join(root, "workspace");
  const basePath = join(root, "base");
  const reviewPath = join(root, "review");
  for (const path of [headPath, basePath, reviewPath]) {
    if (!isWithin(root, path) || path === root)
      fail("snapshot path escapes its root");
  }

  await fetchCommit(
    repositoryCwd,
    options.snapshot.repository.fullName,
    options.snapshot.headSha,
    options.githubToken,
    options.signal,
  );
  throwIfAborted(options.signal);
  await fetchCommit(
    repositoryCwd,
    options.snapshot.repository.fullName,
    options.snapshot.baseSha,
    options.githubToken,
    options.signal,
  );
  throwIfAborted(options.signal);

  const preflightUsage: SnapshotUsage = { entries: 0, bytes: 0 };
  await preflightCommitUsage(
    repositoryCwd,
    options.snapshot.headSha,
    preflightUsage,
    options.signal,
  );
  await preflightCommitUsage(
    repositoryCwd,
    options.snapshot.baseSha,
    preflightUsage,
    options.signal,
  );

  await createReadOnlyAgentTaskWorkspace(
    repositoryCwd,
    headPath,
    options.snapshot.headSha,
    options.signal,
  );
  throwIfAborted(options.signal);
  await createReadOnlyAgentTaskWorkspace(
    repositoryCwd,
    basePath,
    options.snapshot.baseSha,
    options.signal,
  );
  throwIfAborted(options.signal);
  await mkdir(reviewPath, { recursive: false, mode: 0o700 });
  await writeReviewArtifacts(reviewPath, options.snapshot);

  const usage: SnapshotUsage = { entries: 0, bytes: 0 };
  await inspectSnapshot(headPath, usage);
  await inspectSnapshot(basePath, usage);
  throwIfAborted(options.signal);

  return {
    version: 1,
    root,
    headPath,
    basePath,
    reviewPath,
    repository: options.snapshot.repository.fullName,
    number: options.snapshot.number,
    headSha: options.snapshot.headSha,
    baseSha: options.snapshot.baseSha,
    changedFiles: options.snapshot.files.length,
    snapshotEntries: usage.entries,
    snapshotBytes: usage.bytes,
    diffBytes: options.snapshot.diffBytes,
    allowedTools: REPOSITORY_CONTEXT_ALLOWED_TOOLS,
  };
}
