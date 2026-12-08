import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, normalize } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentTaskWorkspace,
  createReadOnlyAgentTaskWorkspace,
  publishAgentTaskChanges,
} from "../src/github/operations/agent-task-changes";

let root: string;
let repository: string;
let remote: string;
let workspace: string;
let baseSha: string;

function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
  ]) {
    delete env[name];
  }

  // The sandbox owns temporary repositories through a different Windows SID.
  // A temporary global config also reaches Git subprocesses such as
  // receive-pack, which unset GIT_CONFIG_COUNT before they run.
  env.GIT_CONFIG_GLOBAL = join(root, "global.gitconfig");
  return env;
}

function git(cwd: string, args: string[], input?: string | Buffer): string {
  return execFileSync("git", ["-c", "safe.directory=*", ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnvironment(),
    input,
    stdio: ["pipe", "pipe", "pipe"],
  }).trimEnd();
}

function remoteGit(args: string[], input?: string | Buffer): string {
  return git(root, ["--git-dir", remote, ...args], input);
}

function write(relativePath: string, contents: string, mode = 0o644): void {
  const target = join(repository, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, { mode });
}

function writeWorkspace(relativePath: string, contents: string): void {
  const target = join(workspace, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function remoteBranch(branch: string): string | undefined {
  try {
    return remoteGit(["rev-parse", "--verify", `refs/heads/${branch}`]);
  } catch {
    return undefined;
  }
}

function remoteHasFile(branch: string, path: string): boolean {
  try {
    remoteGit(["cat-file", "-e", `${branch}:${path}`]);
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  root = mkdtempSync(
    join(
      process.platform === "win32" ? process.cwd() : tmpdir(),
      ".agent-task-changes-test-",
    ),
  );
  repository = join(root, "repository");
  remote = join(root, "remote.git");
  workspace = join(root, "workspace");
  writeFileSync(join(root, "global.gitconfig"), "[safe]\n\tdirectory = *\n");

  git(root, ["init", "-q", "--bare", remote]);
  git(root, ["init", "-q", "-b", "main", repository]);
  git(repository, ["config", "user.email", "test@example.com"]);
  git(repository, ["config", "user.name", "Test User"]);

  write("src/app.ts", "base app\n");
  write("old.txt", "remove me\n");
  write("docs/keep.md", "keep me\n");
  write(".gitattributes", "*.txt export-ignore\n");
  write(".gitignore", "build/\n");

  git(repository, ["add", "-A"]);
  git(repository, ["commit", "-qm", "base"]);
  baseSha = git(repository, ["rev-parse", "HEAD"]);
  git(repository, ["remote", "add", "origin", remote]);
  git(repository, ["push", "-q", "-u", "origin", "main"]);
});

function removeFixtureRoot(path: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        attempt >= 4 ||
        (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")
      ) {
        throw error;
      }
      Bun.sleepSync(25 * (attempt + 1));
    }
  }
}

afterEach(() => {
  removeFixtureRoot(root);
});

