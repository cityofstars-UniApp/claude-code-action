#!/usr/bin/env bun
import { spawn } from "node:child_process";
import {
  lstat,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { createInterface } from "node:readline";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const WORKSPACE_READ_FILE_BYTES = 64 * 1024;
export const WORKSPACE_TOTAL_READ_BYTES = 4 * 1024 * 1024;
export const WORKSPACE_READ_CALLS = 100;
export const WORKSPACE_GREP_CALLS = 50;
export const WORKSPACE_GREP_RESPONSE_BYTES = 32 * 1024;
export const WORKSPACE_GREP_HITS = 50;
export const WORKSPACE_TOTAL_GREP_BYTES = 1024 * 1024;
export const WORKSPACE_GLOB_CALLS = 100;
export const WORKSPACE_GLOB_ENTRIES = 250;
export const WORKSPACE_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const WORKSPACE_MAX_LARGE_FILE_BYTES = 24 * 1024 * 1024;
export const WORKSPACE_MAX_GREP_SCAN_BYTES = 16 * 1024 * 1024;
export const WORKSPACE_MAX_WALK_ENTRIES = 100_000;
export const WORKSPACE_DEFAULT_READ_LINES = 2_000;
export const WORKSPACE_GREP_PROCESS_BYTES = 512 * 1024;

export const WORKSPACE_ALLOWED_TOOLS = Object.freeze([
  "Read",
  "Glob",
  "Grep",
] as const);

type WorkspaceRootName = "workspace" | "base" | "review" | "context";

type WorkspaceRoot = {
  readonly name: WorkspaceRootName;
  readonly path: string;
  readonly dependencySearchExcluded?: boolean;
};

export type WorkspaceToolsStats = {
  readonly version: 1;
  readonly allowedTools: readonly string[];
  readonly listCalls: number;
  readonly readCalls: number;
  readonly searchCalls: number;
  readonly filesRead: number;
  readonly bytesRead: number;
  readonly searchHits: number;
  readonly searchBytes: number;
  readonly truncated: boolean;
  readonly errors: number;
};

type RipgrepResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly outputTruncated: boolean;
  readonly timedOut: boolean;
};

const PRIVATE_PATH_COMPONENTS = new Set([".git", ".agent-ipc"]);

function fail(message: string): never {
  throw new Error(message);
}

function isWithin(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
  );
}

function assertSafeAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
    fail(`${label} must be an absolute path without NUL`);
  }
  if (value.split(/[\\/]+/).some((component) => component === "..")) {
    fail(`${label} must not contain path traversal`);
  }
  return resolve(value);
}

async function canonicalDirectory(
  value: string,
  label: string,
): Promise<string> {
  const normalized = assertSafeAbsolutePath(value, label);
  const canonical = await realpath(normalized);
  const stat = await lstat(canonical);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail(`${label} must be a real directory`);
  }
  return canonical;
}

function assertPrivateComponents(relativePath: string): void {
  for (const component of relativePath.split(sep)) {
    if (PRIVATE_PATH_COMPONENTS.has(component)) {
      fail("workspace tools cannot access .git or .agent-ipc");
    }
  }
}

function skipSearchEntry(root: WorkspaceRoot, name: string): boolean {
  return (
    PRIVATE_PATH_COMPONENTS.has(name) ||
    (root.dependencySearchExcluded === true && name === "node_modules")
  );
}

function bounded(
  value: string,
  limit: number,
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= limit) return { text: value, truncated: false };
  let end = limit;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return {
    text:
      bytes.subarray(0, end).toString("utf8") +
      "\n[Output truncated by workspace tools budget.]",
    truncated: true,
  };
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function isBinary(value: Buffer): boolean {
  return value.includes(0);
}

function nonNegativeInteger(
  value: unknown,
  label: string,
  fallback: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maximum
  ) {
    fail(`${label} must be an integer from 0 to ${maximum}`);
  }
  return value;
}

function positiveInteger(
  value: unknown,
  label: string,
  fallback: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    fail(`${label} must be an integer from 1 to ${maximum}`);
  }
  return value;
}

function stringArgument(
  value: unknown,
  label: string,
  maximum: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum ||
    value.includes("\0")
  ) {
    fail(`${label} must be 1-${maximum} characters without NUL`);
  }
  return value;
}

