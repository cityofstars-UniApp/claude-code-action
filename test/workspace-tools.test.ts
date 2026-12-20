import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { workspaceToolsMcpArguments } from "../src/managed-agent";
import {
  WORKSPACE_MAX_FILE_BYTES,
  WORKSPACE_TOOL_DEFINITIONS,
  WorkspaceTools,
} from "../src/mcp/workspace-tools-server";

const roots: string[] = [];
const RIPGREP_PATH = (() => {
  const path = Bun.which("rg");
  if (path === null) {
    throw new Error("workspace Grep tests require ripgrep on PATH");
  }
  return path;
})();

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture(dependencySearchExcluded = false) {
  const root = mkdtempSync(join(tmpdir(), "workspace-tools-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  const base = join(root, "base");
  const review = join(root, "review");
  const context = join(root, "context");
  const home = join(root, "home");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(join(base, "src"), { recursive: true });
  mkdirSync(review);
  mkdirSync(context);
  mkdirSync(home);
  writeFileSync(join(workspace, "AGENTS.md"), "Workspace rules\n");
  writeFileSync(
    join(workspace, "src/app.ts"),
    "export const value = 'workspace';\nexport const second = 2;\n",
  );
  writeFileSync(join(base, "src/app.ts"), "export const value = 'base';\n");
  writeFileSync(
    join(review, "changes.diff"),
    "diff --git a/src/app.ts b/src/app.ts\n+export const value = 'workspace';\n",
  );
  writeFileSync(join(context, "manifest.json"), '{"version":1}\n');
  const statePath = join(home, "state.json");
  const tools = await WorkspaceTools.create({
    workspaceRoot: workspace,
    baseRoot: base,
    reviewRoot: review,
    contextRoot: context,
    statePath,
    ripgrepPath: RIPGREP_PATH,
    dependencySearchExcluded,
  });
  return { root, workspace, base, review, context, tools, statePath };
}

describe("WorkspaceTools", () => {
  test("excludes installed dependency matches from Glob and Grep when configured", async () => {
    const { tools, workspace } = await fixture(true);
    const source = join(workspace, "src", "app.ts");
    const installed = join(workspace, "node_modules");
    const dependency = join(installed, "dependency.ts");
    mkdirSync(installed);
    writeFileSync(dependency, "export const value = 'workspace';\n");
    const glob = JSON.parse(
      await tools.call("Glob", { path: workspace, pattern: "**/*.ts" }),
    );
    const grep = JSON.parse(
      await tools.call("Grep", {
        path: workspace,
        pattern: "export const value",
      }),
    );
    expect(glob.filenames).toEqual([source]);
    expect(grep.filenames).toEqual([source]);
  });
  test("reads the internal context root without exposing it to public scopes", async () => {
    const f = await fixture();
    const read = JSON.parse(
      await f.tools.call("Read", {
        file_path: join(f.context, "manifest.json"),
      }),
    ) as { file: { content: string } };
    expect(read.file.content).toContain('"version":1');
  });

  test("reads workspace/base/review and uses Glob/Grep with canonical outputs", async () => {
    const f = await fixture();
    const workspaceRead = JSON.parse(
      await f.tools.call("Read", {
        file_path: join(f.workspace, "src/app.ts"),
        offset: 1,
        limit: 1,
      }),
    ) as {
      type: string;
      file: {
        filePath: string;
        content: string;
        startLine: number;
        totalLines: number;
      };
    };
    const baseRead = JSON.parse(
      await f.tools.call("Read", { file_path: join(f.base, "src/app.ts") }),
    ) as { file: { content: string } };
    const reviewRead = JSON.parse(
      await f.tools.call("Read", { file_path: join(f.review, "changes.diff") }),
    ) as { file: { content: string } };
    const glob = JSON.parse(
      await f.tools.call("Glob", {
        pattern: "**/*.ts",
        path: f.workspace,
      }),
    ) as { filenames: string[]; numFiles: number; truncated: boolean };
    const grep = JSON.parse(
      await f.tools.call("Grep", {
        pattern: "workspace",
        path: f.workspace,
        output_mode: "content",
      }),
    ) as { content: string; filenames: string[] };

    expect(workspaceRead).toMatchObject({
      type: "text",
      file: {
        filePath: join(f.workspace, "src/app.ts"),
        content: "export const value = 'workspace';",
        startLine: 1,
        totalLines: 2,
      },
    });
    expect(baseRead.file.content).toContain("base");
    expect(reviewRead.file.content).toContain("+export const value");
    expect(glob.filenames).toContain(join(f.workspace, "src/app.ts"));
    expect(glob.numFiles).toBe(1);
    expect(glob.truncated).toBe(false);
    expect(grep.content).toContain(`${join(f.workspace, "src/app.ts")}:1:`);
    expect(grep.filenames).toEqual([join(f.workspace, "src/app.ts")]);

    await f.tools.saveState();
    const state = JSON.parse(readFileSync(f.statePath, "utf8"));
    expect(state.allowedTools).toEqual(["Read", "Glob", "Grep"]);
    expect(state.readCalls).toBe(3);
    expect(state.filesRead).toBe(3);
    expect(state.listCalls).toBe(1);
    expect(state.searchCalls).toBe(1);
    expect(state.searchHits).toBe(1);
  });

  test("supports Grep output modes, context, only-matching and case-insensitivity", async () => {
    const f = await fixture();
    const content = JSON.parse(
      await f.tools.call("Grep", {
        pattern: "VALUE",
        path: f.workspace,
        glob: "*.ts",
        output_mode: "content",
        "-i": true,
        "-n": true,
        "-C": 1,
        head_limit: 5,
      }),
    ) as { content: string; mode: string; appliedLimit: number };
    const onlyMatching = JSON.parse(
      await f.tools.call("Grep", {
        pattern: "value",
        path: f.workspace,
        output_mode: "content",
        "-o": true,
      }),
    ) as { content: string };
    const files = JSON.parse(
      await f.tools.call("Grep", {
        pattern: "value",
        path: f.workspace,
        output_mode: "files_with_matches",
      }),
    ) as { filenames: string[]; mode: string };
    const count = JSON.parse(
      await f.tools.call("Grep", {
        pattern: "value",
        path: f.workspace,
        output_mode: "count",
      }),
    ) as { content: string; numMatches: number };
    const directFile = join(f.workspace, "src/app.ts");
    const directCount = JSON.parse(
      await f.tools.call("Grep", {
        pattern: "value",
        path: directFile,
        output_mode: "count",
      }),
    ) as {
      content: string;
      filenames: string[];
      numFiles: number;
      numMatches: number;
    };

    expect(content.mode).toBe("content");
    expect(content.appliedLimit).toBe(2);
    expect(content.content).toContain(`${join(f.workspace, "src/app.ts")}:1:`);
    expect(content.content).toContain(`${join(f.workspace, "src/app.ts")}-2-`);
    expect(onlyMatching.content).toContain("value");
    expect(onlyMatching.content).not.toContain("export const");
    expect(files).toMatchObject({
      mode: "files_with_matches",
      filenames: [join(f.workspace, "src/app.ts")],
    });
    expect(count.content).toContain(`${join(f.workspace, "src/app.ts")}:1`);
    expect(count.numMatches).toBe(1);
    expect(directCount).toMatchObject({
      content: `${directFile}:1`,
      filenames: [directFile],
      numFiles: 1,
      numMatches: 1,
    });
  });

  test("Grep private-path exclusions cannot be re-included by user globs", async () => {
    const f = await fixture();
    const privateNeedle = "private-only-needle";
    for (const directory of [
      join(f.workspace, ".git"),
      join(f.workspace, "nested/.git"),
      join(f.workspace, ".agent-ipc"),
      join(f.workspace, "nested/.agent-ipc"),
    ]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "secret.txt"), `${privateNeedle}\n`);
    }
    const publicPath = join(f.workspace, "src/public.txt");
    writeFileSync(publicPath, `${privateNeedle}\n`);

    const content = JSON.parse(
      await f.tools.call("Grep", {
        pattern: privateNeedle,
        path: f.workspace,
        glob: "**",
        output_mode: "content",
      }),
    ) as { content: string; filenames: string[] };
    const files = JSON.parse(
      await f.tools.call("Grep", {
        pattern: privateNeedle,
        path: f.workspace,
        glob: "**/.git/**",
        output_mode: "files_with_matches",
      }),
    ) as { filenames: string[]; numFiles: number };
    const count = JSON.parse(
      await f.tools.call("Grep", {
        pattern: privateNeedle,
        path: f.workspace,
        glob: "**/.agent-ipc/**",
        output_mode: "count",
      }),
    ) as { filenames: string[]; numFiles: number; numMatches?: number };

    expect(content.filenames).toEqual([publicPath]);
    expect(content.content).toContain(publicPath);
    expect(content.content).not.toContain(".git");
    expect(content.content).not.toContain(".agent-ipc");
    expect(files).toMatchObject({ filenames: [], numFiles: 0 });
    expect(count).toMatchObject({ filenames: [], numFiles: 0 });
    expect(count.numMatches).toBeUndefined();
  });

  test("validates Read ranges and rejects binary files, traversal and unknown tools", async () => {
    const f = await fixture();
    const ranged = JSON.parse(
      await f.tools.call("Read", {
        file_path: join(f.workspace, "src/app.ts"),
        offset: 2,
        limit: 1,
      }),
    ) as { file: { content: string; startLine: number } };
    expect(ranged.file).toMatchObject({
      content: "export const second = 2;",
      startLine: 2,
    });
    await expect(
      f.tools.call("Read", {
        file_path: join(f.workspace, "src/app.ts"),
        offset: 99,
      }),
    ).rejects.toThrow(/offset/i);
    await expect(
      f.tools.call("Read", { file_path: "../outside" }),
    ).rejects.toThrow(/absolute/i);
    await expect(
      f.tools.call("Read", { file_path: `${f.workspace}/../outside.txt` }),
    ).rejects.toThrow(/traversal/i);
    writeFileSync(
      join(f.workspace, "src/late-binary.bin"),
      Buffer.concat([Buffer.alloc(8_192, "a"), Buffer.from([0, 1])]),
    );
    await expect(
      f.tools.call("Read", {
        file_path: join(f.workspace, "src/late-binary.bin"),
      }),
    ).rejects.toThrow(/binary/i);
    await expect(f.tools.call("Write", { file_path: "x" })).rejects.toThrow(
      /unknown/i,
    );
  });

  test("rejects paths outside every allowed root and private control paths", async () => {
    const f = await fixture();
    const outside = join(f.root, "outside.txt");
    writeFileSync(outside, "outside\n");
    await expect(f.tools.call("Read", { file_path: outside })).rejects.toThrow(
      /outside the allowed workspace roots/i,
    );
    mkdirSync(join(f.workspace, ".git"));
    writeFileSync(join(f.workspace, ".git", "config"), "secret\n");
    await expect(
      f.tools.call("Read", { file_path: join(f.workspace, ".git/config") }),
    ).rejects.toThrow(/\.git/i);
    await expect(
      f.tools.call("Glob", { pattern: "../**/*", path: f.workspace }),
    ).rejects.toThrow(/workspace root/i);
  });

  test("rejects symlink paths while preserving direct file access", async () => {
    const f = await fixture();
    const outside = join(f.root, "outside.txt");
    writeFileSync(outside, "outside\n");
    const link = join(f.workspace, "src/outside-link.ts");
    try {
      symlinkSync(outside, link, "file");
    } catch {
      return;
    }
    await expect(f.tools.call("Read", { file_path: link })).rejects.toThrow(
      /symlink/i,
    );
  });
});
test("publishes canonical Read/Glob/Grep schemas", () => {
  expect(WORKSPACE_TOOL_DEFINITIONS.map(({ name }) => name)).toEqual([
    "Read",
    "Glob",
    "Grep",
  ]);
  const read = WORKSPACE_TOOL_DEFINITIONS[0]!.inputSchema.properties;
  expect(WORKSPACE_TOOL_DEFINITIONS[0]!.description).toContain("UTF-8 text");
  expect(WORKSPACE_TOOL_DEFINITIONS[0]!.description).toContain(
    "PDF, image, and notebook formats are not supported",
  );
  expect(Object.keys(read).sort()).toEqual(
    ["allow_large", "file_path", "limit", "offset"].sort(),
  );
  const glob = WORKSPACE_TOOL_DEFINITIONS[1]!.inputSchema.properties;
  expect(Object.keys(glob).sort()).toEqual(["path", "pattern"].sort());
  const grep = WORKSPACE_TOOL_DEFINITIONS[2]!.inputSchema.properties;
  expect(Object.keys(grep).sort()).toEqual(
    [
      "-A",
      "-B",
      "-C",
      "-i",
      "-n",
      "-o",
      "context",
      "glob",
      "head_limit",
      "multiline",
      "offset",
      "output_mode",
      "path",
      "pattern",
      "type",
    ].sort(),
  );
});

