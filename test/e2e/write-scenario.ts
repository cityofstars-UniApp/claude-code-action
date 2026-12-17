import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  GITHUB_ACTIONS_BOT_ID,
  GITHUB_ACTIONS_BOT_LOGIN,
} from "../../src/github/constants";
import type { GitHubContextSource } from "../../src/github/context";
import {
  createFakeOctokit,
  type FakeIssueComment,
  type FakeOctokit,
} from "./fake-octokit";
import { fixtureGit, prepareLocalGitFixture } from "./git-fixture";
import { parseGitHubOutput } from "./github-output";
import type { ScenarioFile } from "./scenario";

export type WriteScenarioFlow = "implement" | "implement-pr";
type WritePolicy = "" | "issue-branch@1" | "issue-draft-pr@1";

export interface WriteScenario {
  readonly flow: WriteScenarioFlow;
  readonly issueNumber: number;
  readonly triggerCommentId: number;
  readonly planCommentId: number;
  readonly baseBranch: string;
  readonly writePolicy: WritePolicy;
  readonly files: readonly ScenarioFile[];
  readonly failFirstPullRequest?: boolean;
  readonly preexistingBranch?: boolean;
  readonly issueBody?: string;
  readonly repositoryFork?: boolean;
  readonly attempts: readonly WriteScenarioExpectation[];
}

interface WriteScenarioExpectation {
  readonly outputs: Readonly<Record<string, string>>;
  readonly remoteBranch: "absent" | "matches-output" | "retained";
  readonly trackingCount: number;
  readonly pullRequestCount: number;
  readonly githubWrites?: readonly string[];
}

type GitFixture = Awaited<ReturnType<typeof prepareLocalGitFixture>>;

export interface WriteScenarioAttempt {
  readonly github: FakeOctokit;
  readonly git: GitFixture;
  readonly branch: string;
  readonly number: number;
  readonly root: string;
  readonly githubOutput: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly context: GitHubContextSource;
}

const repository = "test-owner/test-repo";
const mutationMethods = new Set([
  "issues.createComment",
  "issues.updateComment",
  "pulls.create",
  "pulls.createReview",
]);

function initialComments(
  scenario: WriteScenario,
): readonly [FakeIssueComment, FakeIssueComment] {
  const plannedAt = "2026-01-02T03:04:05Z";
  const requestedAt = "2026-01-02T03:05:06Z";
  return [
    {
      id: scenario.planCommentId,
      issueNumber: scenario.issueNumber,
      created_at: plannedAt,
      updated_at: plannedAt,
      body: `Local plan\n\n<!-- agent-issue-reply v=1 repository=1 issue=${scenario.issueNumber} trigger=issue-comment:1 run=2 -->`,
      user: {
        id: GITHUB_ACTIONS_BOT_ID,
        login: GITHUB_ACTIONS_BOT_LOGIN,
        type: "Bot",
      },
    },
    {
      id: scenario.triggerCommentId,
      issueNumber: scenario.issueNumber,
      created_at: requestedAt,
      updated_at: requestedAt,
      body: `@agent ${scenario.flow} plan=${scenario.planCommentId}`,
      user: { id: 147187107, login: "test-owner", type: "User" },
    },
  ];
}

