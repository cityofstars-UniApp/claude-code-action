import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  materializePrReviewRepositoryContext,
  repositoryFetchEnvironment,
} from "../src/github/pr-review-repository-context";
import type { PrAgentReviewSnapshot } from "../src/github/pr-agent-review";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function repository() {
  const root = mkdtempSync(join(tmpdir(), "pr-review-context-"));
  roots.push(root);
  const repo = join(root, "repository");
  mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "AGENTS.md"), "review rules\n");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/app.ts"), "export const value = 'base';\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "src/app.ts"), "export const value = 'head';\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "head"]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);
  return { root, repo, baseSha, headSha };
}

function snapshot(baseSha: string, headSha: string): PrAgentReviewSnapshot {
  const patch =
    "@@ -1 +1 @@\n-export const value = 'base';\n+export const value = 'head';";
  return {
    version: 1,
    kind: "review",
    contextMode: "repository",
    repository: { id: 1, fullName: "owner/repository" },
    headRepository: { id: 1, fullName: "owner/repository" },
    number: 8,
    baseSha,
    headSha,
    expectedChangedFiles: 1,
    prompt: "repository prompt",
    diff: `diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n${patch}`,
    diffBytes: 120,
    files: [
      {
        path: "src/app.ts",
        previousPath: null,
        status: "modified",
        patch,
        lineRanges: [{ start: 1, end: 1 }],
      },
    ],
    lineRanges: { "src/app.ts": [{ start: 1, end: 1 }] },
    mentionThreadCommentId: null,
  };
}

describe("materializePrReviewRepositoryContext", () => {
  test("exports head as the main tree, base separately, and writes review artifacts", async () => {
    const fixture = repository();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "pr-review-workspace-"));
    roots.push(workspaceRoot);

    const result = await materializePrReviewRepositoryContext({
      snapshot: snapshot(fixture.baseSha, fixture.headSha),
      repositoryCwd: fixture.repo,
      workspaceRoot,
      githubToken: "host-token",
    });

    expect(result.headPath).toBe(join(workspaceRoot, "workspace"));
    expect(result.basePath).toBe(join(workspaceRoot, "base"));
    expect(result.reviewPath).toBe(join(workspaceRoot, "review"));
    expect(readFileSync(join(result.headPath, "src/app.ts"), "utf8")).toContain(
      "head",
    );
    expect(readFileSync(join(result.basePath, "src/app.ts"), "utf8")).toContain(
      "base",
    );
    expect(existsSync(join(result.headPath, ".git"))).toBe(false);
    expect(existsSync(join(result.basePath, ".git"))).toBe(false);
    expect(
      readFileSync(join(result.reviewPath, "changes.diff"), "utf8"),
    ).toContain("+export const value = 'head';");
    expect(existsSync(join(result.reviewPath, "changed-files.json"))).toBe(
      true,
    );
    expect(existsSync(join(result.reviewPath, "patches"))).toBe(true);
    expect(result.changedFiles).toBe(1);
    expect(result.snapshotEntries).toBeGreaterThan(0);
  });

  test("repository fetch strips model and host secrets from Git", () => {
    const env = repositoryFetchEnvironment(
      {
        PATH: "/usr/bin:/bin",
        GITHUB_TOKEN: "host-token",
        CODEX_MAIN_API_KEY: "model-key",
        CODEBUDDY_API_KEY: "other-key",
        GIT_SSH_COMMAND: "unsafe",
      },
      "cached-authorization",
    );
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.CODEX_MAIN_API_KEY).toBeUndefined();
    expect(env.CODEBUDDY_API_KEY).toBeUndefined();
    expect(env.GIT_SSH_COMMAND).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBe(
      "AUTHORIZATION: basic cached-authorization",
    );
  });

  test("retains a committed symlink when its target stays in scope", async () => {
    const fixture = repository();
    const symlinkTarget = join(fixture.repo, ".symlink-target");
    writeFileSync(symlinkTarget, "AGENTS.md");
    const blob = git(fixture.repo, ["hash-object", "-w", symlinkTarget]);
    rmSync(symlinkTarget);
    git(fixture.repo, [
      "update-index",
      "--add",
      "--cacheinfo",
      "120000",
      blob,
      "link.md",
    ]);
    git(fixture.repo, ["commit", "-qm", "symlink"]);
    const headSha = git(fixture.repo, ["rev-parse", "HEAD"]);
    const workspaceRoot = mkdtempSync(join(tmpdir(), "pr-review-workspace-"));
    roots.push(workspaceRoot);

    const result = await materializePrReviewRepositoryContext({
      snapshot: snapshot(fixture.baseSha, headSha),
      repositoryCwd: fixture.repo,
      workspaceRoot,
      githubToken: "host-token",
    });

    const linkPath = join(result.headPath, "link.md");
    expect(readlinkSync(linkPath)).toBe("AGENTS.md");
    expect(readFileSync(linkPath, "utf8")).toBe("review rules\n");
  });

  test("rejects a committed symlink that escapes its scope", async () => {
    const fixture = repository();
    const symlinkTarget = join(fixture.repo, ".symlink-target");
    writeFileSync(symlinkTarget, "../outside");
    const blob = git(fixture.repo, ["hash-object", "-w", symlinkTarget]);
    rmSync(symlinkTarget);
    git(fixture.repo, [
      "update-index",
      "--add",
      "--cacheinfo",
      "120000",
      blob,
      "link.md",
    ]);
    git(fixture.repo, ["commit", "-qm", "unsafe symlink"]);
    const headSha = git(fixture.repo, ["rev-parse", "HEAD"]);
    const workspaceRoot = mkdtempSync(join(tmpdir(), "pr-review-workspace-"));
    roots.push(workspaceRoot);

    await expect(
      materializePrReviewRepositoryContext({
        snapshot: snapshot(fixture.baseSha, headSha),
        repositoryCwd: fixture.repo,
        workspaceRoot,
        githubToken: "host-token",
      }),
    ).rejects.toThrow(/unsafe symbolic link/i);
  });
});

test("rejects fork pull requests before materializing repository context", async () => {
  const fixture = repository();
  const workspaceRoot = mkdtempSync(join(tmpdir(), "pr-review-workspace-"));
  roots.push(workspaceRoot);
  const forkSnapshot = {
    ...snapshot(fixture.baseSha, fixture.headSha),
    headRepository: { id: 2, fullName: "fork/repository" },
  };

  await expect(
    materializePrReviewRepositoryContext({
      snapshot: forkSnapshot,
      repositoryCwd: fixture.repo,
      workspaceRoot,
      githubToken: "host-token",
    }),
  ).rejects.toThrow(/fork pull requests/i);
});

test("stops before materializing when the lifecycle signal is already aborted", async () => {
  const fixture = repository();
  const workspaceRoot = mkdtempSync(join(tmpdir(), "pr-review-workspace-"));
  roots.push(workspaceRoot);
  const controller = new AbortController();
  controller.abort();

  await expect(
    materializePrReviewRepositoryContext({
      snapshot: snapshot(fixture.baseSha, fixture.headSha),
      repositoryCwd: fixture.repo,
      workspaceRoot,
      githubToken: "host-token",
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(existsSync(join(workspaceRoot, "workspace"))).toBe(false);
});