test("Read enforces default and allow_large file-size limits", async () => {
  const f = await fixture();
  const large = join(f.workspace, "src/large.txt");
  writeFileSync(large, Buffer.alloc(WORKSPACE_MAX_FILE_BYTES + 1, "a"));
  await expect(f.tools.call("Read", { file_path: large })).rejects.toThrow(
    /allow_large/i,
  );
  const allowed = JSON.parse(
    await f.tools.call("Read", { file_path: large, allow_large: true }),
  ) as { file: { truncatedByTokenCap?: boolean } };
  expect(allowed.file.truncatedByTokenCap).toBe(true);
});

test("Read enforces the aggregate output budget", async () => {
  const f = await fixture();
  const path = join(f.workspace, "src/read-budget.txt");
  writeFileSync(path, "x".repeat(60 * 1024));
  let failed = false;
  for (let index = 0; index < 80; index += 1) {
    try {
      await f.tools.call("Read", { file_path: path });
    } catch (error) {
      failed = true;
      expect(String(error)).toMatch(/total read budget exceeded/i);
      break;
    }
  }
  expect(failed).toBe(true);
});

test("Glob truncates at the fixed per-response entry budget", async () => {
  const f = await fixture();
  for (let index = 0; index < 260; index += 1) {
    writeFileSync(join(f.workspace, `src/file-${index}.txt`), "x\n");
  }
  const result = JSON.parse(
    await f.tools.call("Glob", {
      pattern: "*.txt",
      path: join(f.workspace, "src"),
    }),
  ) as { filenames: string[]; totalMatches: number; truncated: boolean };
  expect(result.filenames).toHaveLength(250);
  expect(result.totalMatches).toBe(260);
  expect(result.truncated).toBe(true);
});

