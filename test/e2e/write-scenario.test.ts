import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureGit } from "./git-fixture";
import { makeTreeRemovable } from "./tree-cleanup";
import { exerciseWriteScenario, type WriteScenario } from "./write-scenario";

const scenario = {
  flow: "implement-pr",
  issueNumber: 137,
  triggerCommentId: 101,
  planCommentId: 100,
  baseBranch: "codex",
  writePolicy: "issue-draft-pr@1",
  files: [{ path: "example.txt", content: "before\n" }],
} as const;
const repo = { owner: "test-owner", repo: "test-repo" };

test("write harness checks real remote state across separate invocations", async () => {
  const root = await mkdtemp(join(tmpdir(), "write-scenario-retry-"));
  try {
    const attempts: WriteScenario["attempts"] = [
      {
        outputs: { publication_status: "failed" },
        remoteBranch: "matches-output",
        trackingCount: 1,
        pullRequestCount: 0,
        githubWrites: ["issues.createComment", "pulls.create"],
      },
      {
        outputs: { publication_status: "published", pr_number: "456" },
        remoteBranch: "retained",
        trackingCount: 1,
        pullRequestCount: 1,
        githubWrites: ["pulls.create", "issues.updateComment"],
      },
    ];
    let trackingId = 0;
    const failures = await exerciseWriteScenario(
      root,
      { ...scenario, failFirstPullRequest: true, attempts },
      async ({
        number,
        root: temp,
        inputs,
        githubOutput,
        github,
        git,
        branch,
      }) => {
        expect(inputs.INPUT_FLOW_ID).toBe("implement-pr");
        expect(inputs.INPUT_WRITE_POLICY).toBe("issue-draft-pr@1");
        expect(inputs.INPUT_BASE_BRANCH).toBe("codex");
        const plan = await github.octokit.issues.getComment({
          ...repo,
          comment_id: 100,
        });
        expect(plan.data.body).toContain("agent-issue-reply");
        const pull = {
          ...repo,
          base: git.baseBranch,
          head: branch,
          title: "Fixture change",
          body: "Fixes #137",
          draft: true,
        };
        if (number === 1) {
          const workspace = join(temp, "workspace");
          await git.checkout(workspace, branch);
          await writeFile(join(workspace, "example.txt"), "changed\n");
          await fixtureGit(workspace, "add", "example.txt");
          await fixtureGit(workspace, "commit", "-m", "Change example");
          await fixtureGit(
            workspace,
            "push",
            "--no-force",
            git.remote,
            `HEAD:refs/heads/${branch}`,
          );
          trackingId = (
            await github.octokit.issues.createComment({
              ...repo,
              issue_number: 137,
              body: "running",
            })
          ).data.id;
          await expect(github.octokit.pulls.create(pull)).rejects.toThrow(
            "Injected draft PR failure",
          );
          await writeFile(
            githubOutput,
            `publication_status=failed\nbranch_name=${branch}\ncommit_sha=${await git.readBranch(branch)}\n`,
          );
          return;
        }
        expect(await git.readBranch(branch)).toBeDefined();
        const created = await github.octokit.pulls.create(pull);
        await github.octokit.issues.updateComment({
          ...repo,
          comment_id: trackingId,
          body: "published",
        });
        await writeFile(
          githubOutput,
          `publication_status=published\npr_number=${created.data.number}\npr_url=${created.data.html_url}\n`,
        );
      },
    );
    expect(failures).toEqual([]);
  } finally {
    await makeTreeRemovable(root);
    await rm(root, { recursive: true, force: true });
  }
});

test("write harness requires empty no-change outputs and detects unexpectedly missing values", async () => {
  const root = await mkdtemp(join(tmpdir(), "write-scenario-empty-"));
  try {
    const outputs = {
      publication_status: "no-change",
      branch_name: "",
      commit_sha: "",
      pr_number: "",
      pr_url: "",
    };
    const expectation = {
      outputs,
      remoteBranch: "absent",
      trackingCount: 0,
      pullRequestCount: 0,
      githubWrites: [],
    } as const;
    const failures = await exerciseWriteScenario(
      root,
      {
        ...scenario,
        flow: "implement",
        writePolicy: "issue-branch@1",
        attempts: [expectation, expectation],
      },
      async ({ number, githubOutput }) => {
        const lines = Object.entries(outputs)
          .filter(([key]) => number === 1 || key !== "commit_sha")
          .map(([key, value]) => `${key}=${value}\n`);
        await writeFile(githubOutput, lines.join(""));
      },
    );
    expect(failures).toEqual([
      "attempt 2: unexpected GitHub output commit_sha",
    ]);
  } finally {
    await makeTreeRemovable(root);
    await rm(root, { recursive: true, force: true });
  }
});
