import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTreeRemovable } from "./e2e/tree-cleanup";
import {
  authorizeIssueImplementation,
  implementationVerb,
  parseImplementationCommand,
} from "../src/flows/issue-implementation-authorization";
import { isEntityContext, parseGitHubContext } from "../src/github/context";
import {
  exerciseWriteScenario,
  type WriteScenario,
} from "./e2e/write-scenario";

test("implementation accepts only an exact leading command and explicit plan", () => {
  expect(implementationVerb("  @agent implement-pr plan=101")).toBe(
    "implement-pr",
  );
  expect(implementationVerb("> @agent implement plan=101")).toBeUndefined();
  expect(implementationVerb("@agent implementation plan=101")).toBeUndefined();
  expect(
    parseImplementationCommand("@agent implement plan=101 [Add tests]"),
  ).toEqual({
    verb: "implement",
    planCommentId: 101,
    request: "Add tests",
  });
  expect(parseImplementationCommand("@agent implement plan=101")?.request).toBe(
    "",
  );
  expect(() => parseImplementationCommand("@agent implement build")).toThrow(
    expect.objectContaining({ code: "PLAN_REQUIRED" }),
  );
  expect(() => parseImplementationCommand("@agent implement plan=bad")).toThrow(
    expect.objectContaining({ code: "PLAN_NOT_FOUND" }),
  );
});

test("authorizes the owner, freezes the exact base and plan, and rejects stale plans", async () => {
  const root = await mkdtemp(join(tmpdir(), "implementation-authorization-"));
  try {
    const scenario: WriteScenario = {
      flow: "implement-pr",
      issueNumber: 137,
      triggerCommentId: 101,
      planCommentId: 100,
      baseBranch: "codex",
      writePolicy: "issue-draft-pr@1",
      files: [],
      attempts: [
        {
          outputs: {},
          remoteBranch: "absent",
          trackingCount: 0,
          pullRequestCount: 0,
        },
      ],
    };
    const failures = await exerciseWriteScenario(
      root,
      scenario,
      async ({ context: source, github, git }) => {
        const context = parseGitHubContext(source);
        if (!isEntityContext(context))
          throw new Error("Expected an entity event");
        const input = {
          context,
          octokit: github.octokit,
          writePolicy: scenario.writePolicy,
        };
        await expect(
          authorizeIssueImplementation({ ...input, writePolicy: "" }),
        ).rejects.toMatchObject({
          code: "WRITE_POLICY_DISABLED",
        });
        await expect(
          authorizeIssueImplementation({
            ...input,
            writePolicy: "issue-branch@1",
          }),
        ).rejects.toMatchObject({
          code: "WRITE_POLICY_DISABLED",
        });
        expect(github.calls).toEqual([]);
        const frozen = await authorizeIssueImplementation(input);
        expect(frozen.grant.baseSha).toBe(git.baseSha);
        expect(frozen.grant.planCommentId).toBe(100);
        expect(frozen.branch).toBe("agent/issue-137-c101");
        expect(frozen.files["request.md"]).toBe("");
        expect(
          (
            await authorizeIssueImplementation({
              ...input,
              frozen: frozen.grant,
            })
          ).grant,
        ).toEqual(frozen.grant);
        const repo = { owner: "test-owner", repo: "test-repo" };
        const plan = (
          await github.octokit.issues.getComment({ ...repo, comment_id: 100 })
        ).data;
        await github.octokit.issues.updateComment({
          ...repo,
          comment_id: 100,
          body: `Edited plan\n${plan.body}`,
        });
        await expect(
          authorizeIssueImplementation({ ...input, frozen: frozen.grant }),
        ).rejects.toMatchObject({ code: "PLAN_STALE" });
      },
    );
    expect(failures).toEqual([]);
  } finally {
    await makeTreeRemovable(root);
    await rm(root, { recursive: true, force: true });
  }
});
