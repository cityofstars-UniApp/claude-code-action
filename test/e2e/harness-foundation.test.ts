import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockPullRequestOpenedContext } from "../mockContext";
import { assertLocalScenario } from "./assertions";
import { createFakeOctokit } from "./fake-octokit";
import { parseGitHubOutput } from "./github-output";
import { defineLocalScenario } from "./scenario";
import { prepareLocalSnapshot } from "./snapshot-fixture";
import { makeTreeRemovable } from "./tree-cleanup";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await makeTreeRemovable(root);
    await rm(root, { recursive: true, force: true });
  }
});

describe("local scenario foundation", () => {
  test("parses GitHub Action outputs, including blank and overwritten values", () => {
    expect(
      parseGitHubOutput(
        "publication_status=running\r\npublication_status<<end\r\nno-change\r\nend\r\n" +
          "commit_sha=\r\nbranch_name=\r\npr_number=\r\npr_url=\r\n",
      ),
    ).toEqual({
      publication_status: "no-change",
      commit_sha: "",
      branch_name: "",
      pr_number: "",
      pr_url: "",
    });
    expect(() => parseGitHubOutput("pr_url<<end\nmissing\n")).toThrow(
      "Missing GitHub output delimiter",
    );
  });
  test("output assertions distinguish missing fields from empty fields", () => {
    const scenario = defineLocalScenario({
      flow: "comment",
      case: "missing-output",
      context: mockPullRequestOpenedContext,
      headFiles: [],
      expect: { runStatus: "failed", outputs: { branch_name: "" } },
    });
    const fakeGitHub = createFakeOctokit();
    expect(
      assertLocalScenario({ scenario, result: null, fakeGitHub, outputs: {} })
        .ok,
    ).toBe(false);
    expect(
      assertLocalScenario({
        scenario,
        result: null,
        fakeGitHub,
        outputs: { branch_name: "" },
      }).ok,
    ).toBe(true);
  });

  test("validates scenario paths and case names", () => {
    expect(
      defineLocalScenario({
        flow: "comment",
        case: "success",
        context: mockPullRequestOpenedContext,
        headFiles: [{ path: "src/example.ts", content: "example\n" }],
        expect: { runStatus: "succeeded", commentCount: 1 },
      }).case,
    ).toBe("success");
    expect(() =>
      defineLocalScenario({
        flow: "comment",
        case: "Bad Case",
        context: mockPullRequestOpenedContext,
        headFiles: [],
        expect: { runStatus: "succeeded" },
      }),
    ).toThrow("case must match");
    expect(() =>
      defineLocalScenario({
        flow: "comment",
        case: "success",
        context: mockPullRequestOpenedContext,
        headFiles: [{ path: "../escape.ts", content: "" }],
        expect: { runStatus: "succeeded" },
      }),
    ).toThrow("repository-relative");
  });

  test("builds read-only comment and review snapshots", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-e2e-snapshot-"));
    roots.push(root);
    const scenario = defineLocalScenario({
      flow: "pr-review",
      case: "one-finding",
      context: mockPullRequestOpenedContext,
      headFiles: [{ path: "src/example.ts", content: "example\n" }],
      baseFiles: [],
      diff: "diff --git a/src/example.ts b/src/example.ts\n",
      reviewFiles: [
        {
          path: "src/example.ts",
          status: "added",
          patch: "+example",
          lineRanges: [{ start: 1, end: 1 }],
        },
      ],
      expect: { runStatus: "succeeded", publicationStatus: "published" },
    });
    const snapshot = await prepareLocalSnapshot({ root, scenario });
    expect(snapshot.reviewSnapshot?.files[0]?.path).toBe("src/example.ts");
    expect(
      await readFile(
        join(snapshot.snapshot.headPath, "src/example.ts"),
        "utf8",
      ),
    ).toBe("example\n");
  });

  test("scenario assertions reject missing tool event evidence", () => {
    const scenario = defineLocalScenario({
      flow: "comment",
      case: "missing-tool-events",
      context: mockPullRequestOpenedContext,
      headFiles: [{ path: "src/example.ts", content: "example\n" }],
      expect: {
        runStatus: "succeeded",
        toolFailureCount: 0,
      },
    });
    const assertion = assertLocalScenario({
      scenario,
      result: null,
      fakeGitHub: createFakeOctokit(),
      events: [],
    });
    expect(assertion.ok).toBe(false);
    expect(assertion.failures).toContain("tool event evidence is missing");
  });
  test("makeTreeRemovable unlocks read-only snapshot directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-e2e-readonly-"));
    roots.push(root);
    const directory = join(root, "snapshot");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, "file.txt"), "fixture\n", { mode: 0o600 });
    await chmod(join(directory, "file.txt"), 0o400);
    await chmod(directory, 0o500);
    await makeTreeRemovable(root);
    await rm(root, { recursive: true, force: true });
    await expect(stat(root)).rejects.toThrow();
  });
  test("scenario assertions reject hidden workspace tool failures", () => {
    const scenario = defineLocalScenario({
      flow: "comment",
      case: "tool-failure",
      context: mockPullRequestOpenedContext,
      headFiles: [{ path: "src/example.ts", content: "example\n" }],
      expect: {
        runStatus: "succeeded",
        toolFailureCount: 0,
      },
    });
    const assertion = assertLocalScenario({
      scenario,
      result: null,
      fakeGitHub: createFakeOctokit(),
      events: [
        {
          kind: "tool.finished",
          data: { status: "failure", tool: "Read" },
        },
      ],
    });
    expect(assertion.ok).toBe(false);
    expect(assertion.failures).toContain(
      "tool failure count expected 0, received 1",
    );
  });
  test("Fake Octokit can advance the head before publication", async () => {
    const changedHead = "c".repeat(40);
    const fake = createFakeOctokit({
      pullRequestNumber: 17,
      headShaChange: {
        method: "pulls.listReviews",
        headSha: changedHead,
      },
    });
    const before = await fake.octokit.pulls.get({
      owner: "o",
      repo: "r",
      pull_number: 17,
    });
    await fake.octokit.pulls.listReviews({
      owner: "o",
      repo: "r",
      pull_number: 17,
    });
    const after = await fake.octokit.pulls.get({
      owner: "o",
      repo: "r",
      pull_number: 17,
    });
    expect(before.data.head.sha).toBe("a".repeat(40));
    expect(after.data.head.sha).toBe(changedHead);
  });
  test("Fake Octokit records review and comment writes", async () => {
    const fake = createFakeOctokit({ pullRequestNumber: 17 });
    await fake.octokit.pulls.get({ owner: "o", repo: "r", pull_number: 17 });
    const review = await fake.octokit.pulls.createReview({
      owner: "o",
      repo: "r",
      pull_number: 17,
      commit_id: "a".repeat(40),
      event: "COMMENT",
      body: "summary",
      comments: [],
    });
    await fake.octokit.issues.createComment({
      owner: "o",
      repo: "r",
      issue_number: 17,
      body: "reply",
    });
    expect(review.data.state).toBe("COMMENT");
    expect(fake.reviews).toHaveLength(1);
    expect(fake.comments[0]?.body).toBe("reply");
    expect(fake.calls.map((call) => call.method)).toEqual([
      "pulls.get",
      "pulls.createReview",
      "issues.createComment",
    ]);
  });
});
