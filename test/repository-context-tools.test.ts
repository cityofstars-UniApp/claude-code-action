import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { RepositoryContextTools } from "../src/mcp/repository-context-server";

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
    const result = spawnSync(
      process.execPath,
      [launcher, server, head, base, review, join(home, "state.json")],
      {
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
    writeFileSync(
      probe,
      [
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(process.argv[2]!, JSON.stringify(process.env));",
      ].join("\n"),
    );
    const result = spawnSync(process.execPath, [launcher, probe, output], {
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
    });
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
});