function normalizeGlobPattern(value: unknown): string {
  const pattern = stringArgument(value, "pattern", 256);
  if (pattern === undefined) fail("pattern is required");
  const normalized = pattern.replaceAll("\\", "/");
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((component) => component === "..")
  ) {
    fail("glob pattern must stay within the workspace root");
  }
  return normalized;
}

function lineCount(value: string): number {
  if (value.length === 0) return 0;
  const lines = value.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.length;
}

function finishWithinLimit(
  lines: string[],
  offset: number,
  requestedLimit: number,
): {
  selected: string[];
  appliedOffset: number;
  appliedLimit: number;
  truncated: boolean;
} {
  const appliedOffset = Math.min(offset, lines.length);
  const available = Math.max(0, lines.length - appliedOffset);
  const appliedLimit =
    requestedLimit === 0
      ? 0
      : Math.min(requestedLimit, WORKSPACE_GREP_HITS, available);
  const end =
    appliedLimit === 0
      ? lines.length
      : Math.min(lines.length, appliedOffset + appliedLimit);
  return {
    selected: lines.slice(appliedOffset, end),
    appliedOffset,
    appliedLimit,
    truncated: end < lines.length,
  };
}

function completeStdoutLines(
  stdout: string,
  captureIncomplete: boolean,
): string[] {
  const lines = stdout.split(/\r?\n/);
  if (captureIncomplete) lines.pop();
  else if (lines.at(-1) === "") lines.pop();
  return lines.filter((line) => line.length > 0);
}

function boundedLines(
  lines: readonly string[],
  limit: number,
): { lines: string[]; text: string; truncated: boolean } {
  const selected: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const nextBytes =
      bytes + Buffer.byteLength(line, "utf8") + (selected.length > 0 ? 1 : 0);
    if (nextBytes > limit) {
      return {
        lines: selected,
        text:
          selected.join("\n") +
          "\n[Output truncated by workspace tools budget.]",
        truncated: true,
      };
    }
    selected.push(line);
    bytes = nextBytes;
  }
  return { lines: selected, text: selected.join("\n"), truncated: false };
}

async function estimateGrepScanBytes(
  root: WorkspaceRoot,
  path: string,
  globPattern: string | undefined,
): Promise<number> {
  const matcher =
    globPattern === undefined ? undefined : new Bun.Glob(globPattern);
  const stat = await lstat(path);
  if (stat.isFile()) {
    const basename = path.split(/[\\/]/).at(-1) ?? path;
    return matcher === undefined || matcher.match(basename) ? stat.size : 0;
  }
  if (!stat.isDirectory()) fail("path must be a file or directory");
  let bytes = 0;
  let visited = 0;
  const pending = [path];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      visited += 1;
      if (visited > WORKSPACE_MAX_WALK_ENTRIES) {
        fail("grep entry budget exceeded");
      }
      if (skipSearchEntry(root, entry.name)) continue;
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) fail("symlinks are not allowed");
      if (entry.isDirectory()) {
        pending.push(absolute);
        continue;
      }
      if (!entry.isFile()) fail("unsupported workspace entry");
      const relativePath = relative(path, absolute).replaceAll(sep, "/");
      if (matcher !== undefined && !matcher.match(relativePath)) continue;
      bytes += (await lstat(absolute)).size;
      if (bytes > WORKSPACE_MAX_GREP_SCAN_BYTES) {
        return bytes;
      }
    }
  }
  return bytes;
}

