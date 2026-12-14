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
  materializePrReviewRepositoryArtifacts,
  materializePrReviewRepositoryContext,
  repositoryFetchEnvironment,
  type PrReviewRepositoryMaterializationHooks,
  type RepositoryArtifactScope,
} from "../src/github/pr-review-repository-context";
import type {
  PrAgentReviewSnapshot,
  PrAgentReviewSourceSnapshot,
} from "../src/github/pr-agent-review";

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
    title: "Repository review",
    body: "Review body",
  };
}

function sourceSnapshot(
  snapshot: PrAgentReviewSnapshot,
): PrAgentReviewSourceSnapshot {
  const {
    prompt: _prompt,
    diff: _diff,
    diffBytes: _diffBytes,
    files: _files,
    lineRanges: _lineRanges,
    ...source
  } = snapshot;
  return source;
}

function recordingHooks() {
  const calls = {
    fetch: [] as string[],
    preflight: [] as string[],
    export: [] as string[],
    inspect: [] as string[],
  };
  const hooks: PrReviewRepositoryMaterializationHooks = {
    fetchCommit: async (scope) => {
      calls.fetch.push(scope);
    },
    preflightCommitUsage: async (scope, _sha, usage) => {
      calls.preflight.push(scope);
      usage.entries += scope === "head" ? 1 : 2;
      usage.bytes += scope === "head" ? 10 : 20;
    },
    createReadOnlyWorkspace: async (scope, _sha, path) => {
      calls.export.push(scope);
      mkdirSync(path);
    },
    inspectSnapshot: async (scope, _path, usage) => {
      calls.inspect.push(scope);
      usage.entries += scope === "head" ? 1 : 2;
      usage.bytes += scope === "head" ? 10 : 20;
    },
  };
  return { calls, hooks };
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
    expect(result.materializedScopes).toEqual(["head", "base", "diff"]);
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

const materializationScenarios: readonly {
  readonly scopes: readonly RepositoryArtifactScope[];
  readonly base: boolean;
  readonly review: boolean;
}[] = [
  { scopes: ["head"], base: false, review: false },
  { scopes: ["head", "base"], base: true, review: false },
  { scopes: ["head", "diff"], base: false, review: true },
  { scopes: ["head", "base", "diff"], base: true, review: true },
];

describe("materializePrReviewRepositoryArtifacts", () => {
  for (const scenario of materializationScenarios) {
    test(`materializes only ${scenario.scopes.join("+")}`, async () => {
      const fixture = repository();
      const workspaceRoot = mkdtempSync(
        join(tmpdir(), "pr-review-selected-workspace-"),
      );
      roots.push(workspaceRoot);
      const reviewSnapshot = snapshot(fixture.baseSha, fixture.headSha);
      const { calls, hooks } = recordingHooks();

      const result = await materializePrReviewRepositoryArtifacts(
        {
          sourceSnapshot: sourceSnapshot(reviewSnapshot),
          ...(scenario.review ? { reviewSnapshot } : {}),
          scopes: scenario.scopes,
          repositoryCwd: fixture.repo,
          workspaceRoot,
          githubToken: "host-token",
        },
        hooks,
      );

      const treeScopes = scenario.scopes.filter((scope) => scope !== "diff");
      expect(calls.fetch).toEqual(treeScopes);
      expect(calls.preflight).toEqual(treeScopes);
      expect(calls.export).toEqual(treeScopes);
      expect(calls.inspect).toEqual(treeScopes);
      expect(result.materializedScopes).toEqual(scenario.scopes);
      expect(result.headPath).toBe(join(workspaceRoot, "workspace"));
      expect(result.basePath).toBe(
        scenario.base ? join(workspaceRoot, "base") : null,
      );
      expect(result.reviewPath).toBe(
        scenario.review ? join(workspaceRoot, "review") : null,
      );
      expect(existsSync(join(workspaceRoot, "workspace"))).toBe(true);
      expect(existsSync(join(workspaceRoot, "base"))).toBe(scenario.base);
      expect(existsSync(join(workspaceRoot, "review"))).toBe(scenario.review);
      expect(result.changedFiles).toBe(scenario.review ? 1 : null);
      expect(result.diffBytes).toBe(scenario.review ? 120 : null);
      expect(result.snapshotEntries).toBe(scenario.base ? 3 : 1);
      expect(result.snapshotBytes).toBe(scenario.base ? 30 : 10);
      if (scenario.review) {
        expect(
          readFileSync(join(result.reviewPath!, "changes.diff"), "utf8"),
        ).toContain("+export const value = 'head';");
      }
    });
  }

  test("keeps changedFiles null for a head-only result with an unknown PR count", async () => {
    const fixture = repository();
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "pr-review-null-count-workspace-"),
    );
    roots.push(workspaceRoot);
    const reviewSnapshot = snapshot(fixture.baseSha, fixture.headSha);
    const { hooks } = recordingHooks();

    const result = await materializePrReviewRepositoryArtifacts(
      {
        sourceSnapshot: {
          ...sourceSnapshot(reviewSnapshot),
          expectedChangedFiles: null,
        },
        scopes: ["head"],
        repositoryCwd: fixture.repo,
        workspaceRoot,
        githubToken: "host-token",
      },
      hooks,
    );

    expect(result.changedFiles).toBeNull();
    expect(result.diffBytes).toBeNull();
    expect(result.reviewPath).toBeNull();
  });

  const sourceMismatches: readonly {
    readonly name: string;
    readonly mutate: (snapshot: PrAgentReviewSnapshot) => PrAgentReviewSnapshot;
  }[] = [
    {
      name: "repository id",
      mutate: (value) => ({
        ...value,
        repository: { ...value.repository, id: value.repository.id + 1 },
      }),
    },
    {
      name: "repository name",
      mutate: (value) => ({
        ...value,
        repository: { ...value.repository, fullName: "other/repository" },
      }),
    },
    {
      name: "head repository id",
      mutate: (value) => ({
        ...value,
        headRepository: {
          ...value.headRepository,
          id: value.headRepository.id + 1,
        },
      }),
    },
    {
      name: "head repository name",
      mutate: (value) => ({
        ...value,
        headRepository: {
          ...value.headRepository,
          fullName: "fork/repository",
        },
      }),
    },
    {
      name: "number",
      mutate: (value) => ({ ...value, number: value.number + 1 }),
    },
    {
      name: "base SHA",
      mutate: (value) => ({ ...value, baseSha: "different-base" }),
    },
    {
      name: "head SHA",
      mutate: (value) => ({ ...value, headSha: "different-head" }),
    },
    {
      name: "kind",
      mutate: (value) => ({ ...value, kind: "mention" }),
    },
    {
      name: "changed-file count",
      mutate: (value) => ({
        ...value,
        expectedChangedFiles: (value.expectedChangedFiles ?? 0) + 1,
      }),
    },
    {
      name: "reply target",
      mutate: (value) => ({ ...value, mentionThreadCommentId: 99 }),
    },
  ];

  for (const mismatch of sourceMismatches) {
    test(`rejects a ${mismatch.name} mismatch before Git I/O`, async () => {
      const fixture = repository();
      const workspaceRoot = mkdtempSync(
        join(tmpdir(), "pr-review-mismatch-workspace-"),
      );
      roots.push(workspaceRoot);
      const reviewSnapshot = snapshot(fixture.baseSha, fixture.headSha);
      const { calls, hooks } = recordingHooks();

      await expect(
        materializePrReviewRepositoryArtifacts(
          {
            sourceSnapshot: sourceSnapshot(reviewSnapshot),
            reviewSnapshot: mismatch.mutate(reviewSnapshot),
            scopes: ["head", "diff"],
            repositoryCwd: fixture.repo,
            workspaceRoot,
            githubToken: "host-token",
          },
          hooks,
        ),
      ).rejects.toThrow(/do not describe the same pull request/i);
      expect(Object.values(calls).flat()).toEqual([]);
    });
  }

  test("rejects an incomplete artifact file list before Git I/O", async () => {
    const fixture = repository();
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "pr-review-incomplete-workspace-"),
    );
    roots.push(workspaceRoot);
    const reviewSnapshot = {
      ...snapshot(fixture.baseSha, fixture.headSha),
      expectedChangedFiles: 2,
    };
    const { calls, hooks } = recordingHooks();

    await expect(
      materializePrReviewRepositoryArtifacts(
        {
          sourceSnapshot: sourceSnapshot(reviewSnapshot),
          reviewSnapshot,
          scopes: ["head", "diff"],
          repositoryCwd: fixture.repo,
          workspaceRoot,
          githubToken: "host-token",
        },
        hooks,
      ),
    ).rejects.toThrow(/changed-file list does not match/i);
    expect(Object.values(calls).flat()).toEqual([]);
  });

  for (const [label, expectedChangedFiles] of [
    ["missing", null],
    ["negative", -1],
    ["non-integer", 1.5],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
  ] as const) {
    test(`rejects ${label} artifact changed-file count before Git I/O`, async () => {
      const fixture = repository();
      const workspaceRoot = mkdtempSync(
        join(tmpdir(), "pr-review-invalid-count-workspace-"),
      );
      roots.push(workspaceRoot);
      const reviewSnapshot = {
        ...snapshot(fixture.baseSha, fixture.headSha),
        expectedChangedFiles,
      };
      const { calls, hooks } = recordingHooks();

      await expect(
        materializePrReviewRepositoryArtifacts(
          {
            sourceSnapshot: sourceSnapshot(reviewSnapshot),
            reviewSnapshot,
            scopes: ["head", "diff"],
            repositoryCwd: fixture.repo,
            workspaceRoot,
            githubToken: "host-token",
          },
          hooks,
        ),
      ).rejects.toThrow(/invalid changed-file count/i);
      expect(Object.values(calls).flat()).toEqual([]);
    });
  }

  test("rejects fork identity before Git I/O", async () => {
    const fixture = repository();
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "pr-review-fork-workspace-"),
    );
    roots.push(workspaceRoot);
    const source = sourceSnapshot(snapshot(fixture.baseSha, fixture.headSha));
    const { calls, hooks } = recordingHooks();

    await expect(
      materializePrReviewRepositoryArtifacts(
        {
          sourceSnapshot: {
            ...source,
            headRepository: { id: 2, fullName: "fork/repository" },
          },
          scopes: ["head"],
          repositoryCwd: fixture.repo,
          workspaceRoot,
          githubToken: "host-token",
        },
        hooks,
      ),
    ).rejects.toThrow(/fork pull requests/i);
    expect(Object.values(calls).flat()).toEqual([]);
  });

  test("does not inspect an unsafe or over-budget base when head-only is requested", async () => {
    const fixture = repository();
    const symlinkTarget = join(fixture.repo, ".symlink-target");
    writeFileSync(symlinkTarget, "../outside");
    const blob = git(fixture.repo, ["hash-object", "-w", symlinkTarget]);
    rmSync(symlinkTarget);
    git(fixture.repo, [
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${blob},link.md`,
    ]);
    git(fixture.repo, ["commit", "-qm", "unsafe base"]);
    const unsafeBaseSha = git(fixture.repo, ["rev-parse", "HEAD"]);
    git(fixture.repo, ["rm", "-q", "link.md"]);
    writeFileSync(
      join(fixture.repo, "src/app.ts"),
      "export const value = 'head-only';\n",
    );
    git(fixture.repo, ["add", "."]);
    git(fixture.repo, ["commit", "-qm", "safe head"]);
    const headSha = git(fixture.repo, ["rev-parse", "HEAD"]);
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "pr-review-unsafe-base-workspace-"),
    );
    roots.push(workspaceRoot);
    const source = sourceSnapshot(snapshot(unsafeBaseSha, headSha));
    const recording = recordingHooks();
    const failOnBase = <T>(scope: "head" | "base", succeed: () => T): T => {
      if (scope === "base") throw new Error("base exceeded the unsafe budget");
      return succeed();
    };
    const hooks: PrReviewRepositoryMaterializationHooks = {
      fetchCommit: (scope, sha, signal) =>
        failOnBase(scope, () =>
          recording.hooks.fetchCommit!(scope, sha, signal),
        ),
      preflightCommitUsage: (scope, sha, usage, signal) =>
        failOnBase(scope, () =>
          recording.hooks.preflightCommitUsage!(scope, sha, usage, signal),
        ),
      createReadOnlyWorkspace: (scope, sha, path, signal) =>
        failOnBase(scope, () =>
          recording.hooks.createReadOnlyWorkspace!(scope, sha, path, signal),
        ),
      inspectSnapshot: (scope, path, usage, signal) =>
        failOnBase(scope, () =>
          recording.hooks.inspectSnapshot!(scope, path, usage, signal),
        ),
    };

    const result = await materializePrReviewRepositoryArtifacts(
      {
        sourceSnapshot: source,
        scopes: ["head"],
        repositoryCwd: fixture.repo,
        workspaceRoot,
        githubToken: "host-token",
      },
      hooks,
    );

    expect(result.basePath).toBeNull();
    expect(recording.calls.fetch).toEqual(["head"]);
    expect(recording.calls.preflight).toEqual(["head"]);
    expect(recording.calls.export).toEqual(["head"]);
    expect(recording.calls.inspect).toEqual(["head"]);
    expect(existsSync(join(workspaceRoot, "base"))).toBe(false);
    expect(existsSync(join(workspaceRoot, "review"))).toBe(false);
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
