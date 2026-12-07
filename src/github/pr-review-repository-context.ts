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
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { createReadOnlyAgentTaskWorkspace } from "./operations/agent-task-changes";
import { resolveSafeSymlinkTarget } from "./operations/symlink-target";
import {
  isPrAgentReviewSnapshot,
  renderPrAgentDiffHeader,
  type PrAgentReviewSourceSnapshot,
  type PrAgentReviewSnapshot,
} from "./pr-agent-review";

const execFileAsync = promisify(execFile);

export const MAX_REPOSITORY_CONTEXT_ENTRIES = 100_000;
export const MAX_REPOSITORY_CONTEXT_BYTES = 1024 * 1024 * 1024;
export const WORKSPACE_TOOL_ALLOWED_TOOLS = Object.freeze([
  "mcp__workspace__Read",
  "mcp__workspace__Glob",
  "mcp__workspace__Grep",
]);

export const REPOSITORY_ARTIFACT_SCOPES = ["head", "base", "diff"] as const;
export type RepositoryArtifactScope =
  (typeof REPOSITORY_ARTIFACT_SCOPES)[number];

export type PrReviewRepositoryArtifacts = {
  readonly version: 1;
  readonly root: string;
  readonly headPath: string;
  readonly basePath: string | null;
  readonly reviewPath: string | null;
  readonly repository: string;
  readonly number: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly changedFiles: number | null;
  readonly snapshotEntries: number;
  readonly snapshotBytes: number;
  readonly diffBytes: number | null;
  readonly allowedTools: readonly string[];
  readonly materializedScopes: readonly RepositoryArtifactScope[];
};

export type PrReviewRepositoryContext = Omit<
  PrReviewRepositoryArtifacts,
  "basePath" | "reviewPath" | "changedFiles" | "diffBytes"
> & {
  readonly basePath: string;
  readonly reviewPath: string;
  readonly changedFiles: number;
  readonly diffBytes: number;
};

export interface MaterializePrReviewRepositoryOptions {
  readonly snapshot: PrAgentReviewSnapshot;
  readonly repositoryCwd: string;
  readonly workspaceRoot: string;
  readonly githubToken: string;
  readonly signal?: AbortSignal;
}

export interface MaterializePrReviewRepositoryArtifactsOptions {
  readonly sourceSnapshot: PrAgentReviewSourceSnapshot;
  readonly reviewSnapshot?: PrAgentReviewSnapshot;
  readonly scopes: readonly RepositoryArtifactScope[];
  readonly repositoryCwd: string;
  readonly workspaceRoot: string;
  readonly githubToken: string;
  readonly signal?: AbortSignal;
}