function buildRipgrepArgs(
  root: WorkspaceRoot,
  input: Record<string, unknown>,
  pattern: string,
  searchPath: string,
): {
  args: readonly string[];
  mode: "content" | "files_with_matches" | "count";
} {
  const outputMode = input.output_mode ?? "files_with_matches";
  if (
    outputMode !== "content" &&
    outputMode !== "files_with_matches" &&
    outputMode !== "count"
  ) {
    fail("output_mode must be content, files_with_matches, or count");
  }
  const args = ["--no-config", "--color=never", "--hidden", "--no-ignore"];
  if (outputMode === "content") {
    args.push("--json", "--with-filename");
    if (input["-n"] !== false) args.push("--line-number");
    if (input["-o"] === true) args.push("--only-matching");
    const before = nonNegativeInteger(input["-B"], "-B", 0, 100);
    const after = nonNegativeInteger(input["-A"], "-A", 0, 100);
    const context =
      input.context === undefined
        ? nonNegativeInteger(input["-C"], "-C", 0, 100)
        : nonNegativeInteger(input.context, "context", 0, 100);
    if (before > 0) args.push(`--before-context=${before}`);
    if (after > 0) args.push(`--after-context=${after}`);
    if (context > 0) args.push(`--context=${context}`);
  } else if (outputMode === "files_with_matches") {
    args.push("--files-with-matches");
  } else {
    args.push("--count", "--with-filename");
  }
  if (input["-i"] === true) args.push("--ignore-case");
  if (input.multiline === true) {
    args.push("--multiline", "--multiline-dotall");
  }
  const glob = stringArgument(input.glob, "glob", 256);
  if (glob !== undefined) args.push(`--glob=${glob}`);
  const type = stringArgument(input.type, "type", 64);
  if (type !== undefined) args.push(`--type=${type}`);
  args.push(
    "--glob=!**/.git",
    "--glob=!**/.git/**",
    "--glob=!**/.agent-ipc",
    "--glob=!**/.agent-ipc/**",
  );
  if (root.dependencySearchExcluded)
    args.push("--glob=!**/node_modules", "--glob=!**/node_modules/**");
  args.push("--", pattern, searchPath);
  return { args, mode: outputMode };
}
function runRipgrep(
  ripgrepPath: string,
  args: readonly string[],
): Promise<RipgrepResult> {
  return new Promise((resolveProcess, rejectProcess) => {
    const child = spawn(ripgrepPath, args, {
      env: process.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let outputTruncated = false;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 10_000);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (outputTruncated) return;
      const remaining = WORKSPACE_GREP_PROCESS_BYTES - stdoutBytes;
      if (chunk.length > remaining) {
        if (remaining > 0) {
          stdout.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        outputTruncated = true;
        child.kill();
        return;
      }
      stdout.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length >= 4_096) return;
      stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectProcess(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProcess({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr,
        code,
        outputTruncated,
        timedOut,
      });
    });
  });
}

export class WorkspaceTools {
  readonly #roots: readonly WorkspaceRoot[];
  readonly #statePath: string;
  readonly #ripgrepPath: string;
  #listCalls = 0;
  #readCalls = 0;
  #searchCalls = 0;
  #filesRead = 0;
  #bytesRead = 0;
  #searchHits = 0;
  #searchBytes = 0;
  #truncated = false;
  #errors = 0;

