import { expect, test } from "bun:test";
import { ImplementationPublisher } from "../src/flows/implementation-publication";
import type {
  PrDescription,
  PrDescriptionStorage,
} from "../src/flows/implementation-pr-storage";
import { createFakeOctokit } from "./e2e/fake-octokit";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const grant = {
  verb: "implement-pr",
  repositoryId: 1,
  repositoryFullName: "test-owner/test-repo",
  issueNumber: 137,
  triggerCommentId: 101,
  triggerDigest: "a".repeat(64),
  planCommentId: 100,
  planDigest: "b".repeat(64),
  baseBranch: "codex",
  baseSha,
} as const;
const candidate = {
  objects: "/host/sealed",
  headSha,
  baseSha,
  commits: [{ sha: headSha, message: "Change example" }],
  changedPaths: ["example.txt"],
  reviewPaths: [],
  diffBytes: 100,
  diffDigest: "c".repeat(64),
};
const description = {
  prTitle: "Change example",
  prBody:
    "## Motivation\n\nFixes #137\n\n## Changes\n\nChange an example.\n\n## Testing\n\n<details><summary>Proof</summary>Passed</details>",
};

test("publishes a sealed branch once, retains it after PR failure, and recovers with its stored prose", async () => {
  let currentHead: string | undefined;
  let stored: PrDescription | undefined;
  let pushCount = 0;
  const fake = createFakeOctokit({
    issueNumber: 137,
    readBranch: async (branch) => (branch === "codex" ? baseSha : currentHead),
    createPullError: (attempt) =>
      attempt === 1 ? new Error("Injected PR error") : undefined,
  });
  const storage: PrDescriptionStorage = {
    async save(value) {
      stored = value;
      return { artifactId: 1, runId: 20, digest: "a".repeat(64) };
    },
    async load() {
      if (stored === undefined) throw new Error("Missing prose");
      return stored;
    },
  };
  const newRun = () =>
    new ImplementationPublisher({
      octokit: fake.octokit,
      owner: "test-owner",
      repo: "test-repo",
      grant,
      storage,
      async revalidate() {
        return baseSha;
      },
      async push(head) {
        currentHead = head;
        pushCount++;
      },
    });
  const first = newRun();
  expect(await first.start()).toBe("run-agent");
  await first.publishBranch(candidate, description);
  await expect(first.publishPr()).rejects.toMatchObject({
    code: "PR_PUBLICATION_FAILED",
  });
  expect(await first.failedReceipt()).toMatchObject({
    status: "failed",
    commitSha: headSha,
    prNumber: null,
  });
  expect(fake.comments[0]?.body).not.toContain(description.prBody);
  expect(currentHead).toBe(headSha);
  const second = newRun();
  expect(await second.start()).toBe("branch-pushed");
  expect(await second.publishPr()).toMatchObject({
    status: "published",
    commitSha: headSha,
    prNumber: 456,
  });
  const third = newRun();
  expect(await third.start()).toBe("published");
  expect(await third.publishPr()).toMatchObject({
    status: "published",
    prNumber: 456,
  });
  expect(fake.comments).toHaveLength(1);
  expect(fake.pullRequests).toHaveLength(1);
  expect(pushCount).toBe(1);
});

test("no-change leaves publication fields empty and fails closed on a conflicting remote ref", async () => {
  let remoteHead: string | undefined;
  const fake = createFakeOctokit({
    issueNumber: 137,
    readBranch: async () => remoteHead,
  });
  const publisher = new ImplementationPublisher({
    octokit: fake.octokit,
    owner: "test-owner",
    repo: "test-repo",
    grant: { ...grant, verb: "implement" },
    async revalidate() {
      return baseSha;
    },
    async push() {
      throw new Error("Unexpected push");
    },
  });
  expect(await publisher.start()).toBe("run-agent");
  expect(
    await publisher.publishBranch(
      { ...candidate, headSha: baseSha, commits: [], changedPaths: [] },
      {},
    ),
  ).toMatchObject({
    status: "no-change",
    commitSha: "",
    branchName: "",
    prNumber: null,
    prUrl: "",
  });
  expect(fake.pullRequests).toHaveLength(0);
  remoteHead = headSha;
  const competing = new ImplementationPublisher({
    octokit: fake.octokit,
    owner: "test-owner",
    repo: "test-repo",
    grant: { ...grant, verb: "implement" },
    async revalidate() {
      return baseSha;
    },
    async push() {
      throw new Error("Unexpected push");
    },
  });
  await expect(competing.start()).rejects.toMatchObject({
    code: "TASK_CONFLICT",
  });
});