test("Grep pagination is bounded and response truncation does not leak into later calls", async () => {
  const f = await fixture();
  writeFileSync(
    join(f.workspace, "src/many.txt"),
    Array.from({ length: 60 }, () => "needle").join("\n"),
  );
  writeFileSync(join(f.workspace, "src/unique.txt"), "unique-token\n");
  const first = JSON.parse(
    await f.tools.call("Grep", {
      pattern: "needle",
      path: f.workspace,
      output_mode: "content",
    }),
  ) as { content: string; numLines: number; totalLines: number };
  const second = JSON.parse(
    await f.tools.call("Grep", {
      pattern: "unique-token",
      path: f.workspace,
      output_mode: "content",
    }),
  ) as { content: string; numLines: number };
  expect(first.numLines).toBe(50);
  expect(first.totalLines).toBe(60);
  expect(second.numLines).toBe(1);
  expect(second.content).toContain("unique-token");
});

test("Grep head_limit zero returns all matches when the response fits", async () => {
  const f = await fixture();
  const path = join(f.workspace, "src/zero-limit.txt");
  writeFileSync(
    path,
    Array.from({ length: 60 }, () => "zero-limit-needle").join("\n"),
  );
  const result = JSON.parse(
    await f.tools.call("Grep", {
      pattern: "zero-limit-needle",
      path,
      output_mode: "content",
      head_limit: 0,
    }),
  ) as {
    content: string;
    numLines: number;
    appliedLimit: number;
    appliedOffset: number;
    truncated: boolean;
  };
  expect(result.numLines).toBe(60);
  expect(result.appliedLimit).toBe(0);
  expect(result.appliedOffset).toBe(0);
  expect(result.truncated).toBe(false);
});