describe("createAgentTaskWorkspace", () => {
  test("exports the committed tree rather than checkout edits, untracked files, or .git", async () => {
    write("src/app.ts", "host working-tree edit\n");
    write("untracked.txt", "not committed\n");

    await createAgentTaskWorkspace(repository, workspace, baseSha);

    expect(readFileSync(join(workspace, "src/app.ts"), "utf8")).toBe(
      "base app\n",
    );
    expect(readFileSync(join(workspace, "docs/keep.md"), "utf8")).toBe(
      "keep me\n",
    );
    // Direct blob export does not trim the tree with export-ignore.
    expect(readFileSync(join(workspace, "old.txt"), "utf8")).toBe(
      "remove me\n",
    );
    expect(existsSync(join(workspace, "untracked.txt"))).toBe(false);
    expect(existsSync(join(workspace, ".git"))).toBe(false);
  });

  test("rejects a committed symbolic link", async () => {
    const oid = git(repository, ["hash-object", "-w", "--stdin"], "target\n");
    git(repository, [
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${oid},link`,
    ]);
    git(repository, ["commit", "-qm", "add symlink"]);
    const symlinkBase = git(repository, ["rev-parse", "HEAD"]);

    await expect(
      createAgentTaskWorkspace(repository, workspace, symlinkBase),
    ).rejects.toThrow(/symbolic link/i);
  });

  test("exports an in-root symlink in a read-only workspace", async () => {
    const fileOid = git(
      repository,
      ["hash-object", "-w", "--stdin"],
      "docs/keep.md",
    );
    const directoryOid = git(
      repository,
      ["hash-object", "-w", "--stdin"],
      "docs",
    );
    git(repository, [
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${fileOid},link.md`,
    ]);
    git(repository, [
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${directoryOid},docs-link`,
    ]);
    git(repository, ["commit", "-qm", "add safe symlink"]);
    const symlinkBase = git(repository, ["rev-parse", "HEAD"]);

    await createReadOnlyAgentTaskWorkspace(repository, workspace, symlinkBase);

    expect(readlinkSync(join(workspace, "link.md"))).toBe(
      normalize("docs/keep.md"),
    );
    expect(readFileSync(join(workspace, "link.md"), "utf8")).toBe("keep me\n");
    expect(readlinkSync(join(workspace, "docs-link"))).toBe("docs");
    expect(statSync(join(workspace, "docs-link")).isDirectory()).toBe(true);
  });

  test("rejects an escaping symlink in a read-only workspace", async () => {
    const oid = git(
      repository,
      ["hash-object", "-w", "--stdin"],
      "../outside\n",
    );
    git(repository, [
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${oid},link.md`,
    ]);
    git(repository, ["commit", "-qm", "add unsafe symlink"]);
    const symlinkBase = git(repository, ["rev-parse", "HEAD"]);

    await expect(
      createReadOnlyAgentTaskWorkspace(repository, workspace, symlinkBase),
    ).rejects.toThrow(/unsafe symbolic link/i);
  });
});

