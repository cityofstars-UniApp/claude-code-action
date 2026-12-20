import { expect, test } from "bun:test";
import {
  mkdir,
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
import { ImplementationPublisher } from "../src/flows/implementation-publication";
import { createFakeOctokit } from "./e2e/fake-octokit";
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
      preinstallDependencies: true,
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
    expect(await fixtureGit(workspace, "rev-parse", "origin/codex")).toBe(
      fixture.baseSha,
    );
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
    expect(await fixtureGit(workspace, "rev-parse", "origin/codex")).toBe(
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
  const nativeCredential = "fixture-provider-value-without-recognized-prefix";
  const root = await mkdtemp(join(tmpdir(), "implementation-seal-"));
  try {
    const fixture = await prepareLocalGitFixture({
      root,
      baseBranch: "codex",
      files: [{ path: "example.txt", content: "initial\n" }],
    });
    const git = await prepareImplementationGit({
      preinstallDependencies: true,
      hostRoot: join(root, "host"),
      remote: { kind: "local-fixture", path: fixture.remote },
      baseBranch: fixture.baseBranch,
      baseSha: fixture.baseSha,
      taskBranch: "agent/issue-137-c102",
      credentials: [nativeCredential],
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
    const fixturePaths = [
      ".yarn/releases/tool.cjs",
      "test/.cache/fixture.txt",
      "test/node_modules/fixture.txt",
    ];
    for (const path of fixturePaths) {
      const pathParts = path.split("/");
      await mkdir(join(workspace, ...pathParts.slice(0, -1)), {
        recursive: true,
      });
      await writeFile(join(workspace, path), "repository fixture\n");
    }
    await fixtureGit(workspace, "add", "other.txt", ...fixturePaths);
    await fixtureGit(workspace, "commit", "-m", "Second logical change");
    const second = await fixtureGit(workspace, "rev-parse", "HEAD");
    await mkdir(join(workspace, "node_modules"));
    await writeFile(
      join(workspace, "node_modules", "generated.txt"),
      "generated\n",
    );
    expect(await fixtureGit(workspace, "status", "--porcelain")).toBe("");
    // A malformed agent config would fail any Git command that loaded it.
    const agentConfig = join(workspace, ".git", "config");
    const originalConfig = await readFile(agentConfig);
    await writeFile(agentConfig, "[invalid\n");
    const sealed = await git
      .seal(workspace, join(root, "sealed"))
      .finally(() => writeFile(agentConfig, originalConfig));
    expect(sealed).toMatchObject({
      baseSha: fixture.baseSha,
      headSha: second,
      commits: [
        { sha: first, message: "First logical change" },
        { sha: second, message: "Second logical change" },
      ],
      changedPaths: [
        ".yarn/releases/tool.cjs",
        "example.txt",
        "other.txt",
        "test/.cache/fixture.txt",
        "test/node_modules/fixture.txt",
      ],
    });
    await fixtureGit(workspace, "add", "--force", "node_modules/generated.txt");
    await fixtureGit(
      workspace,
      "commit",
      "-m",
      "Force add generated dependency",
    );
    await expect(
      git.seal(workspace, join(root, "generated")),
    ).rejects.toMatchObject({ code: "PUBLICATION_POLICY_VIOLATION" });
    await fixtureGit(workspace, "reset", "--hard", second);
    for (const [index, value] of [
      `ghp_${"g".repeat(36)}`,
      nativeCredential,
    ].entries()) {
      await writeFile(join(workspace, "secret.txt"), value);
      await fixtureGit(workspace, "add", "secret.txt");
      await fixtureGit(workspace, "commit", "-m", "Add fixture");
      await expect(
        git.seal(workspace, join(root, `secret-${index}`)),
      ).rejects.toMatchObject({
        code: "PUBLICATION_POLICY_VIOLATION",
      });
      await fixtureGit(workspace, "reset", "--hard", second);
    }
    for (const [index, args] of [
      ["-m", nativeCredential],
      [
        "--author",
        `Fixture <${nativeCredential}@example.test>`,
        "-m",
        "Safe message",
      ],
    ].entries()) {
      await fixtureGit(workspace, "commit", "--allow-empty", ...args);
      await expect(
        git.seal(workspace, join(root, `secret-commit-${index}`)),
      ).rejects.toMatchObject({
        code: "PUBLICATION_POLICY_VIOLATION",
      });
      await fixtureGit(workspace, "reset", "--hard", second);
    }
    const tree = await fixtureGit(workspace, "rev-parse", "HEAD^{tree}");
    const merge = await fixtureGit(
      workspace,
      "commit-tree",
      tree,
      "-p",
      second,
      "-p",
      first,
      "-m",
      "Fixture merge",
    );
    await fixtureGit(workspace, "reset", "--hard", merge);
    await expect(
      git.seal(workspace, join(root, "merge")),
    ).rejects.toMatchObject({ code: "INVALID_COMMIT_HISTORY" });
    await fixtureGit(workspace, "reset", "--hard", second);
    const taskRef = "refs/heads/agent/issue-137-c102";
    const github = createFakeOctokit({
      issueNumber: 137,
      readBranch: fixture.readBranch,
    });
    const publisher = new ImplementationPublisher({
      octokit: github.octokit,
      owner: "test-owner",
      repo: "test-repo",
      grant: {
        verb: "implement",
        repositoryId: 1,
        repositoryFullName: "test-owner/test-repo",
        issueNumber: 137,
        triggerCommentId: 102,
        triggerDigest: "a".repeat(64),
        planCommentId: 100,
        planDigest: "b".repeat(64),
        baseBranch: fixture.baseBranch,
        baseSha: fixture.baseSha,
      },
      revalidate: () => git.verifyBase(),
      async push(head) {
        await fixtureGit(
          fixture.remote,
          "update-ref",
          taskRef,
          fixture.baseSha,
        );
        await git.push(head);
      },
    });
    expect(await publisher.start()).toBe("run-agent");
    await expect(publisher.publishBranch(sealed, {})).rejects.toMatchObject({
      code: "TASK_CONFLICT",
    });
    expect(await fixture.readBranch("agent/issue-137-c102")).toBe(
      fixture.baseSha,
    );
    await fixtureGit(fixture.remote, "update-ref", "-d", taskRef);
    if (process.platform !== "win32") {
      const hook = join(fixture.remote, "hooks", "pre-receive");
      await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      await expect(git.push(second)).rejects.toMatchObject({
        code: "BRANCH_PUSH_FAILED",
      });
      expect(await fixture.readBranch("agent/issue-137-c102")).toBeUndefined();
      await rm(hook);
    }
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