test("Grep discards an incomplete trailing JSON record after process output truncation", async () => {
  const f = await fixture();
  const path = join(f.workspace, "src/broad.txt");
  writeFileSync(
    path,
    Array.from({ length: 6_000 }, () => `needle ${"x".repeat(300)}`).join("\n"),
  );
  const result = JSON.parse(
    await f.tools.call("Grep", {
      pattern: "needle",
      path,
      output_mode: "content",
      head_limit: 0,
    }),
  ) as {
    content: string;
    numLines: number;
    appliedLimit: number;
    truncated: boolean;
  };
  expect(result.truncated).toBe(true);
  expect(result.appliedLimit).toBe(0);
  expect(result.numLines).toBeGreaterThan(50);
  expect(result.content).toContain("needle");
});

test("Grep reports the scan budget as a hard failure", async () => {
  const f = await fixture();
  writeFileSync(
    join(f.workspace, "src/large.txt"),
    Array.from({ length: 180_000 }, () => "a".repeat(100)).join("\n"),
  );
  for (const outputMode of [
    "content",
    "files_with_matches",
    "count",
  ] as const) {
    await expect(
      f.tools.call("Grep", {
        pattern: "not-present",
        path: f.workspace,
        output_mode: outputMode,
      }),
    ).rejects.toThrow(/scan budget exceeded/i);
  }
});