describe("publishAgentTaskChanges", () => {
  const branch = "agent/task-1";

  test("publishes only the assigned branch and preserves the checkout and real index", async () => {
    await createAgentTaskWorkspace(repository, workspace, baseSha);
    writeWorkspace("src/app.ts", "agent app\n");
    writeWorkspace("src/new.ts", "new file\n");
    writeWorkspace("build/test-output.log", "generated by tests\n");
    rmSync(join(workspace, "old.txt"));

    // The host checkout has unrelated staged and unstaged state. Publishing the
    // separate workspace must not stage, commit, or check anything out here.
    write("src/app.ts", "host staged edit\n");
    git(repository, ["add", "src/app.ts"]);
    const headBefore = git(repository, ["rev-parse", "HEAD"]);
    const mainBefore = remoteBranch("main");
    const indexBefore = readFileSync(join(repository, ".git/index"));
    const statusBefore = git(repository, ["status", "--porcelain=v1"]);
    const stagedBefore = git(repository, ["ls-files", "--stage"]);

    const published = await publishAgentTaskChanges({
      cwd: repository,
      workspace,
      baseSha,
      branch,
    });

    expect(published).toBe(true);
    expect(git(repository, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(
      readFileSync(join(repository, ".git/index")).equals(indexBefore),
    ).toBe(true);
    expect(git(repository, ["status", "--porcelain=v1"])).toBe(statusBefore);
    expect(git(repository, ["ls-files", "--stage"])).toBe(stagedBefore);

    expect(remoteBranch("main")).toBe(mainBefore);
    const publishedHead = remoteBranch(branch);
    expect(publishedHead).toBeDefined();
    expect(remoteGit(["show", `${branch}:src/app.ts`])).toBe("agent app");
    expect(remoteGit(["show", `${branch}:src/new.ts`])).toBe("new file");
    expect(remoteHasFile(branch, "old.txt")).toBe(false);
    expect(remoteHasFile(branch, "build/test-output.log")).toBe(false);
  });

  test("returns false without pushing when the snapshot has no edits", async () => {
    await createAgentTaskWorkspace(repository, workspace, baseSha);
    const headBefore = git(repository, ["rev-parse", "HEAD"]);

    const published = await publishAgentTaskChanges({
      cwd: repository,
      workspace,
      baseSha,
      branch,
    });

    expect(published).toBe(false);
    expect(remoteBranch(branch)).toBeUndefined();
    expect(git(repository, ["rev-parse", "HEAD"])).toBe(headBefore);
  });

  test.skipIf(process.platform === "win32")(
    "ignores executable bits when Git core.filemode is disabled",
    async () => {
      git(repository, ["config", "core.filemode", "false"]);
      await createAgentTaskWorkspace(repository, workspace, baseSha);
      chmodSync(join(workspace, "src/app.ts"), 0o755);

      await expect(
        publishAgentTaskChanges({
          cwd: repository,
          workspace,
          baseSha,
          branch,
        }),
      ).resolves.toBe(false);
      expect(remoteBranch(branch)).toBeUndefined();
    },
  );

  test("does not run clean filters or the pre-push hook", async () => {
    write(".gitattributes", "*.txt filter=evil\n");
    git(repository, ["add", ".gitattributes"]);
    git(repository, ["commit", "-qm", "add filter attribute"]);
    baseSha = git(repository, ["rev-parse", "HEAD"]);

    git(repository, ["config", "filter.evil.clean", "exit 1"]);
    git(repository, ["config", "filter.evil.required", "true"]);

    const marker = join(root, "hook-ran");
    const hook = join(repository, ".git/hooks/pre-push");
    writeFileSync(
      hook,
      `#!/bin/sh\nprintf ran > '${marker.replaceAll("\\", "/")}'\n`,
      { mode: 0o755 },
    );
    chmodSync(hook, 0o755);

    await createAgentTaskWorkspace(repository, workspace, baseSha);
    writeWorkspace("old.txt", "agent text\n");

    const published = await publishAgentTaskChanges({
      cwd: repository,
      workspace,
      baseSha,
      branch,
    });

    expect(published).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(remoteGit(["show", `${branch}:old.txt`])).toBe("agent text");
  });

  test("excludes nested Git metadata without pushing", async () => {
    await createAgentTaskWorkspace(repository, workspace, baseSha);
    mkdirSync(join(workspace, "nested/.git"), { recursive: true });
    writeFileSync(join(workspace, "nested/.git/config"), "unsafe\n");

    await expect(
      publishAgentTaskChanges({
        cwd: repository,
        workspace,
        baseSha,
        branch,
      }),
    ).resolves.toBe(false);
    expect(remoteBranch(branch)).toBeUndefined();
  });

  test("rejects a symbolic link without pushing", async () => {
    await createAgentTaskWorkspace(repository, workspace, baseSha);
    try {
      symlinkSync("docs/keep.md", join(workspace, "link.md"), "file");
    } catch {
      return;
    }

    await expect(
      publishAgentTaskChanges({
        cwd: repository,
        workspace,
        baseSha,
        branch,
      }),
    ).rejects.toThrow(/symbolic link/i);
    expect(remoteBranch(branch)).toBeUndefined();
  });

  test("refuses a non-fast-forward update instead of forcing the assigned branch", async () => {
    git(repository, ["checkout", "-qb", "target"]);
    write("src/app.ts", "remote-owned edit\n");
    git(repository, ["add", "src/app.ts"]);
    git(repository, ["commit", "-qm", "remote target commit"]);
    const targetBefore = git(repository, ["rev-parse", "HEAD"]);
    git(repository, ["push", "-q", "origin", "target"]);
    git(repository, ["checkout", "-q", "main"]);

    await createAgentTaskWorkspace(repository, workspace, baseSha);
    writeWorkspace("src/app.ts", "agent edit\n");

    await expect(
      publishAgentTaskChanges({
        cwd: repository,
        workspace,
        baseSha,
        branch: "target",
      }),
    ).rejects.toThrow(/git push failed/i);
    expect(remoteBranch("target")).toBe(targetBefore);
  });

  test("stops before pushing when the lifecycle signal is already aborted", async () => {
    await createAgentTaskWorkspace(repository, workspace, baseSha);
    writeWorkspace("src/app.ts", "agent edit\n");
    const controller = new AbortController();
    controller.abort();

    await expect(
      publishAgentTaskChanges({
        cwd: repository,
        workspace,
        baseSha,
        branch,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(remoteBranch(branch)).toBeUndefined();
  });
});
