#!/usr/bin/env bun
import {
  lstat,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { createInterface } from "node:readline";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const REPOSITORY_READ_FILE_BYTES = 64 * 1024;
export const REPOSITORY_TOTAL_READ_BYTES = 4 * 1024 * 1024;
export const REPOSITORY_READ_CALLS = 100;
export const REPOSITORY_SEARCH_CALLS = 50;
export const REPOSITORY_SEARCH_RESPONSE_BYTES = 32 * 1024;
export const REPOSITORY_SEARCH_HITS = 50;
export const REPOSITORY_TOTAL_SEARCH_BYTES = 1024 * 1024;
export const REPOSITORY_LIST_CALLS = 100;
export const REPOSITORY_LIST_ENTRIES = 250;
export const REPOSITORY_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const REPOSITORY_MAX_REVIEW_FILE_BYTES = 24 * 1024 * 1024;
export const REPOSITORY_MAX_SEARCH_SCAN_BYTES = 16 * 1024 * 1024;

type Revision = "head" | "base";

export type RepositoryContextStats = {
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

const ALLOWED_TOOLS = Object.freeze([
  "list_files",
  "search_text",
  "read_file",
  "list_review_files",
  "read_review_file",
]);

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

function safeRelativePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    value.includes("\\")
  ) {
    fail("path must be a safe repository-relative path");
  }
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value) || isAbsolute(value)) {
    fail("absolute paths are not allowed");
  }
  const components = value.split("/");
  for (const component of components) {
    if (component === "." || component === ".." || component === ".git") {
      fail("path traversal and .git are not allowed");
    }
  }
  return components.filter((component) => component.length > 0).join("/");
}

async function canonicalDirectory(
  value: string,
  label: string,
): Promise<string> {
  if (!isAbsolute(value) || value.includes("\0")) fail(`${label} is invalid`);
  const canonical = await realpath(resolve(value));
  const stat = await lstat(canonical);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail(`${label} must be a real directory`);
  }
  return canonical;
}

async function resolveWithoutSymlinks(
  root: string,
  value: unknown,
): Promise<string> {
  const relativePath = safeRelativePath(value);
  let current = root;
  for (const component of relativePath.split("/").filter(Boolean)) {
    current = join(current, component);
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) fail("symlinks are not allowed");
  }
  const target = resolve(root, relativePath);
  if (!isWithin(root, target)) fail("path escapes its allowed root");
  return target;
}

function globExpression(pattern: string): RegExp {
  if (pattern.length === 0 || pattern.length > 256 || pattern.includes("\0")) {
    fail("glob is invalid");
  }
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    }
  }
  return new RegExp(source + "$");
}

