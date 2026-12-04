import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  INLINE_COMMENT_BUFFER_ENV,
  InlineCommentBufferPathError,
  readBufferedComments,
  resolveRunBufferPath,
} from "../src/mcp/inline-comment-buffer";
import {
  handleCreateInlineComment,
  createInlineCommentServer,
  readInlineCommentServerConfig,
  type InlineCommentServerConfig,
} from "../src/mcp/github-inline-comment-server";
import {
  InlineCommentPolicyError,
  postBufferedInlineComments,
} from "../src/entrypoints/post-buffered-inline-comments";
import { createMockContext } from "./mockContext";

const ENV_NAMES = [
  "REPO_OWNER",
  "REPO_NAME",
  "PR_NUMBER",
  "GITHUB_TOKEN",
  "CLASSIFY_INLINE_COMMENTS",
  INLINE_COMMENT_BUFFER_ENV,
  "ANTHROPIC_API_KEY",
  "ALL_INPUTS",
] as const;

describe("inline comment buffer paths", () => {
  const saved = ENV_NAMES.map((name) => [name, process.env[name]] as const);

  beforeEach(() => {
    for (const name of ENV_NAMES) delete process.env[name];
    process.env.REPO_OWNER = "o";
    process.env.REPO_NAME = "r";
    process.env.PR_NUMBER = "7";
    process.env.GITHUB_TOKEN = "token";
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("builds the path from a caller-owned absolute run directory", () => {
    const runDir = mkdtempSync(join(tmpdir(), "inline-run-"));
    try {
      expect(resolveRunBufferPath(runDir)).toBe(
        join(runDir, "inline-comments.jsonl"),
      );
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  test("rejects a relative run directory", () => {
    expect(() => resolveRunBufferPath("relative/dir")).toThrow(
      InlineCommentBufferPathError,
    );
  });

  test("uses the OS temp directory when the server has no runner temp or buffer path", () => {
    expect(
      readInlineCommentServerConfig({ ...process.env, RUNNER_TEMP: undefined })
        .bufferPath,
    ).toBe(join(tmpdir(), "inline-comments-buffer.jsonl"));
  });

  test("uses the supplied runner temp for the legacy buffer", () => {
    const runnerTemp = join(tmpdir(), "runner temp with spaces");
    expect(
      readInlineCommentServerConfig({ ...process.env, RUNNER_TEMP: runnerTemp })
        .bufferPath,
    ).toBe(join(runnerTemp, "inline-comments-buffer.jsonl"));
  });

  test("accepts an explicit run-scoped server path", () => {
    const runDir = mkdtempSync(join(tmpdir(), "inline-server-"));
    try {
      const path = resolveRunBufferPath(runDir);
      process.env[INLINE_COMMENT_BUFFER_ENV] = path;
      expect(readInlineCommentServerConfig(process.env).bufferPath).toBe(path);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  test.each([
    "relative/inline-comments.jsonl",
    "/tmp/other-file.jsonl",
    "/tmp/inline-comments.jsonl.txt",
  ])("rejects the configured server path %s", (configured) => {
    process.env[INLINE_COMMENT_BUFFER_ENV] = configured;
    expect(() => readInlineCommentServerConfig(process.env)).toThrow(
      InlineCommentBufferPathError,
    );
  });

  test("rejects a non-integer PR number", () => {
    process.env.PR_NUMBER = "seven";
    expect(() => readInlineCommentServerConfig(process.env)).toThrow(
      "PR_NUMBER",
    );
  });
});

describe("inline comment server write path", () => {
  let runDir: string;
  let bufferPath: string;
  let config: InlineCommentServerConfig;
  let createReviewCommentCalls: any[];

  beforeEach(() => {
    runDir = mkdtempSync(join(tmpdir(), "inline-write-"));
    bufferPath = resolveRunBufferPath(runDir);
    createReviewCommentCalls = [];
    config = {
      owner: "o",
      repo: "r",
      pullNumber: 7,
      bufferPath,
      classificationEnabled: true,
      githubToken: "token",
    };
  });

  afterEach(() => {
    rmSync(runDir, { recursive: true, force: true });
  });

  const deps = () => ({
    config,
    getRest: (() => ({
      pulls: {
        get: async () => ({ data: { head: { sha: "head-sha" } } }),
        createReviewComment: async (params: any) => {
          createReviewCommentCalls.push(params);
          return {
            data: { id: 1, html_url: "url", path: params.path, line: 1 },
          };
        },
      },
    })) as any,
  });

  test("buffers an unconfirmed call into the caller's file", async () => {
    const result = await handleCreateInlineComment(
      { path: "a.ts", line: 1, body: "please review" },
      deps(),
    );

    expect(result.content[0]?.text).toContain('"buffered": true');
    const read = readBufferedComments(bufferPath);
    expect(read?.records).toHaveLength(1);
    expect(read?.records[0]).toMatchObject({
      path: "a.ts",
      line: 1,
      body: "please review",
    });
    expect(createReviewCommentCalls).toHaveLength(0);
  });

  test("posts a confirmed call and removes its buffered duplicate", async () => {
    await handleCreateInlineComment(
      { path: "a.ts", line: 1, body: "please review" },
      deps(),
    );
    await handleCreateInlineComment(
      { path: "a.ts", line: 1, body: "please review", confirmed: true },
      deps(),
    );

    expect(createReviewCommentCalls).toHaveLength(1);
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(0);
  });

  test("a live LEFT post does not drop a buffered RIGHT comment", async () => {
    await handleCreateInlineComment(
      { path: "a.ts", line: 1, side: "RIGHT", body: "same text" },
      deps(),
    );
    await handleCreateInlineComment(
      {
        path: "a.ts",
        line: 1,
        side: "LEFT",
        body: "same text",
        confirmed: true,
      },
      deps(),
    );

    expect(createReviewCommentCalls).toHaveLength(1);
    // The buffered RIGHT comment was never posted, so it must survive.
    const remaining = readBufferedComments(bufferPath)?.records;
    expect(remaining).toHaveLength(1);
    expect(remaining?.[0]?.side).toBe("RIGHT");
  });

  test("a live post pinned to another commit keeps the buffered entry", async () => {
    await handleCreateInlineComment(
      { path: "a.ts", line: 1, commit_id: "buffered-sha", body: "same text" },
      deps(),
    );
    await handleCreateInlineComment(
      {
        path: "a.ts",
        line: 1,
        commit_id: "other-sha",
        body: "same text",
        confirmed: true,
      },
      deps(),
    );

    const remaining = readBufferedComments(bufferPath)?.records;
    expect(remaining).toHaveLength(1);
    expect(remaining?.[0]?.commit_id).toBe("buffered-sha");
  });
});

describe("inline comment write to read chain", () => {
  let runDir: string;
  let bufferPath: string;
  let spies: { mockRestore: () => void }[];
  let requests: string[];
  let dir: string;

  const context = createMockContext({
    isPR: true,
    entityNumber: 7,
    repository: {
      owner: "test-owner",
      repo: "test-repo",
      full_name: "test-owner/test-repo",
      default_branch: "main",
    },
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inline-chain-"));
    runDir = join(dir, "agent-runs", "run-1");
    bufferPath = resolveRunBufferPath(runDir);
    requests = [];
    spies = [
      spyOn(globalThis, "fetch").mockImplementation((async (
        input: any,
        init: any,
      ) => {
        const url = String(input?.url ?? input);
        requests.push(`${init?.method ?? "GET"} ${url}`);
        if (url.endsWith("/pulls/7")) {
          return Response.json({ head: { sha: "head-sha" } });
        }
        if (url.endsWith("/pulls/7/comments")) {
          return Response.json({
            id: 1,
            html_url: "url",
            path: "a.ts",
            line: 1,
          });
        }
        throw new Error(`unexpected request ${url}`);
      }) as any),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(process.stdout, "write").mockImplementation(() => true),
    ];
  });

  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    rmSync(dir, { recursive: true, force: true });
  });

  const deps = {
    config: {
      owner: "test-owner",
      repo: "test-repo",
      pullNumber: 7,
      get bufferPath() {
        return bufferPath;
      },
      classificationEnabled: true,
      githubToken: "token",
    } as InlineCommentServerConfig,
    getRest: (() => ({
      pulls: {
        get: async () => ({ data: { head: { sha: "head-sha" } } }),
        createReviewComment: async () => ({
          data: { id: 1, html_url: "url", path: "a.ts", line: 1 },
        }),
      },
    })) as any,
  };

  const post = () =>
    postBufferedInlineComments({
      context,
      githubToken: "token",
      bufferPath,
      classificationPolicy: "buffered-unclassified",
    });

  test("posts a buffered call once and cleans it from the buffer", async () => {
    await handleCreateInlineComment(
      { path: "a.ts", line: 1, body: "real review" },
      deps,
    );

    await post();

    expect(
      requests.filter((request) => request.includes("/pulls/7/comments")),
    ).toHaveLength(1);
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(0);

    // A replay after cleanup must not post a duplicate.
    await post();
    expect(
      requests.filter((request) => request.includes("/pulls/7/comments")),
    ).toHaveLength(1);
  });

  test("does not call Anthropic for buffered-unclassified even with keys set", async () => {
    process.env.ANTHROPIC_API_KEY = "env-key";
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "input-key" });
    try {
      await handleCreateInlineComment(
        { path: "a.ts", line: 1, body: "test probe" },
        deps,
      );
      await post();

      expect(
        requests.some((request) => request.includes("anthropic.com")),
      ).toBe(false);
      expect(
        requests.filter((request) => request.includes("/pulls/7/comments")),
      ).toHaveLength(1);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.ALL_INPUTS;
    }
  });

  test("rejects a missing explicit buffer path for a new policy", async () => {
    await expect(
      postBufferedInlineComments({
        context,
        githubToken: "token",
        classificationPolicy: "buffered-unclassified",
      }),
    ).rejects.toThrow(InlineCommentPolicyError);
    expect(requests).toEqual([]);
  });

  test("rejects anthropic-classify without the action input before any request", async () => {
    mkdirSync(join(dir, "agent-runs", "run-1"), { recursive: true });
    writeFileSync(
      bufferPath,
      JSON.stringify({ path: "a.ts", line: 1, body: "hello" }) + "\n",
    );

    await expect(
      postBufferedInlineComments({
        context,
        githubToken: "token",
        bufferPath,
        classificationPolicy: "anthropic-classify",
      }),
    ).rejects.toThrow("anthropic_api_key");
    expect(requests).toEqual([]);
    // The buffered entry is untouched by a rejected configuration.
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(1);
  });
});

/**
 * End-to-end through the real MCP protocol: a standard SDK `Client` talks to
 * `createInlineCommentServer` over a linked in-memory transport pair, the tool
 * writes this run's buffer, and `postBufferedInlineComments` posts it to a
 * loopback HTTP server standing in for the GitHub REST API.
 *
 * Only the origin is rewritten: `createOctokit` captures `GITHUB_API_URL` when
 * its module is first imported, so the fetch shim maps that origin onto the
 * local listener and forwards everything else to the real `fetch` — the REST
 * call is a genuine TCP round trip to 127.0.0.1. A request to any other origin
 * throws, so no test can reach GitHub, and the listener fails unknown paths.
 */
describe("MCP protocol over an in-memory transport", () => {
  const ANTHROPIC_KEY = "sk-ant-api03-" + "b".repeat(32);

  let dir: string;
  let runDir: string;
  let bufferPath: string;
  let listener: ReturnType<typeof Bun.serve>;
  let apiBase: string;
  let mcpServer: McpServer;
  let client: Client;
  let transports: [InMemoryTransport, InMemoryTransport];
  let requests: string[];
  let unexpectedRequests: string[];
  let reviewComments: Record<string, unknown>[];
  let spies: { mockRestore: () => void }[];

  const context = createMockContext({
    isPR: true,
    entityNumber: 7,
    repository: {
      owner: "test-owner",
      repo: "test-repo",
      full_name: "test-owner/test-repo",
      default_branch: "main",
    },
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inline-mcp-"));
    runDir = join(dir, "agent-runs", "run-1");
    mkdirSync(runDir, { recursive: true });
    bufferPath = resolveRunBufferPath(runDir);
    requests = [];
    unexpectedRequests = [];
    reviewComments = [];

    listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        requests.push(`${request.method} ${pathname}`);
        if (pathname === "/repos/test-owner/test-repo/pulls/7") {
          return Response.json({ head: { sha: "head-sha" } });
        }
        if (
          pathname === "/repos/test-owner/test-repo/pulls/7/comments" &&
          request.method === "POST"
        ) {
          return request.json().then((body) => {
            reviewComments.push(body as Record<string, unknown>);
            return Response.json({
              id: 42,
              html_url: "https://github.example/comment/42",
              path: (body as Record<string, unknown>).path,
              line: 12,
            });
          });
        }
        unexpectedRequests.push(`${request.method} ${pathname}`);
        return new Response("not found", { status: 404 });
      },
    });
    apiBase = `http://127.0.0.1:${listener.port}`;

    const realFetch = globalThis.fetch.bind(globalThis);
    const apiOrigin = process.env.GITHUB_API_URL ?? "https://api.github.com";
    spies = [
      spyOn(globalThis, "fetch").mockImplementation((async (
        input: any,
        init: any,
      ) => {
        const url = String(input?.url ?? input);
        if (!url.startsWith(apiOrigin)) {
          throw new Error(`refusing a non-loopback request to ${url}`);
        }
        return realFetch(url.replace(apiOrigin, apiBase), init);
      }) as any),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(process.stdout, "write").mockImplementation(() => true),
    ];

    mcpServer = createInlineCommentServer({
      config: {
        owner: "test-owner",
        repo: "test-repo",
        pullNumber: 7,
        bufferPath,
        classificationEnabled: true,
        githubToken: "token",
      },
      getRest: () => {
        throw new Error("the buffered path must not touch GitHub");
      },
    });
    transports = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "protocol-test", version: "0.0.1" });
  });

  afterEach(async () => {
    await client.close();
    await mcpServer.close();
    listener.stop(true);
    spies.forEach((spy) => spy.mockRestore());
    rmSync(dir, { recursive: true, force: true });
  });

  const connect = async () => {
    const [clientTransport, serverTransport] = transports;
    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
  };

  test("lists the tool and buffers a call made through the protocol", async () => {
    await connect();

    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "create_inline_comment");
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.required).toEqual(
      expect.arrayContaining(["path", "body"]),
    );

    const result = await client.callTool({
      name: "create_inline_comment",
      arguments: {
        path: "src/a.ts",
        line: 12,
        body: `please review this\ntoken: ${ANTHROPIC_KEY}`,
      },
    });

    const text = (result.content as { type: string; text: string }[])[0]?.text;
    expect(text).toContain('"buffered": true');

    const records = readBufferedComments(bufferPath)?.records ?? [];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ path: "src/a.ts", line: 12 });
    // The buffer is written by the tool, after sanitization: the credential
    // must not be on disk, and neither call went to GitHub.
    expect(records[0]?.body).not.toContain(ANTHROPIC_KEY);
    expect(records[0]?.body).toContain("please review this");
    expect(requests).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });

  test("the protocol-buffered comment posts once through the real loopback API", async () => {
    await connect();

    await client.callTool({
      name: "create_inline_comment",
      arguments: {
        path: "src/a.ts",
        line: 12,
        side: "LEFT",
        body: `consider simplify\ntoken: ${ANTHROPIC_KEY}`,
      },
    });

    await postBufferedInlineComments({
      context,
      githubToken: "token",
      bufferPath,
      classificationPolicy: "buffered-unclassified",
    });

    expect(unexpectedRequests).toEqual([]);
    expect(requests).toEqual([
      "GET /repos/test-owner/test-repo/pulls/7",
      "POST /repos/test-owner/test-repo/pulls/7/comments",
    ]);
    expect(reviewComments).toHaveLength(1);
    const posted = reviewComments[0]!;
    expect(posted).toMatchObject({
      path: "src/a.ts",
      line: 12,
      side: "LEFT",
    });
    expect(String(posted.body)).not.toContain(ANTHROPIC_KEY);
    expect(String(posted.body)).toContain("consider simplify");
    // The buffered entry was consumed exactly once.
    expect(readBufferedComments(bufferPath)?.records).toHaveLength(0);

    // Replay: nothing left in the buffer means no second request.
    const before = requests.length;
    await postBufferedInlineComments({
      context,
      githubToken: "token",
      bufferPath,
      classificationPolicy: "buffered-unclassified",
    });
    expect(requests).toHaveLength(before);
    expect(unexpectedRequests).toEqual([]);
  });

  test("a call the protocol rejects never reaches the buffer or the network", async () => {
    await connect();

    // The SDK validates the tool's input schema and the server rejects the
    // call with a JSON-RPC error, so the handler never runs.
    await expect(
      client.callTool({
        name: "create_inline_comment",
        arguments: { path: "src/a.ts", line: 12 },
      }),
    ).rejects.toThrow(/Invalid arguments/);

    expect(readBufferedComments(bufferPath)).toBeNull();
    expect(requests).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
});
