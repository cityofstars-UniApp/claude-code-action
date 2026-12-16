import { expect, test } from "bun:test";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prepareImplementationGit } from "../src/flows/implementation-git";
import { fixtureGit, prepareLocalGitFixture } from "./e2e/git-fixture";
import { makeTreeRemovable } from "./e2e/tree-cleanup";

test("prepares a clean full checkout at the frozen base and accepts only descendant base movement", async () => {
  const root = await mkdtemp(join(tmpdir(), "implementation-git-"));
  try {
    const fixture = await prepareLocalGitFixture({
      root,
      baseBranch: "codex",
      files: [{ path: "example.txt", content: "before\n" }],
    });
    const taskBranch = "agent/issue-137-c101";
    const git = await prepareImplementationGit({
      hostRoot: join(root, "host"),
      remote: { kind: "local-fixture", path: fixture.remote },
      baseBranch: fixture.baseBranch,
      baseSha: fixture.baseSha,
      taskBranch,
      signal: AbortSignal.timeout(20_000),
    });
    const workspace = join(root, "workspace");
    await git.checkout(workspace);
    expect((await stat(join(workspace, ".git"))).isDirectory()).toBe(true);
    expect(await fixtureGit(workspace, "rev-parse", "HEAD")).toBe(
      fixture.baseSha,
    );
    expect(await fixtureGit(workspace, "branch", "--show-current")).toBe(
      taskBranch,
    );
    expect(await fixtureGit(workspace, "remote")).toBe("");
    expect(await fixtureGit(workspace, "status", "--porcelain")).toBe("");
    expect(await readFile(join(workspace, "example.txt"), "utf8")).toBe(
      "before\n",
    );
    expect(await git.seal(workspace, join(root, "no-change"))).toMatchObject({
      headSha: fixture.baseSha,
      changedPaths: [],
      commits: [],
    });
    const upstream = join(root, "upstream");
    await fixture.checkout(upstream, "advance");
    await writeFile(join(upstream, "example.txt"), "advanced\n");
    await fixtureGit(upstream, "add", "example.txt");
    await fixtureGit(upstream, "commit", "-m", "Advance base linearly");
    const advanced = await fixtureGit(upstream, "rev-parse", "HEAD");
    await fixtureGit(
      upstream,
      "push",
      "--no-force",
      fixture.remote,
      "HEAD:refs/heads/codex",
    );
    expect(await git.verifyBase()).toBe(advanced);
    expect(await fixtureGit(workspace, "rev-parse", "HEAD")).toBe(
      fixture.baseSha,
    );
    // Deliberately rewrite a disposable local fixture ref.
    await fixtureGit(upstream, "switch", "--orphan", "rewrite");
    await fixtureGit(
      upstream,
      "commit",
      "--allow-empty",
      "-m",
      "Replace base history",
    );
    await fixtureGit(
      upstream,
      "push",
      fixture.remote,
      "+HEAD:refs/heads/codex",
    );
    await expect(git.verifyBase()).rejects.toMatchObject({
      code: "BASE_REWRITTEN",
    });
    await fixtureGit(fixture.remote, "update-ref", "-d", "refs/heads/codex");
    await expect(git.verifyBase()).rejects.toMatchObject({
      code: "BASE_NOT_FOUND",
    });
  } finally {
    await makeTreeRemovable(root);
    await rm(root, { recursive: true, force: true });
  }
});

test("seals the exact logical commits and rejects dirty or unsafe candidates", async () => {
  const root = await mkdtemp(join(tmpdir(), "implementation-seal-"));
  try {
    const fixture = await prepareLocalGitFixture({
      root,
      baseBranch: "codex",
      files: [{ path: "example.txt", content: "initial\n" }],
    });
    const git = await prepareImplementationGit({
      hostRoot: join(root, "host"),
      remote: { kind: "local-fixture", path: fixture.remote },
      baseBranch: fixture.baseBranch,
      baseSha: fixture.baseSha,
      taskBranch: "agent/issue-137-c102",
      signal: AbortSignal.timeout(20_000),
    });
    const workspace = join(root, "workspace");
    await git.checkout(workspace);
    await writeFile(join(workspace, "example.txt"), "first change\n");
    await expect(
      git.seal(workspace, join(root, "dirty")),
    ).rejects.toMatchObject({ code: "UNCOMMITTED_CHANGES" });
    await fixtureGit(workspace, "add", "example.txt");
    await fixtureGit(workspace, "commit", "-m", "First logical change");
    const first = await fixtureGit(workspace, "rev-parse", "HEAD");
    await writeFile(join(workspace, "other.txt"), "second change\n");
    await fixtureGit(workspace, "add", "other.txt");
    await fixtureGit(workspace, "commit", "-m", "Second logical change");
    const second = await fixtureGit(workspace, "rev-parse", "HEAD");
    const sealed = await git.seal(workspace, join(root, "sealed"));
    expect(sealed).toMatchObject({
      baseSha: fixture.baseSha,
      headSha: second,
      commits: [
        { sha: first, message: "First logical change" },
        { sha: second, message: "Second logical change" },
      ],
      changedPaths: ["example.txt", "other.txt"],
    });
    if (process.platform !== "win32") {
      await symlink("example.txt", join(workspace, "link"));
      await fixtureGit(workspace, "add", "link");
      await fixtureGit(workspace, "commit", "-m", "Add a symlink");
      await expect(
        git.seal(workspace, join(root, "unsafe")),
      ).rejects.toMatchObject({ code: "PUBLICATION_POLICY_VIOLATION" });
    }
    await makeTreeRemovable(workspace);
    await rm(workspace, { recursive: true, force: true });
    expect(await fixture.readBranch("agent/issue-137-c102")).toBeUndefined();
    await git.push(second);
    expect(await fixture.readBranch("agent/issue-137-c102")).toBe(second);
  } finally {
    await makeTreeRemovable(root);
    await rm(root, { recursive: true, force: true });
  }
});