/** Invoke the actual Action with a fresh attempt directory and shared remote/API state. */
export async function exerciseWriteScenario(
  root: string,
  scenario: WriteScenario,
  invoke: (attempt: WriteScenarioAttempt) => Promise<void>,
): Promise<readonly string[]> {
  const git = await prepareLocalGitFixture({
    root,
    baseBranch: scenario.baseBranch,
    files: scenario.files,
  });
  const issueComments = initialComments(scenario);
  const [, trigger] = issueComments;
  const branch = `agent/issue-${scenario.issueNumber}-c${scenario.triggerCommentId}`;
  if (scenario.preexistingBranch) {
    const workspace = join(root, "preexisting-task");
    await git.checkout(workspace, branch);
    await fixtureGit(
      workspace,
      "commit",
      "--allow-empty",
      "-m",
      "Preexisting task branch",
    );
    await fixtureGit(
      workspace,
      "push",
      "--no-force",
      git.remote,
      `HEAD:refs/heads/${branch}`,
    );
  }
  const github = createFakeOctokit({
    repositoryFullName: repository,
    issueNumber: scenario.issueNumber,
    issueComments,
    defaultBranch: git.baseBranch,
    body: scenario.issueBody,
    readBranch: git.readBranch,
    ...(scenario.failFirstPullRequest === true
      ? {
          createPullError: (attempt: number) =>
            attempt === 1
              ? Object.assign(new Error("Injected draft PR failure"), {
                  status: 403,
                })
              : undefined,
        }
      : {}),
  });
  const inputs = Object.freeze({
    INPUT_AGENT_BACKEND: "fake",
    INPUT_MODEL: "fake/local",
    INPUT_FLOW_ID: scenario.flow,
    INPUT_WRITE_POLICY: scenario.writePolicy,
    INPUT_BASE_BRANCH: scenario.baseBranch,
  });
  const failures: string[] = [];
  const payload = {
    action: "created",
    comment: trigger,
    sender: trigger.user,
    issue: { number: scenario.issueNumber, state: "open" },
    repository: {
      id: 1,
      full_name: repository,
      fork: scenario.repositoryFork === true,
      default_branch: scenario.baseBranch,
    },
  };
  for (const [index, expected] of scenario.attempts.entries()) {
    const number = index + 1;
    const attemptRoot = join(root, `attempt-${number}`);
    await mkdir(attemptRoot, { mode: 0o700 });
    const githubOutput = join(attemptRoot, "github-output.txt");
    await writeFile(githubOutput, "", { mode: 0o600 });
    const existingCommit = await git.readBranch(branch);
    const firstCall = github.calls.length;
    await invoke({
      github,
      git,
      branch,
      number,
      root: attemptRoot,
      githubOutput,
      inputs,
      context: {
        eventName: "issue_comment",
        env: { GITHUB_RUN_ID: String(1000 + number) },
        actor: trigger.user.login,
        repo: { owner: "test-owner", repo: "test-repo" },
        payload,
      },
    });
    const actual = parseGitHubOutput(await readFile(githubOutput, "utf8"));
    const mismatches: string[] = [];
    for (const [key, value] of Object.entries(expected.outputs)) {
      if (actual[key] !== value)
        mismatches.push(`unexpected GitHub output ${key}`);
    }
    const remoteCommit = await git.readBranch(branch);
    if (expected.remoteBranch === "absent") {
      if (remoteCommit !== undefined) mismatches.push("task branch exists");
    } else if (expected.remoteBranch === "retained") {
      if (remoteCommit === undefined || remoteCommit !== existingCommit)
        mismatches.push("task branch did not retain its commit");
    } else if (
      remoteCommit === undefined ||
      remoteCommit !== actual.commit_sha ||
      actual.branch_name !== branch ||
      remoteCommit === git.baseSha
    ) {
      mismatches.push("remote task branch does not match the Action outputs");
    }
    if (github.comments.length !== expected.trackingCount)
      mismatches.push("unexpected tracking comment count");
    if (github.pullRequests.length !== expected.pullRequestCount)
      mismatches.push("unexpected draft PR count");
    if (expected.pullRequestCount === 1) {
      const pr = github.pullRequests[0];
      if (
        pr === undefined ||
        !pr.draft ||
        pr.base.ref !== git.baseBranch ||
        pr.head.ref !== branch ||
        pr.head.sha !== remoteCommit ||
        actual.pr_number !== String(pr.number) ||
        actual.pr_url !== pr.html_url
      ) {
        mismatches.push(
          "draft PR does not match its remote refs or Action outputs",
        );
      }
    }
    if (expected.githubWrites !== undefined) {
      const writes = github.calls
        .slice(firstCall)
        .filter((call) => mutationMethods.has(call.method))
        .map((call) => call.method);
      if (JSON.stringify(writes) !== JSON.stringify(expected.githubWrites))
        mismatches.push(`unexpected GitHub writes: ${writes.join(", ")}`);
    }
    failures.push(
      ...mismatches.map((failure) => `attempt ${number}: ${failure}`),
    );
  }
  return failures;
}
