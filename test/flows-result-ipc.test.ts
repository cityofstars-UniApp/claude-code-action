import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  RESULT_IPC_DIRECTORY_NAME,
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
  RESULT_SOCKET_NAME,
  RESULT_SOCKET_TARGET,
} from "../base-action/src/runtime/result-ipc-contract";
import { createResultIpcLease } from "../src/flows/result-ipc";
import type { PrAgentReviewSnapshot } from "../src/github/pr-agent-review";
import { materializePrReviewRepositoryContext } from "../src/github/pr-review-repository-context";
import {
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
} from "../src/mcp/result-broker";
import { commentReplyContract } from "../src/mcp/result-contracts";
import { ResultDraft } from "../src/mcp/result-draft";
import { connectResultStdioBridge } from "../src/mcp/result-stdio-bridge";

const roots: string[] = [];

afterEach(async () => {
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
  const root = mkdtempSync(join(tmpdir(), "flow-result-ipc-"));
  roots.push(root);
  const repo = join(root, "repository");
  mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "AGENTS.md"), "review rules\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  return { root, repo, baseSha: git(repo, ["rev-parse", "HEAD"]) };
}

function commitFiles(
  repo: string,
  files: Readonly<Record<string, string>>,
): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "head"]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function snapshot(
  baseSha: string,
  headSha: string,
  changedPath: string,
): PrAgentReviewSnapshot {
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
    diff: "",
    diffBytes: 0,
    files: [
      {
        path: changedPath,
        previousPath: null,
        status: "added",
        patch: null,
        lineRanges: [],
      },
    ],
    lineRanges: {},
    mentionThreadCommentId: null,
    title: "Repository review",
    body: "Review body",
  };
}

function taskFixture() {
  const taskRoot = mkdtempSync(join(tmpdir(), "result-ipc-task-"));
  roots.push(taskRoot);
  const scopeRoot = join(taskRoot, "scopes", "head");
  mkdirSync(scopeRoot, { recursive: true });
  return { taskRoot, scopeRoot };
}

async function materializeHeadEntry(path: string, content: string) {
  const fixture = repository();
  const headSha = commitFiles(fixture.repo, { [path]: content });
  const task = taskFixture();
  const materialized = await materializePrReviewRepositoryContext({
    snapshot: snapshot(fixture.baseSha, headSha, path),
    repositoryCwd: fixture.repo,
    workspaceRoot: task.scopeRoot,
    githubToken: "host-token",
  });
  return { ...fixture, ...task, materialized };
}

describe("result IPC outside untrusted PR snapshots", () => {
  test("a tracked .agent-ipc regular file cannot block socket setup", async () => {
    const fixture = await materializeHeadEntry(
      ".agent-ipc",
      "repository-controlled file\n",
    );
    const lease = await createResultIpcLease(fixture.taskRoot);

    expect(
      readFileSync(join(fixture.materialized.headPath, ".agent-ipc"), "utf8"),
    ).toBe("repository-controlled file\n");
    expect(lease.mount.source).toBe(
      join(fixture.taskRoot, RESULT_IPC_DIRECTORY_NAME),
    );
    expect(lease.hostSocketPath).not.toBe(
      join(fixture.materialized.headPath, ".agent-ipc", RESULT_SOCKET_NAME),
    );
    writeFileSync(lease.hostSocketPath, "host-owned placeholder\n");
    expect(
      readFileSync(join(fixture.materialized.headPath, ".agent-ipc"), "utf8"),
    ).toBe("repository-controlled file\n");

    await lease.close();
    await lease.close();
    expect(existsSync(lease.hostDirectory)).toBe(false);
  });

  test("a tracked .agent-ipc/result.sock file cannot occupy the host socket", async () => {
    const fixture = await materializeHeadEntry(
      `.agent-ipc/${RESULT_SOCKET_NAME}`,
      "repository-controlled socket decoy\n",
    );
    const lease = await createResultIpcLease(fixture.taskRoot);

    expect(
      existsSync(
        join(fixture.materialized.headPath, ".agent-ipc", RESULT_SOCKET_NAME),
      ),
    ).toBe(true);
    expect(lease.hostSocketPath).toBe(
      join(fixture.taskRoot, RESULT_IPC_DIRECTORY_NAME, RESULT_SOCKET_NAME),
    );
    expect(lease.mount).toEqual({
      scope: RESULT_IPC_SCOPE,
      source: join(fixture.taskRoot, RESULT_IPC_DIRECTORY_NAME),
      target: RESULT_IPC_MOUNT_TARGET,
      readOnly: true,
    });

    await lease.close();
  });

  test.skipIf(process.platform === "win32")(
    "a safe .agent-ipc symlink in the PR head cannot redirect the IPC mount",
    async () => {
      const fixture = repository();
      mkdirSync(join(fixture.repo, "agent-controlled"), { recursive: true });
      writeFileSync(
        join(fixture.repo, "agent-controlled", RESULT_SOCKET_NAME),
        "repository-controlled\n",
      );
      writeFileSync(join(fixture.repo, ".agent-ipc.link"), "agent-controlled");
      const blob = git(fixture.repo, ["hash-object", "-w", ".agent-ipc.link"]);
      rmSync(join(fixture.repo, ".agent-ipc.link"));
      git(fixture.repo, ["add", "agent-controlled"]);
      git(fixture.repo, [
        "update-index",
        "--add",
        "--cacheinfo",
        `120000,${blob},.agent-ipc`,
      ]);
      git(fixture.repo, ["commit", "-qm", "safe symlink"]);
      const headSha = git(fixture.repo, ["rev-parse", "HEAD"]);
      const task = taskFixture();
      const materialized = await materializePrReviewRepositoryContext({
        snapshot: snapshot(fixture.baseSha, headSha, ".agent-ipc"),
        repositoryCwd: fixture.repo,
        workspaceRoot: task.scopeRoot,
        githubToken: "host-token",
      });
      const lease = await createResultIpcLease(task.taskRoot);

      const linkPath = join(materialized.headPath, ".agent-ipc");
      const decoyPath = join(materialized.headPath, "agent-controlled");
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(realpathSync(linkPath)).toBe(realpathSync(decoyPath));
      expect(lstatSync(decoyPath).isDirectory()).toBe(true);
      expect(existsSync(join(linkPath, RESULT_SOCKET_NAME))).toBe(true);
      expect(lease.mount.source).toBe(
        join(task.taskRoot, RESULT_IPC_DIRECTORY_NAME),
      );
      expect(lease.mount.source).not.toBe(
        join(materialized.headPath, ".agent-ipc"),
      );

      await lease.close();
    },
  );
});