  private constructor(
    roots: readonly WorkspaceRoot[],
    statePath: string,
    ripgrepPath: string,
  ) {
    this.#roots = Object.freeze(
      [...roots].sort((left, right) => right.path.length - left.path.length),
    );
    this.#statePath = statePath;
    this.#ripgrepPath = ripgrepPath;
  }

  static async create(options: {
    readonly workspaceRoot: string;
    readonly baseRoot?: string;
    readonly reviewRoot?: string;
    readonly contextRoot?: string;
    readonly statePath: string;
    readonly ripgrepPath?: string;
    readonly dependencySearchExcluded?: boolean;
  }): Promise<WorkspaceTools> {
    const roots: WorkspaceRoot[] = [
      {
        name: "workspace",
        path: await canonicalDirectory(options.workspaceRoot, "workspace root"),
        dependencySearchExcluded: options.dependencySearchExcluded,
      },
    ];
    if (options.baseRoot !== undefined) {
      roots.push({
        name: "base",
        path: await canonicalDirectory(options.baseRoot, "base root"),
      });
    }
    if (options.reviewRoot !== undefined) {
      roots.push({
        name: "review",
        path: await canonicalDirectory(options.reviewRoot, "review root"),
      });
    }
    if (options.contextRoot !== undefined) {
      roots.push({
        name: "context",
        path: await canonicalDirectory(options.contextRoot, "context root"),
      });
    }
    if (!isAbsolute(options.statePath) || options.statePath.includes("\0")) {
      fail("state path must be absolute");
    }
    const ripgrepPath = options.ripgrepPath ?? "rg";
    if (
      ripgrepPath !== "rg" &&
      (!isAbsolute(ripgrepPath) || ripgrepPath.includes("\0"))
    ) {
      fail("ripgrep path must be absolute");
    }
    return new WorkspaceTools(roots, options.statePath, ripgrepPath);
  }

  stats(): WorkspaceToolsStats {
    return {
      version: 1,
      allowedTools: WORKSPACE_ALLOWED_TOOLS,
      listCalls: this.#listCalls,
      readCalls: this.#readCalls,
      searchCalls: this.#searchCalls,
      filesRead: this.#filesRead,
      bytesRead: this.#bytesRead,
      searchHits: this.#searchHits,
      searchBytes: this.#searchBytes,
      truncated: this.#truncated,
      errors: this.#errors,
    };
  }

  async saveState(): Promise<void> {
    await writeFile(
      this.#statePath,
      `${jsonText(this.stats())}
`,
      { encoding: "utf8", mode: 0o600 },
    );
  }

  private defaultPath(): string {
    return this.#roots.find((root) => root.name === "workspace")!.path;
  }

  private rootForPath(value: unknown, label: string): WorkspaceRoot {
    const target = assertSafeAbsolutePath(value, label);
    const root = this.#roots.find((candidate) =>
      isWithin(candidate.path, target),
    );
    if (root === undefined)
      fail(`${label} is outside the allowed workspace roots`);
    assertPrivateComponents(relative(root.path, target));
    return root;
  }

  private async resolvePath(
    value: unknown,
    label: string,
  ): Promise<{ path: string; root: WorkspaceRoot }> {
    const root = this.rootForPath(value, label);
    const target = resolve(value as string);
    if (!isWithin(root.path, target)) fail(`${label} escapes its allowed root`);
    let current = root.path;
    for (const component of relative(root.path, target)
      .split(sep)
      .filter(Boolean)) {
      current = join(current, component);
      let info;
      try {
        info = await lstat(current);
      } catch {
        fail(`${label} is unavailable`);
      }
      if (info.isSymbolicLink()) fail("symlinks are not allowed");
    }
    return { path: target, root };
  }

  private recordError(): void {
    this.#errors += 1;
  }

  async read(input: Record<string, unknown>): Promise<string> {
    if (++this.#readCalls > WORKSPACE_READ_CALLS) fail("read budget exceeded");
    const resolved = await this.resolvePath(input.file_path, "file_path");
    const info = await lstat(resolved.path);
    if (!info.isFile()) fail("file_path is not a regular file");
    const allowLarge = input.allow_large === true;
    if (
      input.allow_large !== undefined &&
      typeof input.allow_large !== "boolean"
    ) {
      fail("allow_large must be a boolean");
    }
    const maximum = allowLarge
      ? WORKSPACE_MAX_LARGE_FILE_BYTES
      : WORKSPACE_MAX_FILE_BYTES;
    if (info.size > maximum) {
      fail(
        allowLarge
          ? "file exceeds the maximum readable file limit"
          : "file exceeds the default readable file limit; set allow_large to true",
      );
    }
    const content = await readFile(resolved.path);
    if (isBinary(content)) fail("binary files cannot be read");
    const text = content.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const totalLines = lines.length;
    const offset = positiveInteger(
      input.offset,
      "offset",
      1,
      Number.MAX_SAFE_INTEGER,
    );
    const limit = positiveInteger(
      input.limit,
      "limit",
      WORKSPACE_DEFAULT_READ_LINES,
      Number.MAX_SAFE_INTEGER,
    );
    if (totalLines > 0 && offset > totalLines) {
      fail("offset is beyond the end of the file");
    }
    if (totalLines === 0 && offset !== 1) {
      fail("offset is beyond the end of the file");
    }
    const selected = lines
      .slice(Math.max(0, offset - 1), Math.max(0, offset - 1) + limit)
      .join("\n");
    const output = bounded(selected, WORKSPACE_READ_FILE_BYTES);
    const bytes = Buffer.byteLength(output.text, "utf8");
    if (this.#bytesRead + bytes > WORKSPACE_TOTAL_READ_BYTES) {
      this.#truncated = true;
      fail("total read budget exceeded");
    }
    this.#filesRead += 1;
    this.#bytesRead += bytes;
    this.#truncated ||= output.truncated;
    return jsonText({
      type: "text",
      file: {
        filePath: resolved.path,
        content: output.text,
        numLines: lineCount(output.text),
        startLine: offset,
        totalLines,
        ...(output.truncated ? { truncatedByTokenCap: true } : {}),
      },
    });
  }

  async glob(input: Record<string, unknown>): Promise<string> {
    if (++this.#listCalls > WORKSPACE_GLOB_CALLS) fail("glob budget exceeded");
    const started = performance.now();
    const pattern = normalizeGlobPattern(input.pattern);
    const matcher = new Bun.Glob(pattern);
    const pathValue = input.path ?? this.defaultPath();
    const resolved = await this.resolvePath(pathValue, "path");
    const info = await lstat(resolved.path);
    if (!info.isDirectory()) fail("path is not a directory");

    const filenames: string[] = [];
    let totalMatches = 0;
    let visited = 0;
    let truncated = false;
    const pending = [resolved.path];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        visited += 1;
        if (visited > WORKSPACE_MAX_WALK_ENTRIES) {
          truncated = true;
          this.#truncated = true;
          break;
        }
        if (skipSearchEntry(resolved.root, entry.name)) continue;
        const absolute = join(directory, entry.name);
        if (entry.isSymbolicLink()) fail("symlinks are not allowed");
        if (entry.isDirectory()) {
          pending.push(absolute);
          continue;
        }
        if (!entry.isFile()) fail("unsupported workspace entry");
        const relativePath = relative(resolved.path, absolute).replaceAll(
          sep,
          "/",
        );
        if (!matcher.match(relativePath)) continue;
        totalMatches += 1;
        if (filenames.length < WORKSPACE_GLOB_ENTRIES) filenames.push(absolute);
        else {
          truncated = true;
          this.#truncated = true;
        }
      }
      if (truncated) break;
    }
    filenames.sort((left, right) => left.localeCompare(right));
    return jsonText({
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      numFiles: filenames.length,
      filenames,
      truncated,
      totalMatches,
      countIsComplete: !truncated,
    });
  }
  async grep(input: Record<string, unknown>): Promise<string> {
    if (++this.#searchCalls > WORKSPACE_GREP_CALLS)
      fail("grep budget exceeded");
    if (this.#searchBytes >= WORKSPACE_TOTAL_GREP_BYTES) {
      this.#truncated = true;
      fail("total grep budget exceeded");
    }
    const pattern = stringArgument(input.pattern, "pattern", 1_024);
    if (pattern === undefined) fail("pattern is required");
    const pathValue = input.path ?? this.defaultPath();
    const resolved = await this.resolvePath(pathValue, "path");
    const info = await lstat(resolved.path);
    if (!info.isFile() && !info.isDirectory()) {
      fail("path must be a file or directory");
    }
    const globFilter = stringArgument(input.glob, "glob", 256);
    const estimatedScanBytes = await estimateGrepScanBytes(
      resolved.root,
      resolved.path,
      globFilter,
    );
    if (estimatedScanBytes > WORKSPACE_MAX_GREP_SCAN_BYTES) {
      this.#truncated = true;
      fail("grep scan budget exceeded");
    }
    const offset = nonNegativeInteger(input.offset, "offset", 0);
    const requestedLimit = nonNegativeInteger(
      input.head_limit,
      "head_limit",
      WORKSPACE_GREP_HITS,
    );
    const { args, mode } = buildRipgrepArgs(
      resolved.root,
      input,
      pattern,
      resolved.path,
    );
    let processResult: RipgrepResult;
    try {
      processResult = await runRipgrep(this.#ripgrepPath, args);
    } catch {
      fail("ripgrep is unavailable");
    }
    if (processResult.code === 2) {
      fail(`ripgrep failed: ${processResult.stderr.trim() || "unknown error"}`);
    }
    const rawLines: string[] = [];
    const rawPaths: string[] = [];
    const filenames = new Set<string>();
    let numMatches = 0;
    let totalLines = 0;
    let scannedBytes = 0;
    const captureIncomplete =
      processResult.outputTruncated || processResult.timedOut;
    const stdoutLines = completeStdoutLines(
      processResult.stdout,
      captureIncomplete,
    );
    if (mode === "content") {
      for (const raw of stdoutLines) {
        if (!raw.startsWith("{")) continue;
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          fail("ripgrep produced invalid JSON");
        }
        if (record.type === "summary") {
          const summary =
            (
              record.data as
                | { stats?: { bytes_searched?: unknown } }
                | undefined
            )?.stats ??
            (record.stats as { bytes_searched?: unknown } | undefined);
          if (
            typeof summary?.bytes_searched === "number" &&
            Number.isSafeInteger(summary.bytes_searched)
          ) {
            scannedBytes += summary.bytes_searched;
          }
          continue;
        }
        const data = record.data as Record<string, unknown> | undefined;
        const path = (data?.path as { text?: unknown } | undefined)?.text;
        const line = data?.line_number;
        const lines = (data?.lines as { text?: unknown } | undefined)?.text;
        if (
          (record.type !== "match" && record.type !== "context") ||
          typeof path !== "string" ||
          typeof line !== "number" ||
          typeof lines !== "string"
        ) {
          continue;
        }
        const text = lines.replace(/\r?\n$/, "");
        const showNumber = input["-n"] !== false;
        const submatches = Array.isArray(data?.submatches)
          ? data.submatches
              .map((submatch) => {
                const match = (submatch as { match?: { text?: unknown } })
                  .match;
                return typeof match?.text === "string" ? match.text : undefined;
              })
              .filter((match): match is string => match !== undefined)
          : [];
        const countMatches =
          record.type === "match" ? Math.max(1, submatches.length) : 0;
        if (countMatches > 0) {
          numMatches += countMatches;
          filenames.add(path);
        }
        if (record.type === "match") {
          const values =
            input["-o"] === true && submatches.length > 0 ? submatches : [text];
          for (const value of values) {
            rawLines.push(
              showNumber ? `${path}:${line}:${value}` : `${path}:${value}`,
            );
            rawPaths.push(path);
            totalLines += 1;
          }
        } else if (record.type === "context") {
          rawLines.push(
            showNumber ? `${path}-${line}-${text}` : `${path}-${text}`,
          );
          rawPaths.push(path);
          totalLines += 1;
        }
      }
    } else {
      for (const raw of stdoutLines) {
        const line = raw.trimEnd();
        if (line.length === 0) continue;
        if (mode === "files_with_matches") {
          filenames.add(line);
          rawLines.push(line);
          rawPaths.push(line);
          totalLines += 1;
          continue;
        }
        const separator = line.lastIndexOf(":");
        if (separator <= 0) continue;
        const path = line.slice(0, separator);
        const count = Number(line.slice(separator + 1));
        if (!Number.isSafeInteger(count) || count < 0) continue;
        filenames.add(path);
        numMatches += count;
        rawLines.push(`${path}:${count}`);
        rawPaths.push(path);
        totalLines += 1;
      }
    }
    if (scannedBytes > WORKSPACE_MAX_GREP_SCAN_BYTES) {
      this.#truncated = true;
      fail("grep scan budget exceeded");
    }
    const paged = finishWithinLimit(rawLines, offset, requestedLimit);
    const output = boundedLines(paged.selected, WORKSPACE_GREP_RESPONSE_BYTES);
    const bytes = Buffer.byteLength(output.text, "utf8");
    if (this.#searchBytes + bytes > WORKSPACE_TOTAL_GREP_BYTES) {
      this.#truncated = true;
      fail("total grep budget exceeded");
    }
    this.#searchHits += output.lines.length;
    this.#searchBytes += bytes;
    const truncated =
      processResult.outputTruncated ||
      processResult.timedOut ||
      paged.truncated ||
      output.truncated;
    this.#truncated ||= truncated;
    const selectedFilenames = [
      ...new Set(
        rawPaths.slice(
          paged.appliedOffset,
          paged.appliedOffset + output.lines.length,
        ),
      ),
    ].sort((left, right) => left.localeCompare(right));
    return jsonText({
      mode,
      numFiles: selectedFilenames.length,
      filenames: selectedFilenames,
      ...(output.text.length > 0 ? { content: output.text } : {}),
      ...(mode === "content" ? { numLines: output.lines.length } : {}),
      ...(numMatches > 0 ? { numMatches } : {}),
      totalFiles: filenames.size,
      ...(mode === "content" ? { totalLines } : {}),
      appliedLimit: paged.appliedLimit,
      appliedOffset: paged.appliedOffset,
      truncated,
      ...(processResult.timedOut ? { timedOut: true } : {}),
    });
  }
  async call(name: string, input: unknown): Promise<string> {
    try {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        fail("tool arguments must be an object");
      }
      const args = input as Record<string, unknown>;
      switch (name) {
        case "Read":
          return await this.read(args);
        case "Glob":
          return await this.glob(args);
        case "Grep":
          return await this.grep(args);
        default:
          fail("unknown workspace tool");
      }
    } catch (error) {
      this.recordError();
      throw error;
    } finally {
      await this.saveState().catch(() => {});
    }
  }
}