test("Grep enforces the aggregate returned-byte budget", async () => {
  const f = await fixture();
  writeFileSync(
    join(f.workspace, "src/many.txt"),
    Array.from({ length: 60 }, () => `needle${"x".repeat(493)}`).join("\n"),
  );
  let failed = false;
  for (let index = 0; index < 50; index += 1) {
    try {
      await f.tools.call("Grep", {
        pattern: "needle",
        path: f.workspace,
        output_mode: "content",
      });
    } catch (error) {
      failed = true;
      expect(String(error)).toMatch(/total grep budget exceeded/i);
      break;
    }
  }
  expect(failed).toBe(true);
});

test("Grep files and count discard partial trailing records after output truncation", async () => {
  const f = await fixture();
  const directory = join(f.workspace, "src/bulk");
  mkdirSync(directory);
  const expectedPaths = new Set<string>();
  for (let index = 0; index < 3_000; index += 1) {
    const name = `${String(index).padStart(4, "0")}-${"x".repeat(120)}.txt`;
    const path = join(directory, name);
    expectedPaths.add(path);
    writeFileSync(path, "bulk-needle\n");
  }

  const files = JSON.parse(
    await f.tools.call("Grep", {
      pattern: "bulk-needle",
      path: directory,
      output_mode: "files_with_matches",
      head_limit: 0,
    }),
  ) as {
    content: string;
    filenames: string[];
    truncated: boolean;
  };
  const count = JSON.parse(
    await f.tools.call("Grep", {
      pattern: "bulk-needle",
      path: directory,
      output_mode: "count",
      head_limit: 0,
    }),
  ) as {
    content: string;
    filenames: string[];
    numMatches: number;
    totalFiles: number;
    truncated: boolean;
  };

  expect(files.truncated).toBe(true);
  expect(files.filenames.length).toBeGreaterThan(0);
  expect(files.filenames.every((path) => expectedPaths.has(path))).toBe(true);
  expect(
    files.content
      .split("\n")
      .filter((line) => !line.startsWith("[Output truncated"))
      .every((path) => expectedPaths.has(path)),
  ).toBe(true);
  expect(count.truncated).toBe(true);
  expect(count.filenames.length).toBeGreaterThan(0);
  expect(count.filenames.every((path) => expectedPaths.has(path))).toBe(true);
  expect(
    count.content
      .split("\n")
      .filter((line) => !line.startsWith("[Output truncated"))
      .every((line) => line.endsWith(":1")),
  ).toBe(true);
  expect(count.numMatches).toBe(count.totalFiles);
});