test.skipIf(process.platform === "win32")(
  "broker, bridge, and sandbox mount share the fixed IPC target",
  async () => {
    const { taskRoot } = taskFixture();
    const lease = await createResultIpcLease(taskRoot);
    const draft = new ResultDraft({
      contract: commentReplyContract,
      itemContext: undefined,
      resultContext: undefined,
    });
    const broker = new ResultUnixSocketBroker({
      socketPath: lease.hostSocketPath,
      handler: new ResultJsonRpcHandler(draft),
    });

    expect(lease.sandboxSocketPath).toBe(RESULT_SOCKET_TARGET);
    expect(lease.mount.target).toBe(RESULT_IPC_MOUNT_TARGET);
    expect(lease.hostSocketPath).toBe(
      join(lease.mount.source, RESULT_SOCKET_NAME),
    );
    await broker.start();
    broker.openTrustedConnectionWindow("ipc-path-test");
    const bridge = await connectResultStdioBridge({
      socketPath: lease.hostSocketPath,
      input: new PassThrough(),
      output: new PassThrough(),
    });
    bridge.disconnect();
    expect(await broker.waitForIdle()).toBe(true);
    await broker.close();
    await lease.close();
    await lease.close();
    expect(existsSync(lease.hostDirectory)).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "success, failure, and cancellation cleanup are idempotent",
  async () => {
    for (const scenario of ["success", "failure", "cancelled"] as const) {
      const { taskRoot } = taskFixture();
      const lease = await createResultIpcLease(taskRoot);
      const broker = new ResultUnixSocketBroker({
        socketPath: lease.hostSocketPath,
        handler: new ResultJsonRpcHandler(
          new ResultDraft({
            contract: commentReplyContract,
            itemContext: undefined,
            resultContext: undefined,
          }),
        ),
      });
      const controller = new AbortController();
      const simulatedFailure = new Error("simulated failure");
      const simulatedCancellation = new Error("simulated cancellation");

      try {
        // Startup failures must fail the test rather than being mistaken for
        // an expected cleanup scenario.
        await broker.start();
        expect(lstatSync(lease.hostSocketPath).isSocket()).toBe(true);

        if (scenario === "failure") {
          let caught: unknown;
          try {
            throw simulatedFailure;
          } catch (error) {
            caught = error;
          }
          expect(caught).toBe(simulatedFailure);
        }
        if (scenario === "cancelled") {
          controller.abort(simulatedCancellation);
          let caught: unknown;
          try {
            controller.signal.throwIfAborted();
          } catch (error) {
            caught = error;
          }
          expect(caught).toBe(simulatedCancellation);
        }
      } finally {
        await broker.close();
        await lease.close();
        await lease.close();
      }

      expect(existsSync(lease.hostDirectory)).toBe(false);
      expect(existsSync(lease.hostSocketPath)).toBe(false);
    }
  },
);
