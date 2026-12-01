import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  dedupeBufferedComments,
  readBufferedComments,
  removeBufferedComment,
  removeBufferedComments,
} from "../src/mcp/inline-comment-buffer";

describe("removeBufferedComment", () => {
  let dir: string;
  let bufferPath: string;

  const entryA = {
    ts: "2026-06-13T00:00:00.000Z",
    path: "src/index.ts",
    line: 10,
    startLine: undefined,
    side: "RIGHT",
    body: "Comment A",
  };
  const entryB = {
    ts: "2026-06-13T00:00:01.000Z",
    path: "src/other.ts",
    line: 20,
    startLine: undefined,
    side: "RIGHT",
    body: "Comment B",
  };

  const writeBuffer = (entries: object[]): void => {
    writeFileSync(
      bufferPath,
      entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
  };

  const readBuffer = (): Array<{ body: string }> => {
    if (!existsSync(bufferPath)) {
      return [];
    }
    return readFileSync(bufferPath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inline-buffer-"));
    bufferPath = join(dir, "buffer.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("removes the matching buffered entry and keeps the others", () => {
    writeBuffer([entryA, entryB]);

    removeBufferedComment(
      {
        path: "src/index.ts",
        line: 10,
        startLine: undefined,
        body: "Comment A",
      },
      bufferPath,
    );

    const remaining = readBuffer();
    expect(remaining.map((e) => e.body)).toEqual(["Comment B"]);
  });

  it("removes every copy when the same comment was buffered more than once", () => {
    writeBuffer([entryA, entryA, entryB]);

    removeBufferedComment(
      {
        path: "src/index.ts",
        line: 10,
        startLine: undefined,
        body: "Comment A",
      },
      bufferPath,
    );

    expect(readBuffer().map((e) => e.body)).toEqual(["Comment B"]);
  });

  it("leaves the buffer untouched when nothing matches", () => {
    writeBuffer([entryA, entryB]);

    removeBufferedComment(
      {
        path: "src/index.ts",
        line: 999,
        startLine: undefined,
        body: "Comment A",
      },
      bufferPath,
    );

    expect(readBuffer().map((e) => e.body)).toEqual(["Comment A", "Comment B"]);
  });

  it("does nothing when the buffer file does not exist", () => {
    expect(() =>
      removeBufferedComment(
        { path: "src/index.ts", line: 10, body: "Comment A" },
        bufferPath,
      ),
    ).not.toThrow();
    expect(existsSync(bufferPath)).toBe(false);
  });

  it("keeps lines that cannot be parsed as JSON", () => {
    writeFileSync(
      bufferPath,
      ["not json", JSON.stringify(entryA)].join("\n") + "\n",
    );

    removeBufferedComment(
      {
        path: "src/index.ts",
        line: 10,
        startLine: undefined,
        body: "Comment A",
      },
      bufferPath,
    );

    const raw = readFileSync(bufferPath, "utf8");
    expect(raw).toContain("not json");
    expect(raw).not.toContain("Comment A");
  });
});

describe("readBufferedComments", () => {
  let dir: string;
  let bufferPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inline-buffer-read-"));
    bufferPath = join(dir, "buffer.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns null when the file does not exist", () => {
    expect(readBufferedComments(bufferPath)).toBeNull();
  });

  it("parses records and counts unparseable lines without dropping them", () => {
    writeFileSync(
      bufferPath,
      [
        "not json",
        JSON.stringify({ path: "a.ts", line: 1, body: "A" }),
        JSON.stringify({ path: "b.ts" }),
      ].join("\n") + "\n",
    );

    const read = readBufferedComments(bufferPath);
    expect(read?.records).toEqual([{ path: "a.ts", line: 1, body: "A" }]);
    expect(read?.malformedLineCount).toBe(2);
  });
});

describe("dedupeBufferedComments", () => {
  it("keeps the first occurrence and counts duplicates", () => {
    const record = { path: "a.ts", line: 1, body: "A" };
    const result = dedupeBufferedComments([
      record,
      record,
      {
        path: "b.ts",
        line: 2,
        body: "B",
      },
    ]);
    expect(result.records).toEqual([
      record,
      { path: "b.ts", line: 2, body: "B" },
    ]);
    expect(result.duplicates).toBe(1);
  });

  it("does not merge entries that differ only by line range or body", () => {
    const result = dedupeBufferedComments([
      { path: "a.ts", line: 1, body: "A" },
      { path: "a.ts", line: 2, body: "A" },
      { path: "a.ts", line: 1, body: "B" },
    ]);
    expect(result.records).toHaveLength(3);
    expect(result.duplicates).toBe(0);
  });

  it("does not merge entries that differ only by diff side", () => {
    const result = dedupeBufferedComments([
      { path: "a.ts", line: 1, body: "A", side: "LEFT" },
      { path: "a.ts", line: 1, body: "A", side: "RIGHT" },
    ]);
    expect(result.records.map((r) => r.side)).toEqual(["LEFT", "RIGHT"]);
    expect(result.duplicates).toBe(0);
  });

  it("does not merge entries that differ only by commit", () => {
    const result = dedupeBufferedComments([
      { path: "a.ts", line: 1, body: "A", commit_id: "aaa" },
      { path: "a.ts", line: 1, body: "A", commit_id: "bbb" },
    ]);
    expect(result.records.map((r) => r.commit_id)).toEqual(["aaa", "bbb"]);
    expect(result.duplicates).toBe(0);
  });

  it("still merges a call without a side with an explicit RIGHT one", () => {
    // Omitting `side` posts as RIGHT, so these are the same comment.
    const result = dedupeBufferedComments([
      { path: "a.ts", line: 1, body: "A" },
      { path: "a.ts", line: 1, body: "A", side: "RIGHT" },
    ]);
    expect(result.records).toHaveLength(1);
    expect(result.duplicates).toBe(1);
  });
});

describe("removeBufferedComments", () => {
  let dir: string;
  let bufferPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inline-buffer-remove-"));
    bufferPath = join(dir, "buffer.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("removes only the handled entries and keeps malformed lines", () => {
    writeFileSync(
      bufferPath,
      [
        "not json",
        JSON.stringify({ path: "a.ts", line: 1, body: "A" }),
        JSON.stringify({ path: "b.ts", line: 2, body: "B" }),
      ].join("\n") + "\n",
    );

    const result = removeBufferedComments(
      [{ path: "a.ts", line: 1, body: "A" }],
      bufferPath,
    );

    expect(result.removed).toBe(1);
    const raw = readFileSync(bufferPath, "utf8");
    expect(raw).toContain("not json");
    expect(raw).toContain("B");
    expect(raw).not.toContain('"A"');
  });

  it("does not rewrite the file when nothing matches", () => {
    writeFileSync(
      bufferPath,
      JSON.stringify({ path: "a.ts", line: 1, body: "A" }) + "\n",
    );
    const before = readFileSync(bufferPath, "utf8");

    const result = removeBufferedComments(
      [{ path: "a.ts", line: 9, body: "A" }],
      bufferPath,
    );

    expect(result).toEqual({ removed: 0, remaining: 1 });
    expect(readFileSync(bufferPath, "utf8")).toBe(before);
  });

  it("leaves the file alone when there are no matches to remove", () => {
    expect(removeBufferedComments([], bufferPath)).toEqual({
      removed: 0,
      remaining: 0,
    });
    expect(existsSync(bufferPath)).toBe(false);
  });

  it("removes only the entry with the matching diff side", () => {
    writeFileSync(
      bufferPath,
      [
        JSON.stringify({ path: "a.ts", line: 1, side: "LEFT", body: "A" }),
        JSON.stringify({ path: "a.ts", line: 1, side: "RIGHT", body: "A" }),
      ].join("\n") + "\n",
    );

    const result = removeBufferedComments(
      [{ path: "a.ts", line: 1, side: "RIGHT", body: "A" }],
      bufferPath,
    );

    expect(result.removed).toBe(1);
    expect(
      readBufferedComments(bufferPath)?.records.map((r) => r.side),
    ).toEqual(["LEFT"]);
  });

  it("removes only the entry with the matching commit", () => {
    writeFileSync(
      bufferPath,
      [
        JSON.stringify({
          path: "a.ts",
          line: 1,
          commit_id: "aaa",
          body: "A",
        }),
        JSON.stringify({
          path: "a.ts",
          line: 1,
          commit_id: "bbb",
          body: "A",
        }),
      ].join("\n") + "\n",
    );

    const result = removeBufferedComments(
      [{ path: "a.ts", line: 1, commit_id: "bbb", body: "A" }],
      bufferPath,
    );

    expect(result.removed).toBe(1);
    expect(
      readBufferedComments(bufferPath)?.records.map((r) => r.commit_id),
    ).toEqual(["aaa"]);
  });

  it("keeps a pinned entry when the caller does not pin a commit", () => {
    writeFileSync(
      bufferPath,
      JSON.stringify({
        path: "a.ts",
        line: 1,
        commit_id: "pinned",
        body: "A",
      }) + "\n",
    );

    const result = removeBufferedComments(
      [{ path: "a.ts", line: 1, body: "A" }],
      bufferPath,
    );

    expect(result.removed).toBe(0);
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(1);
  });

  it("still matches an old path/line/body caller against a RIGHT entry", () => {
    writeFileSync(
      bufferPath,
      JSON.stringify({ path: "a.ts", line: 1, side: "RIGHT", body: "A" }) +
        "\n",
    );

    const result = removeBufferedComments(
      [{ path: "a.ts", line: 1, body: "A" }],
      bufferPath,
    );

    expect(result.removed).toBe(1);
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(0);
  });
});
