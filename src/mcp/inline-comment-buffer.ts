import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { basename, isAbsolute, join } from "path";
import { actionTempRoot } from "../../base-action/src/temp-paths";

/**
 * File name owned by the buffer module. Callers pass a run directory (or a
 * full path with this name), never an arbitrary file, so a mistaken or
 * model-supplied path cannot make the reader consume unrelated files.
 */
export const INLINE_COMMENT_BUFFER_FILENAME = "inline-comments.jsonl";

/**
 * Legacy shared path. Only the legacy Claude flow keeps using it until the
 * outer entrypoint passes a per-run path; new backends must not.
 */
export function legacyInlineCommentBufferPath(env?: NodeJS.ProcessEnv) {
  return join(actionTempRoot(env), "inline-comments-buffer.jsonl");
}

/**
 * Host-owned server environment variable carrying this run's buffer path.
 * It is set in the generated MCP server definition, not read from the agent's
 * shell, and `resolveProducedBufferPath` validates it before use.
 */
export const INLINE_COMMENT_BUFFER_ENV = "INLINE_COMMENT_BUFFER_PATH";

export type InlineCommentBufferPathErrorCode =
  | "RELATIVE_RUN_DIR"
  | "INVALID_CONFIGURED_PATH";

/** Typed failure for buffer paths; messages contain paths, never contents. */
export class InlineCommentBufferPathError extends Error {
  readonly code: InlineCommentBufferPathErrorCode;

  constructor(
    code: InlineCommentBufferPathErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "InlineCommentBufferPathError";
    this.code = code;
  }
}

/**
 * Builds the buffer path for a caller-owned run directory.
 *
 * The host chooses the run directory; this module owns the file name. A
 * relative directory is rejected instead of resolved against a working
 * directory the agent could influence.
 */
export function resolveRunBufferPath(runDir: string): string {
  if (typeof runDir !== "string" || runDir === "" || !isAbsolute(runDir)) {
    throw new InlineCommentBufferPathError(
      "RELATIVE_RUN_DIR",
      "the inline comment buffer needs an absolute run directory",
    );
  }
  return join(runDir, INLINE_COMMENT_BUFFER_FILENAME);
}

/**
 * Producer-side resolution for the MCP server.
 *
 * `configured` comes from the host-generated server environment, not from the
 * agent's shell. An unset value keeps the legacy shared path so the existing
 * Claude flow does not change; a configured value must be an absolute path
 * with the module-owned file name, otherwise the server fails visibly instead
 * of silently writing somewhere else.
 */
export function resolveProducedBufferPath(
  configured: string | undefined,
  env?: NodeJS.ProcessEnv,
): string {
  if (configured === undefined || configured.trim() === "") {
    return legacyInlineCommentBufferPath(env);
  }

  const path = configured.trim();
  if (!isAbsolute(path) || basename(path) !== INLINE_COMMENT_BUFFER_FILENAME) {
    throw new InlineCommentBufferPathError(
      "INVALID_CONFIGURED_PATH",
      `the configured inline comment buffer must be an absolute path ending in ${INLINE_COMMENT_BUFFER_FILENAME}`,
    );
  }
  return path;
}

/**
 * Consumer-side guard. A new backend path must be explicit and must point at
 * this module's buffer file; there is no fallback to the legacy shared path.
 */
export function assertExplicitBufferPath(path: string): string {
  if (
    typeof path !== "string" ||
    path === "" ||
    !isAbsolute(path) ||
    basename(path) !== INLINE_COMMENT_BUFFER_FILENAME
  ) {
    throw new InlineCommentBufferPathError(
      "INVALID_CONFIGURED_PATH",
      `the inline comment buffer path must be absolute and end in ${INLINE_COMMENT_BUFFER_FILENAME}`,
    );
  }
  return path;
}

export type BufferedCommentMatch = {
  path: string;
  line?: number;
  startLine?: number;
  body: string;
  /**
   * Optional disambiguators. They are part of the identity: an omitted `side`
   * means RIGHT (the side a post uses when the field is absent), and an
   * omitted `commit_id` means "not pinned to a commit". A call that omits
   * `side` therefore still matches a buffered RIGHT entry, while a LEFT post
   * never removes a buffered RIGHT comment that happens to share path, line
   * and body.
   */
  side?: "LEFT" | "RIGHT";
  commit_id?: string;
};

export type BufferedCommentRecord = BufferedCommentMatch & {
  ts?: string;
  confirmed?: boolean;
};