export const WORKSPACE_TOOL_DEFINITIONS = [
  {
    name: "Read",
    description:
      "Read a UTF-8 text file from an allowed workspace root. Paths must be absolute. PDF, image, and notebook formats are not supported.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        offset: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1 },
        allow_large: { type: "boolean" },
      },
      required: ["file_path"],
      additionalProperties: false,
    },
  },
  {
    name: "Glob",
    description:
      "Find files by glob pattern under an allowed workspace root. Returned paths are absolute.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "Grep",
    description:
      "Search file contents under an allowed workspace root with structured ripgrep options.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        output_mode: {
          type: "string",
          enum: ["content", "files_with_matches", "count"],
        },
        "-B": { type: "integer", minimum: 0 },
        "-A": { type: "integer", minimum: 0 },
        "-C": { type: "integer", minimum: 0 },
        context: { type: "integer", minimum: 0 },
        "-n": { type: "boolean" },
        "-i": { type: "boolean" },
        "-o": { type: "boolean" },
        type: { type: "string" },
        head_limit: { type: "integer", minimum: 0 },
        offset: { type: "integer", minimum: 0 },
        multiline: { type: "boolean" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
] as const;
function writeMessage(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id: unknown, value: unknown): void {
  writeMessage({ jsonrpc: "2.0", id, result: value });
}

