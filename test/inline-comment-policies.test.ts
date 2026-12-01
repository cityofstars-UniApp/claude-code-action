import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { postBufferedInlineComments } from "../src/entrypoints/post-buffered-inline-comments";
import {
  readBufferedComments,
  resolveRunBufferPath,
} from "../src/mcp/inline-comment-buffer";
import { createMockContext } from "./mockContext";

describe("inline comment classification policies", () => {
  let dir: string;
  let bufferPath: string;
  let spies: { mockRestore: () => void }[];
  let classificationRequests: { key: string | null; hasSignal: boolean }[];
  let posted: string[];
  let verdicts: boolean[] | null;
  let classificationStatus: number;
  const saved = ["ALL_INPUTS", "ANTHROPIC_API_KEY"].map(
    (name) => [name, process.env[name]] as const,
  );

  const context = createMockContext({ isPR: true, entityNumber: 7 });

  const write = (entries: object[]) => {
    writeFileSync(
      bufferPath,
      entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inline-policy-"));
    bufferPath = resolveRunBufferPath(dir);
    classificationRequests = [];
    posted = [];
    verdicts = [true, false];
    classificationStatus = 200;

    for (const name of ["ALL_INPUTS", "ANTHROPIC_API_KEY"]) {
      delete process.env[name];
    }

    spies = [
      spyOn(globalThis, "fetch").mockImplementation((async (
        input: any,
        init: any,
      ) => {
        const url = String(input?.url ?? input);
        if (url.includes("/v1/messages")) {
          const headers = new Headers(init?.headers);
          classificationRequests.push({
            key: headers.get("x-api-key"),
            hasSignal: init?.signal !== undefined && init?.signal !== null,
          });
          if (classificationStatus !== 200) {
            return new Response("nope", { status: classificationStatus });
          }
          return Response.json({
            content: [{ type: "text", text: JSON.stringify(verdicts) }],
          });
        }
        if (url.includes("/pulls/7/comments")) {
          posted.push(JSON.parse(init.body).path);
          return Response.json({
            id: 1,
            html_url: "url",
            path: "a.ts",
            line: 1,
          });
        }
        if (url.endsWith("/pulls/7")) {
          return Response.json({ head: { sha: "head-sha" } });
        }
        throw new Error(`unexpected request ${url}`);
      }) as any),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(process.stdout, "write").mockImplementation(() => true),
    ];
  });

  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (
    classificationPolicy:
      | "legacy-claude"
      | "buffered-unclassified"
      | "anthropic-classify",
  ) =>
    postBufferedInlineComments({
      context,
      githubToken: "token",
      bufferPath,
      classificationPolicy,
    });

  test("anthropic-classify uses the explicit action input and a bounded request", async () => {
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "input-key" });
    process.env.ANTHROPIC_API_KEY = "env-key-should-not-be-used";
    write([
      { path: "a.ts", line: 1, body: "real" },
      { path: "b.ts", line: 2, body: "test" },
    ]);

    await run("anthropic-classify");

    expect(classificationRequests).toHaveLength(1);
    expect(classificationRequests[0]?.key).toBe("input-key");
    expect(classificationRequests[0]?.hasSignal).toBe(true);
    expect(posted).toEqual(["a.ts"]);

    // Posted and classified-as-test entries are cleaned from the buffer.
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(0);
  });

  test("anthropic-classify posts all candidates with a visible warning when the API fails", async () => {
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "input-key" });
    classificationStatus = 500;
    write([
      { path: "a.ts", line: 1, body: "real" },
      { path: "b.ts", line: 2, body: "test" },
    ]);

    await run("anthropic-classify");

    expect(posted).toEqual(["a.ts", "b.ts"]);
  });

  test("buffered-unclassified never reads the environment or calls a model", async () => {
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "input-key" });
    process.env.ANTHROPIC_API_KEY = "env-key";
    write([{ path: "a.ts", line: 1, body: "whatever" }]);

    await run("buffered-unclassified");

    expect(classificationRequests).toEqual([]);
    expect(posted).toEqual(["a.ts"]);
  });

  test("dedupes identical buffered calls", async () => {
    write([
      { path: "a.ts", line: 1, body: "dupe" },
      { path: "a.ts", line: 1, body: "dupe" },
    ]);

    await run("buffered-unclassified");

    expect(posted).toEqual(["a.ts"]);
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(0);
  });

  test("keeps a failed post in the buffer for a retry", async () => {
    write([{ path: "a.ts", line: 1, body: "retry me" }]);
    spies[0]!.mockRestore();
    spies[0] = spyOn(globalThis, "fetch").mockImplementation((async (
      input: any,
    ) => {
      const url = String(input?.url ?? input);
      if (url.endsWith("/pulls/7")) {
        return Response.json({ head: { sha: "head-sha" } });
      }
      return new Response("boom", { status: 500 });
    }) as any);

    await run("buffered-unclassified");

    expect(posted).toEqual([]);
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(1);
  });
});