test.each([
  "GITHUB_TOKEN",
  "CLAUDE_MAIN_API_KEY",
  "CLAUDE_SUBAGENT_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
])(
  "workspace MCP server exits before serving with inherited %s",
  (variable) => {
    const root = mkdtempSync(join(tmpdir(), "workspace-tools-sensitive-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const server = resolve(
      import.meta.dir,
      "../src/mcp/workspace-tools-server.ts",
    );
    const result = spawnSync(
      process.execPath,
      [server, workspace, "", "", join(root, "state.json"), RIPGREP_PATH],
      {
        env: { PATH: process.env.PATH, [variable]: "must-not-reach-tools" },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "sensitive environment variable: " + variable,
    );
  },
);

test("workspace MCP launcher strips credentials and ignores workspace preload", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-tools-launcher-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  for (const path of [workspace, home]) mkdirSync(path);
  const launcher = resolve(
    import.meta.dir,
    "../src/mcp/workspace-tools-launcher.ts",
  );
  const server = resolve(
    import.meta.dir,
    "../src/mcp/workspace-tools-server.ts",
  );
  const bunfigPath = join(root, "trusted-bunfig.toml");
  const tsconfigPath = join(root, "trusted-tsconfig.json");
  const sentinel = join(workspace, "preload-ran.txt");
  writeFileSync(bunfigPath, "");
  writeFileSync(tsconfigPath, "{}\n");
  writeFileSync(join(workspace, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
  writeFileSync(
    join(workspace, "evil.ts"),
    'import { writeFileSync } from "node:fs"; writeFileSync("preload-ran.txt", "yes");\n',
  );
  const mcpArgs = workspaceToolsMcpArguments({
    launcherPath: launcher,
    serverPath: server,
    bunfigPath,
    tsconfigPath,
    workspacePath: workspace,
    statePath: join(home, "state.json"),
    ripgrepPath: RIPGREP_PATH,
  });
  expect(mcpArgs.at(-1)).toBe(RIPGREP_PATH);
  const result = spawnSync(process.execPath, mcpArgs, {
    cwd: workspace,
    env: {
      ...process.env,
      GITHUB_TOKEN: "must-not-reach-tools",
      CODEX_MAIN_API_KEY: "must-not-reach-tools",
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
  });
  expect(result.status).toBe(0);
  expect(result.stderr).not.toContain("sensitive environment variable");
  expect(result.stdout).toContain('"name":"workspace"');
  expect(result.stdout).toContain('"name":"Read"');
  expect(result.stdout).toContain('"name":"Glob"');
  expect(result.stdout).toContain('"name":"Grep"');
  expect(result.stdout).not.toContain("review_context");
  expect(existsSync(sentinel)).toBe(false);
});