function error(id: unknown, code: number, message: string): void {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function assertNoSensitiveEnvironment(): void {
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || value.length === 0) continue;
    if (
      name.startsWith("GITHUB_") ||
      name.startsWith("GH_") ||
      name.startsWith("ACTIONS_") ||
      name.endsWith("_API_KEY") ||
      name.endsWith("_TOKEN")
    ) {
      fail(
        `workspace tools server inherited a sensitive environment variable: ${name}`,
      );
    }
  }
}

async function runServer(): Promise<void> {
  assertNoSensitiveEnvironment();
  const workspaceRoot = process.argv[2];
  const baseRoot = process.argv[3] || undefined;
  const reviewRoot = process.argv[4] || undefined;
  const contextRoot = process.argv[5] || undefined;
  const statePath = process.argv[6];
  const ripgrepPath = process.argv[7] || undefined;
  if (!workspaceRoot || !statePath) {
    fail("workspace tools server requires workspace and state paths");
  }
  const tools = await WorkspaceTools.create({
    workspaceRoot,
    ...(baseRoot === undefined ? {} : { baseRoot }),
    ...(reviewRoot === undefined ? {} : { reviewRoot }),
    ...(contextRoot === undefined ? {} : { contextRoot }),
    statePath,
    dependencySearchExcluded:
      process.argv[8] === "exclude-installed-dependencies",
    ...(ripgrepPath === undefined ? {} : { ripgrepPath }),
  });
  await tools.saveState();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(line) as Record<string, unknown>;
    } catch {
      error(null, -32700, "parse error");
      continue;
    }
    const id = request.id;
    const method = request.method;
    if (typeof method !== "string") {
      error(id, -32600, "invalid request");
      continue;
    }
    if (method === "initialize") {
      const params =
        typeof request.params === "object" && request.params !== null
          ? (request.params as Record<string, unknown>)
          : {};
      result(id, {
        protocolVersion:
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "workspace", version: "1.0.0" },
      });
      continue;
    }
    if (method === "notifications/initialized") continue;
    if (method === "ping") {
      result(id, {});
      continue;
    }
    if (method === "tools/list") {
      result(id, { tools: WORKSPACE_TOOL_DEFINITIONS });
      continue;
    }
    if (method === "tools/call") {
      const params =
        typeof request.params === "object" && request.params !== null
          ? (request.params as Record<string, unknown>)
          : {};
      const name = params.name;
      if (typeof name !== "string") {
        error(id, -32602, "tool name is required");
        continue;
      }
      try {
        const text = await tools.call(name, params.arguments ?? {});
        result(id, { content: [{ type: "text", text }], isError: false });
      } catch (toolError) {
        result(id, {
          content: [
            {
              type: "text",
              text:
                toolError instanceof Error ? toolError.message : "tool failed",
            },
          ],
          isError: true,
        });
      }
      continue;
    }
    error(id, -32601, "method not found");
  }
  await tools.saveState().catch(() => {});
}

if (import.meta.main) {
  runServer().catch((errorValue) => {
    process.stderr.write(
      `${errorValue instanceof Error ? errorValue.message : "workspace tools server failed"}\n`,
    );
    process.exitCode = 1;
  });
}
