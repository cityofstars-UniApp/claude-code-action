import { describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { resolve } from "node:path";

import { compileFlow, type ExecutionPlan } from "../src/flows/compiler";
import {
  assertFlowScopeRequirements,
  prepareFlowPrAgentReviewState,
  repositoryArtifactScopes,
} from "../src/flows/run-flow";
import { parseRepositorySettings } from "../src/flows/settings";
import { findResultPublicationRegistration } from "../src/flows/result-publication";
import { createMockContext } from "./mockContext";

const OWNER = "test-owner";
const REPO = "test-repo";
const PATCH = "@@ -1 +1 @@\n-old\n+new";
const REPOSITORY = {
  id: 101,
  full_name: `${OWNER}/${REPO}`,
  name: REPO,
  owner: { login: OWNER },
};
const commentCapabilities = findResultPublicationRegistration(
  "comment",
  "comment-reply@1",
  "github-reply",
).publisher.capabilities;
const reviewCapabilities = findResultPublicationRegistration(
  "pr-review",
  "pr-review-report@1",
  "github-pr-review",
).publisher.capabilities;

function pullRequest() {
  return {
    number: 7,
    state: "open",
    merged: false,
    title: "Scoped materialization",
    body: "Body",
    changed_files: 1,
    isCrossRepository: false,
    base: { sha: "base-sha", repo: REPOSITORY },
    head: { sha: "head-sha", repo: REPOSITORY },
  };
}

function context() {
  return createMockContext({
    eventName: "issue_comment",
    eventAction: "created",
    entityNumber: 7,
    isPR: true,
    payload: {
      action: "created",
      issue: { number: 7, pull_request: {} },
      comment: { id: 55, body: "@agent explain this" },
      repository: {
        full_name: `${OWNER}/${REPO}`,
        name: REPO,
        owner: { login: OWNER },
      },
    } as never,
  });
}

function fakeOctokit(pullFactory: () => Record<string, unknown> = pullRequest) {
  const listFileCalls: Record<string, unknown>[] = [];
  let getCalls = 0;
  const octokit = {
    pulls: {
      get: async () => {
        getCalls += 1;
        return { data: pullFactory() };
      },
      listFiles: async (params: Record<string, unknown>) => {
        listFileCalls.push(params);
        return {
          data: [
            { filename: "src/example.ts", patch: PATCH, status: "modified" },
          ],
          headers: {},
        };
      },
    },
  } as unknown as Octokit;
  return { octokit, listFileCalls, getCalls: () => getCalls };
}

describe("flow repository artifact scopes", () => {
  test("maps comment and pr-review plans from their compiled scope", async () => {
    const codexSettings = parseRepositorySettings({
      INPUT_AGENT_BACKEND: "codex",
      INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
      INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
    });
    const comment = await compileFlow({
      root: resolve(import.meta.dir, ".."),
      flowId: "comment",
      settings: codexSettings,
    });
    const review = await compileFlow({
      root: resolve(import.meta.dir, ".."),
      flowId: "pr-review",
      settings: codexSettings,
    });

    expect(repositoryArtifactScopes(comment.scope)).toEqual(["head"]);
    expect(repositoryArtifactScopes(review.scope)).toEqual(["head", "diff"]);
  });

  test("maps base, diff, combined, and no-snapshot scopes independently", () => {
    const scope = (
      name: "head" | "base" | "diff" | "worktree",
    ): ExecutionPlan["scope"][number] => ({
      scope: name,
      sourcePath:
        name === "diff" ? "scopes/review" : (`scopes/${name}` as const),
      mountPath:
        name === "base"
          ? "/agent/base"
          : name === "diff"
            ? "/agent/review"
            : "/agent/workspace",
      writable: name === "worktree",
    });

    expect(repositoryArtifactScopes([scope("head"), scope("base")])).toEqual([
      "head",
      "base",
    ]);
    expect(repositoryArtifactScopes([scope("head"), scope("diff")])).toEqual([
      "head",
      "diff",
    ]);
    expect(
      repositoryArtifactScopes([scope("head"), scope("base"), scope("diff")]),
    ).toEqual(["head", "base", "diff"]);
    expect(repositoryArtifactScopes([scope("worktree")])).toEqual([]);
  });

  test("rejects pr-review without diff before any GitHub call", async () => {
    const fake = fakeOctokit();

    await expect(
      prepareFlowPrAgentReviewState({
        octokit: fake.octokit,
        context: context(),
        capabilities: reviewCapabilities,
        request: "Review this pull request.",
        scopes: ["head"],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/requires diff scope/i);
    expect(fake.getCalls()).toBe(0);
    expect(fake.listFileCalls).toHaveLength(0);
    expect(() =>
      assertFlowScopeRequirements(reviewCapabilities, ["head"]),
    ).toThrow(/requires diff scope/i);
  });

  test("head-only comment captures metadata without changed-file pages", async () => {
    const fake = fakeOctokit();
    const prepared = await prepareFlowPrAgentReviewState({
      octokit: fake.octokit,
      context: context(),
      capabilities: commentCapabilities,
      request: "Reply to this pull request.",
      scopes: ["head"],
      signal: new AbortController().signal,
    });

    expect(prepared.reviewSnapshot).toBeUndefined();
    expect(Object.hasOwn(prepared.sourceSnapshot, "prompt")).toBe(false);
    expect(fake.getCalls()).toBe(1);
    expect(fake.listFileCalls).toHaveLength(0);
  });

  test("head+diff keeps repository-mode full diff semantics", async () => {
    const fake = fakeOctokit();
    const prepared = await prepareFlowPrAgentReviewState({
      octokit: fake.octokit,
      context: context(),
      capabilities: reviewCapabilities,
      request: "Review this pull request.",
      scopes: ["head", "diff"],
      signal: new AbortController().signal,
    });

    expect(prepared.reviewSnapshot).toBeDefined();
    expect(prepared.sourceSnapshot).toBe(prepared.reviewSnapshot!);
    expect(prepared.reviewSnapshot?.contextMode).toBe("repository");
    expect(prepared.reviewSnapshot?.files).toHaveLength(1);
    expect(fake.getCalls()).toBe(2);
    expect(fake.listFileCalls).toHaveLength(1);
  });

  test("pr-review rejects a missing changed-file count before listFiles", async () => {
    const pull: Record<string, unknown> = { ...pullRequest() };
    delete pull.changed_files;
    const fake = fakeOctokit(() => pull);

    await expect(
      prepareFlowPrAgentReviewState({
        octokit: fake.octokit,
        context: context(),
        capabilities: reviewCapabilities,
        request: "Review this pull request.",
        scopes: ["head", "diff"],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/valid changed-file count/i);
    expect(fake.getCalls()).toBe(1);
    expect(fake.listFileCalls).toHaveLength(0);
  });
});