function isBinary(value: Buffer): boolean {
  return value.includes(0);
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
      "\n[Output truncated by repository context budget.]",
    truncated: true,
  };
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export class RepositoryContextTools {
  readonly #roots: Readonly<Record<Revision | "review", string>>;
  readonly #statePath: string;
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
    roots: Readonly<Record<Revision | "review", string>>,
    statePath: string,
  ) {
    this.#roots = roots;
    this.#statePath = statePath;
  }

  static async create(options: {
    readonly headRoot: string;
    readonly baseRoot: string;
    readonly reviewRoot: string;
    readonly statePath: string;
  }): Promise<RepositoryContextTools> {
    const roots = {
      head: await canonicalDirectory(options.headRoot, "head root"),
      base: await canonicalDirectory(options.baseRoot, "base root"),
      review: await canonicalDirectory(options.reviewRoot, "review root"),
    };
    if (!isAbsolute(options.statePath) || options.statePath.includes("\0")) {
      fail("state path must be absolute");
    }
    return new RepositoryContextTools(roots, options.statePath);
  }

  stats(): RepositoryContextStats {
    return {
      version: 1,
      allowedTools: ALLOWED_TOOLS,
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
      {
        encoding: "utf8",
        mode: 0o600,
      },
    );
  }

  private root(revision: unknown): string {
    if (revision !== "head" && revision !== "base") {
      fail("revision must be head or base");
    }
    return this.#roots[revision];
  }

  private recordError(): void {
    this.#errors += 1;
  }

  async listFiles(input: Record<string, unknown>): Promise<string> {
    if (++this.#listCalls > REPOSITORY_LIST_CALLS) fail("list budget exceeded");
    const revision = input.revision ?? "head";
    const root = this.root(revision);
    const path = await resolveWithoutSymlinks(root, input.path ?? "");
    const stat = await lstat(path);
    if (!stat.isDirectory()) fail("list path is not a directory");
    const depth = input.depth === undefined ? 1 : input.depth;
    if (
      typeof depth !== "number" ||
      !Number.isSafeInteger(depth) ||
      depth < 0 ||
      depth > 3
    ) {
      fail("depth must be an integer from 0 to 3");
    }
    const entries: Array<{
      path: string;
      type: "file" | "directory";
      bytes?: number;
    }> = [];
    const queue: Array<{ directory: string; depth: number }> = [
      { directory: path, depth },
    ];
    while (queue.length > 0 && entries.length < REPOSITORY_LIST_ENTRIES) {
      const current = queue.shift()!;
      const listed = await readdir(current.directory, { withFileTypes: true });
      for (const entry of listed) {
        const absolute = join(current.directory, entry.name);
        if (entry.isSymbolicLink()) fail("symlinks are not allowed");
        if (!entry.isDirectory() && !entry.isFile())
          fail("unsupported repository entry");
        const relativePath = relative(root, absolute).replaceAll(sep, "/");
        if (entry.isDirectory()) {
          entries.push({ path: relativePath, type: "directory" });
          if (current.depth > 0) {
            queue.push({ directory: absolute, depth: current.depth - 1 });
          }
        } else {
          const fileStat = await lstat(absolute);
          entries.push({
            path: relativePath,
            type: "file",
            bytes: fileStat.size,
          });
        }
        if (entries.length >= REPOSITORY_LIST_ENTRIES) break;
      }
    }
    if (entries.length >= REPOSITORY_LIST_ENTRIES) this.#truncated = true;
    return jsonText({
      revision,
      path: safeRelativePath(input.path ?? ""),
      entries,
      truncated: entries.length >= REPOSITORY_LIST_ENTRIES,
    });
  }

  private async walk(
    root: string,
    start: string,
    onFile: (path: string, absolute: string) => Promise<boolean>,
  ): Promise<void> {
    const stat = await lstat(start);
    if (stat.isFile()) {
      await onFile(relative(root, start).replaceAll(sep, "/"), start);
      return;
    }
    if (!stat.isDirectory()) fail("search path is unsupported");
    const pending = [start];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const absolute = join(directory, entry.name);
        if (entry.isSymbolicLink()) fail("symlinks are not allowed");
        if (entry.isDirectory()) {
          pending.push(absolute);
          continue;
        }
        if (!entry.isFile()) fail("unsupported repository entry");
        const shouldContinue = await onFile(
          relative(root, absolute).replaceAll(sep, "/"),
          absolute,
        );
        if (!shouldContinue) return;
      }
    }
  }

  async searchText(input: Record<string, unknown>): Promise<string> {
    if (++this.#searchCalls > REPOSITORY_SEARCH_CALLS)
      fail("search budget exceeded");
    if (this.#searchBytes >= REPOSITORY_TOTAL_SEARCH_BYTES) {
      this.#truncated = true;
      fail("total search budget exceeded");
    }
    const revision = input.revision ?? "head";
    const root = this.root(revision);
    const query = input.query;
    if (
      typeof query !== "string" ||
      query.length === 0 ||
      query.length > 256 ||
      query.includes("\0")
    ) {
      fail("query must be 1-256 characters without NUL");
    }
    const glob =
      input.glob === undefined ? undefined : globExpression(String(input.glob));
    const start = await resolveWithoutSymlinks(root, input.path ?? "");
    const hits: Array<{ path: string; line: number; text: string }> = [];
    let scannedBytes = 0;
    let responseBytes = 0;
    let responseTruncated = false;
    await this.walk(root, start, async (path, absolute) => {
      if (glob && !glob.test(path)) return true;
      const stat = await lstat(absolute);
      if (stat.size > REPOSITORY_MAX_FILE_BYTES) {
        this.#truncated = true;
        responseTruncated = true;
        return true;
      }
      scannedBytes += stat.size;
      if (scannedBytes > REPOSITORY_MAX_SEARCH_SCAN_BYTES) {
        this.#truncated = true;
        responseTruncated = true;
        return false;
      }
      const content = await readFile(absolute);
      if (isBinary(content)) return true;
      const lines = content.toString("utf8").split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (!line.includes(query)) continue;
        const hit = { path, line: index + 1, text: line.slice(0, 500) };
        const bytes = Buffer.byteLength(jsonText(hit), "utf8");
        if (responseBytes + bytes > REPOSITORY_SEARCH_RESPONSE_BYTES) {
          this.#truncated = true;
          responseTruncated = true;
          return false;
        }
        if (this.#searchBytes + bytes > REPOSITORY_TOTAL_SEARCH_BYTES) {
          this.#truncated = true;
          fail("total search budget exceeded");
        }
        hits.push(hit);
        responseBytes += bytes;
        this.#searchHits += 1;
        this.#searchBytes += bytes;
        if (hits.length >= REPOSITORY_SEARCH_HITS) {
          this.#truncated = true;
          responseTruncated = true;
          return false;
        }
      }
      return true;
    });
    return jsonText({ revision, query, hits, truncated: responseTruncated });
  }

  async readFile(input: Record<string, unknown>): Promise<string> {
    if (++this.#readCalls > REPOSITORY_READ_CALLS) fail("read budget exceeded");
    const revision = input.revision ?? "head";
    const root = this.root(revision);
    const path = await resolveWithoutSymlinks(root, input.path);
    const stat = await lstat(path);
    if (!stat.isFile()) fail("read path is not a file");
    if (stat.size > REPOSITORY_MAX_FILE_BYTES)
      fail("file exceeds the readable file limit");
    const content = await readFile(path);
    if (isBinary(content)) fail("binary files cannot be read");
    const lines = content.toString("utf8").split(/\r?\n/);
    const startLine = input.start_line ?? 1;
    const endLine = input.end_line ?? lines.length;
    if (
      typeof startLine !== "number" ||
      typeof endLine !== "number" ||
      !Number.isSafeInteger(startLine) ||
      !Number.isSafeInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      startLine > lines.length
    ) {
      fail("line range is invalid");
    }
    const selected = lines
      .slice(startLine - 1, Math.min(endLine, lines.length))
      .join("\n");
    const output = bounded(selected, REPOSITORY_READ_FILE_BYTES);
    const bytes = Buffer.byteLength(output.text, "utf8");
    if (this.#bytesRead + bytes > REPOSITORY_TOTAL_READ_BYTES) {
      this.#truncated = true;
      fail("total read budget exceeded");
    }
    this.#filesRead += 1;
    this.#bytesRead += bytes;
    this.#truncated ||= output.truncated;
    return jsonText({
      revision,
      path: safeRelativePath(input.path),
      startLine,
      endLine: Math.min(endLine, lines.length),
      content: output.text,
      truncated: output.truncated,
    });
  }

  async listReviewFiles(input: Record<string, unknown>): Promise<string> {
    if (++this.#listCalls > REPOSITORY_LIST_CALLS) fail("list budget exceeded");
    const root = this.#roots.review;
    const path = await resolveWithoutSymlinks(root, input.path ?? "");
    const stat = await lstat(path);
    if (!stat.isDirectory()) fail("review list path is not a directory");
    const depth = input.depth === undefined ? 1 : input.depth;
    if (
      typeof depth !== "number" ||
      !Number.isSafeInteger(depth) ||
      depth < 0 ||
      depth > 3
    ) {
      fail("depth must be an integer from 0 to 3");
    }
    const entries: Array<{
      path: string;
      type: "file" | "directory";
      bytes?: number;
    }> = [];
    const queue: Array<{ directory: string; depth: number }> = [
      { directory: path, depth },
    ];
    while (queue.length > 0 && entries.length < REPOSITORY_LIST_ENTRIES) {
      const current = queue.shift()!;
      const listed = await readdir(current.directory, { withFileTypes: true });
      for (const entry of listed) {
        const absolute = join(current.directory, entry.name);
        if (entry.isSymbolicLink()) fail("symlinks are not allowed");
        if (!entry.isDirectory() && !entry.isFile())
          fail("unsupported review entry");
        const relativePath = relative(root, absolute).replaceAll(sep, "/");
        if (entry.isDirectory()) {
          entries.push({ path: relativePath, type: "directory" });
          if (current.depth > 0) {
            queue.push({ directory: absolute, depth: current.depth - 1 });
          }
        } else {
          const fileStat = await lstat(absolute);
          entries.push({
            path: relativePath,
            type: "file",
            bytes: fileStat.size,
          });
        }
        if (entries.length >= REPOSITORY_LIST_ENTRIES) break;
      }
    }
    if (entries.length >= REPOSITORY_LIST_ENTRIES) this.#truncated = true;
    return jsonText({
      root: "review",
      path: safeRelativePath(input.path ?? ""),
      entries,
      truncated: entries.length >= REPOSITORY_LIST_ENTRIES,
    });
  }

  async readReviewFile(input: Record<string, unknown>): Promise<string> {
    if (++this.#readCalls > REPOSITORY_READ_CALLS) fail("read budget exceeded");
    const path = await resolveWithoutSymlinks(this.#roots.review, input.path);
    const stat = await lstat(path);
    if (!stat.isFile()) fail("review path is not a file");
    if (stat.size > REPOSITORY_MAX_REVIEW_FILE_BYTES)
      fail("review file exceeds the readable file limit");
    const content = await readFile(path);
    if (isBinary(content)) fail("binary review files cannot be read");
    const lines = content.toString("utf8").split(/\r?\n/);
    const startLine = input.start_line ?? 1;
    const endLine = input.end_line ?? lines.length;
    if (
      typeof startLine !== "number" ||
      typeof endLine !== "number" ||
      !Number.isSafeInteger(startLine) ||
      !Number.isSafeInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      startLine > lines.length
    ) {
      fail("line range is invalid");
    }
    const selected = lines
      .slice(startLine - 1, Math.min(endLine, lines.length))
      .join("\n");
    const output = bounded(selected, REPOSITORY_READ_FILE_BYTES);
    const bytes = Buffer.byteLength(output.text, "utf8");
    if (this.#bytesRead + bytes > REPOSITORY_TOTAL_READ_BYTES) {
      this.#truncated = true;
      fail("total read budget exceeded");
    }
    this.#filesRead += 1;
    this.#bytesRead += bytes;
    this.#truncated ||= output.truncated;
    return jsonText({
      root: "review",
      path: safeRelativePath(input.path),
      startLine,
      endLine: Math.min(endLine, lines.length),
      content: output.text,
      truncated: output.truncated,
    });
  }

  async call(name: string, input: unknown): Promise<string> {
    try {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        fail("tool arguments must be an object");
      }
      const args = input as Record<string, unknown>;
      switch (name) {
        case "list_files":
          return await this.listFiles(args);
        case "search_text":
          return await this.searchText(args);
        case "read_file":
          return await this.readFile(args);
        case "list_review_files":
          return await this.listReviewFiles(args);
        case "read_review_file":
          return await this.readReviewFile(args);
        default:
          fail("unknown repository-context tool");
      }
    } catch (error) {
      this.recordError();
      throw error;
    } finally {
      await this.saveState().catch(() => {});
    }
  }
}

const TOOLS = [
  {
    name: "list_files",
    description:
      "List files and directories in the read-only head or base repository snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        revision: { type: "string", enum: ["head", "base"] },
        depth: { type: "integer", minimum: 0, maximum: 3 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_text",
    description:
      "Search text files in the read-only head or base repository snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        revision: { type: "string", enum: ["head", "base"] },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description:
      "Read a text file or line range from the read-only head or base snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        revision: { type: "string", enum: ["head", "base"] },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_review_files",
    description: "List the aggregate diff and review metadata files.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        depth: { type: "integer", minimum: 0, maximum: 3 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_review_file",
    description: "Read the aggregate diff or a per-file patch by line range.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["path"],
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
  const exact = new Set([
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "DEFAULT_WORKFLOW_TOKEN",
    "CODEX_MAIN_API_KEY",
    "CODEX_SUBAGENT_API_KEY",
    "CLAUDE_MAIN_API_KEY",
    "CLAUDE_SUBAGENT_API_KEY",
    "CODEBUDDY_API_KEY",
    "CODEX_GATEWAY_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CODEBUDDY_AUTH_TOKEN",
  ]);
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || value.length === 0) continue;
    if (
      exact.has(name) ||
      name.startsWith("GITHUB_") ||
      name.startsWith("GH_") ||
      name.startsWith("ACTIONS_") ||
      name.endsWith("_API_KEY") ||
      name.endsWith("_TOKEN")
    ) {
      fail(
        `repository context server inherited a sensitive environment variable: ${name}`,
      );
    }
  }
}

async function runServer(): Promise<void> {
  assertNoSensitiveEnvironment();
  const headRoot = process.argv[2];
  const baseRoot = process.argv[3];
  const reviewRoot = process.argv[4];
  const statePath = process.argv[5];
  if (!headRoot || !baseRoot || !reviewRoot || !statePath) {
    fail(
      "repository context server requires head, base, review and state paths",
    );
  }
  const tools = await RepositoryContextTools.create({
    headRoot,
    baseRoot,
    reviewRoot,
    statePath,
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
        serverInfo: { name: "repository-context", version: "1.0.0" },
      });
      continue;
    }
    if (method === "notifications/initialized") continue;
    if (method === "ping") {
      result(id, {});
      continue;
    }
    if (method === "tools/list") {
      result(id, { tools: TOOLS });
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
      `${errorValue instanceof Error ? errorValue.message : "repository context server failed"}\n`,
    );
    process.exitCode = 1;
  });
}
