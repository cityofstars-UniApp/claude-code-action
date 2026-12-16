import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { probeIsolatedCli } from "../../base-action/src/runtime/isolated-cli";
import { createResultIpcLease } from "../../src/flows/result-ipc";
import { runManagedAgent } from "../../src/managed-agent";
import {
  allowTrustedMainResultCaller,
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
} from "../../src/mcp/result-broker";
import { commentReplyContract } from "../../src/mcp/result-contracts";
import { ResultDraft } from "../../src/mcp/result-draft";
import { createFakeOctokit } from "./fake-octokit";
import { fixtureGit, prepareLocalGitFixture } from "./git-fixture";
import { makeTreeRemovable } from "./tree-cleanup";

const isolationAvailable =
  process.platform === "linux" &&
  (await probeIsolatedCli().then(
    () => true,
    () => false,
  ));

test.skipIf(!isolationAvailable && process.env.REQUIRE_LINUX_ISOLATION !== "1")(
  "writable Git fixture runs the Fake CLI inside Bubblewrap and retains Git state across publication attempts",
  async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "e2e-write-"));
    try {
      const taskRoot = join(root, "task");
      const context = join(taskRoot, "context");
      const workspace = join(taskRoot, "worktree");
      const branch = "agent/issue-137-c101";
      await mkdir(context, { recursive: true });
      await writeFile(join(context, "plan.md"), "Local plan\n");
      const fixture = await prepareLocalGitFixture({
        root,
        baseBranch: "codex",
        files: [{ path: "example.txt", content: "before\n" }],
      });
      await fixture.checkout(workspace, branch);
      const lease = await createResultIpcLease(taskRoot);
      const draft = new ResultDraft({
        contract: commentReplyContract,
        itemContext: undefined,
        resultContext: undefined,
      });
      const broker = new ResultUnixSocketBroker({
        socketPath: lease.hostSocketPath,
        handler: new ResultJsonRpcHandler(draft, {
          authorize: allowTrustedMainResultCaller,
        }),
      });
      try {
        await broker.start();
        broker.openTrustedConnectionWindow("write-foundation");
        const outcome = await runManagedAgent({
          backend: "fake",
          profile: "workspace-write",
          inputs: { INPUT_MODEL: "fake/local" },
          cwd: resolve(import.meta.dir, "../.."),
          stageId: "implement",
          tempRoot: root,
          prompt: await readFile(
            join(import.meta.dir, "prompts/write-foundation/implement.txt"),
            "utf8",
          ),
          signal: AbortSignal.timeout(20_000),
          flow: {
            taskRoot,
            workingDirectory: "/agent/workspace",
            runtimeRoot: join(taskRoot, "managed"),
            mounts: [
              {
                scope: "worktree",
                source: workspace,
                target: "/agent/workspace",
                readOnly: false,
              },
              {
                scope: "context",
                source: context,
                target: "/agent/context",
                readOnly: true,
              },
              lease.mount,
            ],
            nativeTools: [],
            workspaceTools: ["Read"],
            homeFiles: [],
            reuseRuntime: false,
            retainRuntime: false,
            enableSubagents: false,
            enableSkills: false,
            shellEnabled: true,
            applyPatchEnabled: true,
            resultMcp: {
              serverId: "result",
              socketPath: lease.sandboxSocketPath,
            },
          },
        });
        expect(outcome).toMatchObject({ status: "success" });
        expect((await draft.finalize()).value.reply.body).toBe(
          "Writable fixture completed",
        );
      } finally {
        await broker.close();
        await lease.close();
      }
      expect(await readFile(join(context, "plan.md"), "utf8")).toBe(
        "Local plan\n",
      );
      expect(await fixtureGit(workspace, "status", "--porcelain")).toBe("");
      expect(await fixtureGit(workspace, "rev-parse", "HEAD^")).toBe(
        fixture.baseSha,
      );
      const head = await fixtureGit(workspace, "rev-parse", "HEAD");
      expect(await fixture.readBranch(branch)).toBeUndefined();
      await fixtureGit(
        workspace,
        "push",
        "--no-force",
        fixture.remote,
        `HEAD:refs/heads/${branch}`,
      );
      expect(await fixture.readBranch(branch)).toBe(head);

      const fake = createFakeOctokit({
        issueNumber: 137,
        readBranch: fixture.readBranch,
        createPullError: (attempt) =>
          attempt === 1 ? new Error("Injected PR failure") : undefined,
      });
      const repo = { owner: "test-owner", repo: "test-repo" };
      const tracking = await fake.octokit.issues.createComment({
        ...repo,
        issue_number: 137,
        body: "running",
      });
      const pull = {
        ...repo,
        draft: true,
        title: "Fixture change",
        body: "Fixes #137",
        base: fixture.baseBranch,
        head: branch,
      };
      await expect(fake.octokit.pulls.create(pull)).rejects.toThrow(
        "Injected PR failure",
      );
      expect(await fixture.readBranch(branch)).toBe(head);
      expect((await fake.octokit.pulls.create(pull)).data).toMatchObject({
        draft: true,
        head: { sha: head },
      });
      expect(
        (
          await fake.octokit.pulls.list({
            ...repo,
            head: `test-owner:${branch}`,
            state: "open",
          })
        ).data,
      ).toHaveLength(1);
      await fake.octokit.issues.updateComment({
        ...repo,
        comment_id: tracking.data.id,
        body: "published",
      });
      expect(
        (await fake.octokit.issues.listComments({ ...repo, issue_number: 137 }))
          .data,
      ).toMatchObject([{ id: tracking.data.id, body: "published" }]);
      await symlink(context, join(workspace, "context-link"));
      const contextMode = (await stat(context)).mode;
      await makeTreeRemovable(workspace);
      expect((await stat(context)).mode).toBe(contextMode);
    } finally {
      await makeTreeRemovable(root);
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