export type BufferedCommentRead = {
  records: BufferedCommentRecord[];
  /** Lines that could not be parsed or were not a comment object. */
  malformedLineCount: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toBufferedCommentRecord(
  value: unknown,
): BufferedCommentRecord | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.path !== "string" || value.path === "") return undefined;
  if (typeof value.body !== "string") return undefined;

  const record: BufferedCommentRecord = { path: value.path, body: value.body };
  if (value.line !== undefined) {
    if (typeof value.line !== "number") return undefined;
    record.line = value.line;
  }
  if (value.startLine !== undefined) {
    if (typeof value.startLine !== "number") return undefined;
    record.startLine = value.startLine;
  }
  if (value.side !== undefined) {
    if (value.side !== "LEFT" && value.side !== "RIGHT") return undefined;
    record.side = value.side;
  }
  if (value.commit_id !== undefined) {
    if (typeof value.commit_id !== "string") return undefined;
    record.commit_id = value.commit_id;
  }
  if (value.confirmed !== undefined) {
    if (typeof value.confirmed !== "boolean") return undefined;
    record.confirmed = value.confirmed;
  }
  if (value.ts !== undefined) {
    if (typeof value.ts !== "string") return undefined;
    record.ts = value.ts;
  }
  return record;
}

/**
 * Reads a buffer file. Returns `null` when the file does not exist so the
 * caller can distinguish "nothing buffered" from "cannot read". Unparseable
 * lines are counted and kept for cleanup rather than dropped silently.
 */
export function readBufferedComments(
  bufferPath: string,
): BufferedCommentRead | null {
  let raw: string;
  try {
    raw = readFileSync(bufferPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }

  const records: BufferedCommentRecord[] = [];
  let malformedLineCount = 0;
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLineCount++;
      continue;
    }
    const record = toBufferedCommentRecord(parsed);
    if (record === undefined) {
      malformedLineCount++;
      continue;
    }
    records.push(record);
  }

  return { records, malformedLineCount };
}

/**
 * Identity of a buffered call.
 *
 * `side` and `commit_id` are included because two calls that anchor to
 * different diff sides or different commits are different comments: merging
 * them would either drop a real review comment (removal) or post one of them
 * twice (dedupe). `side` is normalized to `RIGHT`, the value a post uses when
 * the field is omitted, so an old path/line/body caller still matches entries
 * written by the tool's default side; `commit_id` stays `null` when it is not
 * pinned, so an unpinned call is never confused with a pinned one.
 */
function recordKey(record: BufferedCommentMatch): string {
  return JSON.stringify([
    record.path,
    record.line ?? null,
    record.startLine ?? null,
    record.side ?? "RIGHT",
    record.commit_id ?? null,
    record.body,
  ]);
}

/**
 * Drops exact duplicate buffered calls. The model may issue the same call
 * more than once; posting it twice is the failure this prevents. The first
 * occurrence is kept.
 */
export function dedupeBufferedComments(
  records: readonly BufferedCommentRecord[],
): { records: BufferedCommentRecord[]; duplicates: number } {
  const seen = new Set<string>();
  const unique: BufferedCommentRecord[] = [];
  let duplicates = 0;

  for (const record of records) {
    const key = recordKey(record);
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    unique.push(record);
  }

  return { records: unique, duplicates };
}

/**
 * Removes the given entries from the buffer in one atomic rewrite. Lines that
 * cannot be parsed are preserved. Entries that were not matched (for example a
 * comment whose post failed) stay in the buffer so a later retry can post them.
 */
export function removeBufferedComments(
  matches: readonly BufferedCommentMatch[],
  bufferPath: string,
): { removed: number; remaining: number } {
  if (matches.length === 0 || !existsSync(bufferPath)) {
    return { removed: 0, remaining: 0 };
  }

  const wanted = new Set(matches.map(recordKey));
  const kept: string[] = [];
  let removed = 0;

  for (const line of readFileSync(bufferPath, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      kept.push(line);
      continue;
    }
    const record = toBufferedCommentRecord(parsed);
    if (record !== undefined && wanted.has(recordKey(record))) {
      removed++;
      continue;
    }
    kept.push(line);
  }

  if (removed === 0) {
    return { removed: 0, remaining: kept.length };
  }

  const temporary = `${bufferPath}.tmp`;
  writeFileSync(temporary, kept.length > 0 ? kept.join("\n") + "\n" : "", {
    mode: 0o600,
  });
  renameSync(temporary, bufferPath);

  return { removed, remaining: kept.length };
}

/**
 * Remove any buffered inline comment that matches an already-posted comment.
 *
 * When a comment is posted live (confirmed=true), an earlier buffered copy of
 * the same comment must be dropped so the post-session replay step does not
 * post it a second time. The model frequently re-issues a buffered call with
 * confirmed=true after reading the "Set confirmed=true to post immediately"
 * reply; previously the original buffered entry was left behind and replayed,
 * producing duplicate inline comments.
 *
 * Entries are matched on path, line, startLine, side, commit_id and body, so a
 * live LEFT post cannot drop a buffered RIGHT comment that shares the same
 * anchor numbers. Lines that cannot be parsed are kept untouched.
 */
export function removeBufferedComment(
  match: BufferedCommentMatch,
  bufferPath: string,
): void {
  removeBufferedComments([match], bufferPath);
}