/** Internal hooks keep scope-selection tests deterministic without public input. */
export interface PrReviewRepositoryMaterializationHooks {
  readonly fetchCommit?: (
    scope: "head" | "base",
    sha: string,
    signal: AbortSignal | undefined,
  ) => Promise<void>;
  readonly preflightCommitUsage?: (
    scope: "head" | "base",
    sha: string,
    usage: SnapshotUsage,
    signal: AbortSignal | undefined,
  ) => Promise<void>;
  readonly createReadOnlyWorkspace?: (
    scope: "head" | "base",
    sha: string,
    path: string,
    signal: AbortSignal | undefined,
  ) => Promise<void>;
  readonly inspectSnapshot?: (
    scope: "head" | "base",
    path: string,
    usage: SnapshotUsage,
    signal: AbortSignal | undefined,
  ) => Promise<void>;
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
        if (resolveSafeSymlinkTarget(root, path, target) === undefined) {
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

function selectedRepositoryScopes(
  scopes: readonly RepositoryArtifactScope[],
): readonly RepositoryArtifactScope[] {
  if (!Array.isArray(scopes)) {
    fail("repository artifact scopes must be an array");
  }
  const selected = new Set<RepositoryArtifactScope>();
  for (const scope of scopes) {
    if (!REPOSITORY_ARTIFACT_SCOPES.some((value) => value === scope)) {
      fail("repository artifact scopes contain an unsupported value");
    }
    if (selected.has(scope)) {
      fail("repository artifact scopes must be unique");
    }
    selected.add(scope);
  }
  if (!selected.has("head")) {
    fail("selected repository artifacts must include head");
  }
  return Object.freeze(
    REPOSITORY_ARTIFACT_SCOPES.filter((scope) => selected.has(scope)),
  );
}

function assertMatchingSourceSnapshots(
  source: PrAgentReviewSourceSnapshot,
  review: PrAgentReviewSnapshot,
): void {
  if (
    source.version !== review.version ||
    source.kind !== review.kind ||
    source.contextMode !== review.contextMode ||
    source.repository.id !== review.repository.id ||
    source.repository.fullName.toLowerCase() !==
      review.repository.fullName.toLowerCase() ||
    source.headRepository.id !== review.headRepository.id ||
    source.headRepository.fullName.toLowerCase() !==
      review.headRepository.fullName.toLowerCase() ||
    source.number !== review.number ||
    source.baseSha !== review.baseSha ||
    source.headSha !== review.headSha ||
    source.expectedChangedFiles !== review.expectedChangedFiles ||
    source.mentionThreadCommentId !== review.mentionThreadCommentId
  ) {
    fail(
      "the source and review snapshots do not describe the same pull request",
    );
  }
}

function assertCompleteReviewSnapshot(snapshot: PrAgentReviewSnapshot): void {
  if (!isPrAgentReviewSnapshot(snapshot)) {
    fail("diff artifacts require a complete review snapshot");
  }
  const expectedChangedFiles = snapshot.expectedChangedFiles;
  if (
    expectedChangedFiles === null ||
    !Number.isSafeInteger(expectedChangedFiles) ||
    expectedChangedFiles < 0
  ) {
    fail("the review snapshot has an invalid changed-file count");
  }
  if (snapshot.files.length !== expectedChangedFiles) {
    fail(
      "the review snapshot changed-file list does not match the pull request",
    );
  }
}

export async function materializePrReviewRepositoryArtifacts(
  options: MaterializePrReviewRepositoryArtifactsOptions,
  hooks: PrReviewRepositoryMaterializationHooks = {},
): Promise<PrReviewRepositoryArtifacts> {
  throwIfAborted(options.signal);
  const scopes = selectedRepositoryScopes(options.scopes);
  const selected = new Set(scopes);
  if (options.sourceSnapshot.contextMode !== "repository") {
    fail("repository context requires repository mode");
  }
  if (options.reviewSnapshot !== undefined) {
    if (!isPrAgentReviewSnapshot(options.reviewSnapshot)) {
      fail("the review snapshot is incomplete");
    }
    assertMatchingSourceSnapshots(
      options.sourceSnapshot,
      options.reviewSnapshot,
    );
  }
  if (selected.has("diff")) {
    if (options.reviewSnapshot === undefined) {
      fail("diff artifacts require a review snapshot");
    }
    assertCompleteReviewSnapshot(options.reviewSnapshot);
  }
  if (
    options.sourceSnapshot.headRepository.id !==
      options.sourceSnapshot.repository.id ||
    options.sourceSnapshot.headRepository.fullName.toLowerCase() !==
      options.sourceSnapshot.repository.fullName.toLowerCase()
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

  const trees = [
    ...(selected.has("head")
      ? [
          {
            scope: "head" as const,
            sha: options.sourceSnapshot.headSha,
            path: headPath,
          },
        ]
      : []),
    ...(selected.has("base")
      ? [
          {
            scope: "base" as const,
            sha: options.sourceSnapshot.baseSha,
            path: basePath,
          },
        ]
      : []),
  ];
  const fetchTree =
    hooks.fetchCommit ??
    ((_scope, sha, signal) =>
      fetchCommit(
        repositoryCwd,
        options.sourceSnapshot.repository.fullName,
        sha,
        options.githubToken,
        signal,
      ));
  const preflightTree =
    hooks.preflightCommitUsage ??
    ((_scope, sha, usage, signal) =>
      preflightCommitUsage(repositoryCwd, sha, usage, signal));
  const exportTree =
    hooks.createReadOnlyWorkspace ??
    ((_scope, sha, path, signal) =>
      createReadOnlyAgentTaskWorkspace(repositoryCwd, path, sha, signal));
  const inspectTree =
    hooks.inspectSnapshot ??
    ((_scope, path, usage, _signal) => inspectSnapshot(path, usage));

  for (const tree of trees) {
    await fetchTree(tree.scope, tree.sha, options.signal);
    throwIfAborted(options.signal);
  }

  const preflightUsage: SnapshotUsage = { entries: 0, bytes: 0 };
  for (const tree of trees) {
    await preflightTree(tree.scope, tree.sha, preflightUsage, options.signal);
    throwIfAborted(options.signal);
  }

  for (const tree of trees) {
    await exportTree(tree.scope, tree.sha, tree.path, options.signal);
    throwIfAborted(options.signal);
  }
  if (selected.has("diff")) {
    await mkdir(reviewPath, { recursive: false, mode: 0o700 });
    await writeReviewArtifacts(reviewPath, options.reviewSnapshot!);
  }

  const usage: SnapshotUsage = { entries: 0, bytes: 0 };
  for (const tree of trees) {
    await inspectTree(tree.scope, tree.path, usage, options.signal);
  }
  throwIfAborted(options.signal);

  const reviewSnapshot = selected.has("diff") ? options.reviewSnapshot! : null;
  return {
    version: 1,
    root,
    headPath,
    basePath: selected.has("base") ? basePath : null,
    reviewPath: reviewSnapshot === null ? null : reviewPath,
    repository: options.sourceSnapshot.repository.fullName,
    number: options.sourceSnapshot.number,
    headSha: options.sourceSnapshot.headSha,
    baseSha: options.sourceSnapshot.baseSha,
    changedFiles: reviewSnapshot?.files.length ?? null,
    snapshotEntries: usage.entries,
    snapshotBytes: usage.bytes,
    diffBytes: reviewSnapshot?.diffBytes ?? null,
    allowedTools: WORKSPACE_TOOL_ALLOWED_TOOLS,
    materializedScopes: scopes,
  };
}

export async function materializePrReviewRepositoryContext(
  options: MaterializePrReviewRepositoryOptions,
  hooks: PrReviewRepositoryMaterializationHooks = {},
): Promise<PrReviewRepositoryContext> {
  const artifacts = await materializePrReviewRepositoryArtifacts(
    {
      sourceSnapshot: options.snapshot,
      reviewSnapshot: options.snapshot,
      scopes: REPOSITORY_ARTIFACT_SCOPES,
      repositoryCwd: options.repositoryCwd,
      workspaceRoot: options.workspaceRoot,
      githubToken: options.githubToken,
      signal: options.signal,
    },
    hooks,
  );
  if (
    artifacts.basePath === null ||
    artifacts.reviewPath === null ||
    artifacts.changedFiles === null ||
    artifacts.diffBytes === null
  ) {
    fail("the legacy repository context did not materialize every artifact");
  }
  return {
    ...artifacts,
    basePath: artifacts.basePath,
    reviewPath: artifacts.reviewPath,
    changedFiles: artifacts.changedFiles,
    diffBytes: artifacts.diffBytes,
  };
}
