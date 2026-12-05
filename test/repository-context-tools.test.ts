import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { repositoryContextMcpArguments } from "../src/managed-agent";
import {
  REPOSITORY_MAX_FILE_BYTES,
  RepositoryContextTools,
} from "../src/mcp/repository-context-server";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "repository-context-tools-"));
  roots.push(root);
  const head = join(root, "head");
  const base = join(root, "base");
  const review = join(root, "review");
  const home = join(root, "home");
  mkdirSync(join(head, "src"), { recursive: true });
  mkdirSync(join(base, "src"), { recursive: true });
  mkdirSync(review);
  mkdirSync(home);
  writeFileSync(join(head, "AGENTS.md"), "Head review rules\n");
  writeFileSync(join(head, "src/app.ts"), "export const value = 'head';\n");
  writeFileSync(join(base, "src/app.ts"), "export const value = 'base';\n");
  writeFileSync(
    join(review, "changes.diff"),
    "diff --git a/src/app.ts b/src/app.ts\n+export const value = 'head';\n",
  );
  const statePath = join(home, "state.json");
  const tools = await RepositoryContextTools.create({
    headRoot: head,
    baseRoot: base,
    reviewRoot: review,
    statePath,
  });
  return { root, head, base, review, tools, statePath };
}

describe("RepositoryContextTools", () => {
  test("reads head/base files and review artifacts while recording budgets", async () => {
    const f = await fixture();
    const head = JSON.parse(
      await f.tools.call("read_file", {
        path: "src/app.ts",
        revision: "head",
      }),
    ) as { content: string };
    const base = JSON.parse(
      await f.tools.call("read_file", {
        path: "src/app.ts",
        revision: "base",
      }),
    ) as { content: string };
    const list = JSON.parse(await f.tools.call("list_review_files", {})) as {
      entries: Array<{ path: string }>;
    };
    const diff = JSON.parse(
      await f.tools.call("read_review_file", { path: "changes.diff" }),
    ) as { content: string };
    const search = JSON.parse(
      await f.tools.call("search_text", { query: "value" }),
    ) as { hits: Array<{ path: string; line: number }> };

    expect(head.content).toContain("head");
    expect(base.content).toContain("base");
    expect(list.entries.map((entry) => entry.path)).toEqual(["changes.diff"]);
    expect(diff.content).toContain("+export const value = 'head';");
    expect(search.hits[0]).toMatchObject({ path: "src/app.ts", line: 1 });

    await f.tools.saveState();
    const state = JSON.parse(readFileSync(f.statePath, "utf8"));
    expect(state.readCalls).toBe(3);
    expect(state.filesRead).toBe(3);
    expect(state.searchCalls).toBe(1);
    expect(state.searchHits).toBe(1);
  });

  test("rejects absolute paths, traversal and unknown tools", async () => {
    const f = await fixture();
    await expect(
      f.tools.call("read_file", { path: "../outside", revision: "head" }),
    ).rejects.toThrow(/traversal/i);
    await expect(
      f.tools.call("read_file", { path: "/etc/passwd", revision: "head" }),
    ).rejects.toThrow(/absolute/i);
    await expect(f.tools.call("write_file", { path: "x" })).rejects.toThrow(
      /unknown/i,
    );
  });

  test("detects binary content after the former 8 KiB detection window", async () => {
    const f = await fixture();
    writeFileSync(
      join(f.head, "src/late-binary.bin"),
      Buffer.concat([Buffer.alloc(8_192, "a"), Buffer.from([0, 1])]),
    );
    await expect(
      f.tools.call("read_file", {
        path: "src/late-binary.bin",
        revision: "head",
      }),
    ).rejects.toThrow(/binary/i);
  });

  test("MCP server exits before serving when it inherits a sensitive variable", () => {
    const root = mkdtempSync(join(tmpdir(), "repository-context-server-"));
    roots.push(root);
    const head = join(root, "head");
    const base = join(root, "base");
    const review = join(root, "review");
    const home = join(root, "home");
    for (const path of [head, base, review, home]) mkdirSync(path);
    const server = resolve(
      import.meta.dir,
      "../src/mcp/repository-context-server.ts",
    );
    const result = spawnSync(
      process.execPath,
      [server, head, base, review, join(home, "state.json")],
      {
        env: { ...process.env, GITHUB_TOKEN: "must-not-reach-tools" },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sensitive environment variable");
  });

  test("launcher strips inherited sensitive variables before starting MCP", () => {
    const root = mkdtempSync(join(tmpdir(), "repository-context-launcher-"));
    roots.push(root);
    const head = join(root, "head");
    const base = join(root, "base");
    const review = join(root, "review");
    const home = join(root, "home");
    for (const path of [head, base, review, home]) mkdirSync(path);
    const launcher = resolve(
      import.meta.dir,
      "../src/mcp/repository-context-launcher.ts",
    );
    const server = resolve(
      import.meta.dir,
      "../src/mcp/repository-context-server.ts",
    );
    const bunfigPath = join(root, "trusted-bunfig.toml");
    const tsconfigPath = join(root, "trusted-tsconfig.json");
    writeFileSync(bunfigPath, "");
    writeFileSync(tsconfigPath, "{}\n");
    const result = spawnSync(
      process.execPath,
      repositoryContextMcpArguments({
        launcherPath: launcher,
        serverPath: server,
        bunfigPath,
        tsconfigPath,
        workspacePath: head,
        basePath: base,
        reviewPath: review,
        statePath: join(home, "state.json"),
      }),
      {
        cwd: head,
        env: {
          ...process.env,
          CODEBUDDY_API_KEY: "must-not-reach-tools",
          GITHUB_TOKEN: "must-not-reach-tools",
        },
        input:
          [
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: "2024-11-05" },
            }),
            JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
          ].join("\n") + "\n",
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("sensitive environment variable");
    expect(result.stdout).toContain('"name":"repository-context"');
    expect(result.stdout).toContain('"name":"read_review_file"');
    const toolList = result.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, any>)
      .find((message) => message.id === 2);
    const listReview = toolList?.result.tools.find(
      (tool: { name: string }) => tool.name === "list_review_files",
    );
    expect(listReview?.inputSchema.properties.depth).toEqual({
      type: "integer",
      minimum: 0,
      maximum: 3,
    });
  });

  test("launcher passes only its minimal environment to the child", () => {
    const root = mkdtempSync(join(tmpdir(), "repository-context-launcher-"));
    roots.push(root);
    const launcher = resolve(
      import.meta.dir,
      "../src/mcp/repository-context-launcher.ts",
    );
    const probe = join(root, "environment-probe.ts");
    const output = join(root, "environment.json");
    const bunfigPath = join(root, "trusted-bunfig.toml");
    const tsconfigPath = join(root, "trusted-tsconfig.json");
    writeFileSync(bunfigPath, "");
    writeFileSync(tsconfigPath, "{}\n");
    writeFileSync(
      probe,
      [
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(process.argv[5]!, JSON.stringify(process.env));",
      ].join("\n"),
    );
    const result = spawnSync(
      process.execPath,
      repositoryContextMcpArguments({
        launcherPath: launcher,
        serverPath: probe,
        bunfigPath,
        tsconfigPath,
        statePath: output,
      }),
      {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_TOKEN: "must-not-reach-tools",
          CODEBUDDY_API_KEY: "must-not-reach-tools",
          CODEX_GATEWAY_TOKEN: "must-not-reach-tools",
          ANTHROPIC_AUTH_TOKEN: "must-not-reach-tools",
          CLAUDE_MAIN_API_KEY: "must-not-reach-tools",
          MCP_ENV_SENTINEL: "must-not-reach-tools",
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(0);
    const childEnvironment = JSON.parse(readFileSync(output, "utf8")) as Record<
      string,
      string
    >;
    for (const name of [
      "GITHUB_TOKEN",
      "CODEBUDDY_API_KEY",
      "CODEX_GATEWAY_TOKEN",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_MAIN_API_KEY",
      "MCP_ENV_SENTINEL",
    ]) {
      expect(childEnvironment[name]).toBeUndefined();
    }
    expect(childEnvironment.PATH).toBeDefined();
  });

  test("launcher ignores workspace bunfig preload", () => {
    const root = mkdtempSync(join(tmpdir(), "repository-context-preload-"));
    roots.push(root);
    const head = join(root, "head");
    const base = join(root, "base");
    const review = join(root, "review");
    const home = join(root, "home");
    for (const path of [head, base, review, home]) mkdirSync(path);
    const launcher = resolve(
      import.meta.dir,
      "../src/mcp/repository-context-launcher.ts",
    );
    const server = resolve(
      import.meta.dir,
      "../src/mcp/repository-context-server.ts",
    );
    const bunfigPath = join(root, "trusted-bunfig.toml");
    const tsconfigPath = join(root, "trusted-tsconfig.json");
    const sentinel = join(head, "preload-ran.txt");
    writeFileSync(bunfigPath, "");
    writeFileSync(tsconfigPath, "{}\n");
    writeFileSync(join(head, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
    writeFileSync(
      join(head, "evil.ts"),
      'import { writeFileSync } from "node:fs"; writeFileSync("preload-ran.txt", "yes");\n',
    );
    const result = spawnSync(
      process.execPath,
      repositoryContextMcpArguments({
        launcherPath: launcher,
        serverPath: server,
        bunfigPath,
        tsconfigPath,
        workspacePath: head,
        basePath: base,
        reviewPath: review,
        statePath: join(home, "state.json"),
      }),
      {
        cwd: head,
        env: {
          ...process.env,
          GITHUB_TOKEN: "must-not-reach-tools",
        },
        input:
          [
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: "2024-11-05" },
            }),
            JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
          ].join("\n") + "\n",
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("sensitive environment variable");
    expect(result.stdout).toContain('"name":"repository-context"');
    expect(existsSync(sentinel)).toBe(false);
  });

  test("search truncation is scoped to the current response", async () => {
    const f = await fixture();
    writeFileSync(
      join(f.head, "src/many.txt"),
      Array.from({ length: 60 }, () => "needle").join("\n"),
    );
    writeFileSync(join(f.head, "src/unique.txt"), "unique-token\n");
    const first = JSON.parse(
      await f.tools.call("search_text", { query: "needle" }),
    ) as { hits: unknown[]; truncated: boolean };
    const second = JSON.parse(
      await f.tools.call("search_text", { query: "unique-token" }),
    ) as { hits: unknown[]; truncated: boolean };
    expect(first.hits).toHaveLength(50);
    expect(first.truncated).toBe(true);
    expect(second.hits).toHaveLength(1);
    expect(second.truncated).toBe(false);
  });

  test("search marks oversized-file omissions as truncated", async () => {
    const f = await fixture();
    writeFileSync(
      join(f.head, "src/large.txt"),
      Buffer.alloc(REPOSITORY_MAX_FILE_BYTES + 1, "a"),
    );
    const result = JSON.parse(
      await f.tools.call("search_text", { query: "not-present" }),
    ) as { hits: unknown[]; truncated: boolean };
    expect(result.hits).toEqual([]);
    expect(result.truncated).toBe(true);
  });

  test("total search bytes are a hard fail-closed budget", async () => {
    const f = await fixture();
    writeFileSync(
      join(f.head, "src/many.txt"),
      Array.from({ length: 60 }, () => `needle${"x".repeat(493)}`).join("\n"),
    );
    let failed = false;
    for (let index = 0; index < 50; index += 1) {
      try {
        await f.tools.call("search_text", { query: "needle" });
      } catch (error) {
        failed = true;
        expect(String(error)).toMatch(/total search budget exceeded/i);
        break;
      }
    }
    expect(failed).toBe(true);
  });
});
