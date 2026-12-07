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
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";

import {
  RESULT_IPC_DIRECTORY_NAME,
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
  RESULT_SOCKET_NAME,
  RESULT_SOCKET_TARGET,
} from "../base-action/src/runtime/result-ipc-contract";
import { createResultIpcLease } from "../src/flows/result-ipc";
import { FlowRunFailure, runFlow } from "../src/flows/run-flow";
import type { RepositorySettings } from "../src/flows/schema";
import {
  attachManagedAgentDiagnostics,
  type ManagedAgentOutcome,
  type ManagedFlowOptions,
} from "../src/managed-agent";
import { selectFailureDiagnostics } from "../src/entrypoints/run";
import type { PrAgentReviewSnapshot } from "../src/github/pr-agent-review";
import { materializePrReviewRepositoryContext } from "../src/github/pr-review-repository-context";
import {
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
} from "../src/mcp/result-broker";
import { commentReplyContract } from "../src/mcp/result-contracts";
import { ResultDraft } from "../src/mcp/result-draft";
import { connectResultStdioBridge } from "../src/mcp/result-stdio-bridge";
import { createMockContext } from "./mockContext";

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

function successfulOutcome(): ManagedAgentOutcome {
  return {
    schemaVersion: 1,
    runId: "result-ipc-run",
    backend: "codebuddy",
    status: "success",
    conclusion: "success",
    phase: "finalize",
    durationMs: 1,
    artifacts: {},
  };
}

async function submitCommentOverSocket(socketPath: string): Promise<void> {
  const socket = createConnection(socketPath);
  await new Promise<void>((resolveConnected, reject) => {
    socket.once("connect", resolveConnected);
    socket.once("error", reject);
  });
  socket.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "submit_result",
        arguments: {
          requestId: "run-flow-result",
          item: { kind: "reply", body: "Validated reply." },
        },
      },
    })}\n`,
  );
  await new Promise<void>((resolveResponse, reject) => {
    let response = "";
    socket.on("data", (chunk) => {
      response += chunk.toString("utf8");
      if (!response.includes("\n")) return;
      const parsed = JSON.parse(response.trim()) as {
        result?: { isError?: boolean };
      };
      if (parsed.result?.isError === true) {
        reject(new Error("result submission was rejected"));
        return;
      }
      resolveResponse();
    });
    socket.once("error", reject);
  });
  socket.end();
}

function flowFixture() {
  const fixture = repository();
  const headSha = commitFiles(fixture.repo, {
    ".agent-ipc": "repository-controlled file\n",
  });
  const tempRoot = join(fixture.root, "run-temp");
  mkdirSync(tempRoot);
  const settings: RepositorySettings = {
    backend: "codebuddy",
    mainModel: null,
    subagentModel: null,
    timeoutSeconds: 30,
    diagnosticMode: "summary",
  };
  const context = createMockContext({
    eventName: "issue_comment",
    eventAction: "created",
    entityNumber: 1,
    isPR: false,
    payload: {
      comment: {
        body: "@agent reply to this issue",
        user: { id: 1, login: "test-actor" },
      },
      issue: { number: 1 },
      repository: { default_branch: "codex" },
    } as never,
  });
  const comments: string[] = [];
  const octokit = {
    issues: {
      createComment: async ({ body }: { body: string }) => {
        comments.push(body);
        return { data: {} };
      },
    },
  };
  return {
    ...fixture,
    headSha,
    tempRoot,
    settings,
    context,
    comments,
    octokit: octokit as never,
  };
}

function expectFixedIpcFlow(flow: ManagedFlowOptions): void {
  const head = flow.mounts.find((mount) => mount.scope === "head");
  const ipc = flow.mounts.find((mount) => mount.scope === RESULT_IPC_SCOPE);
  expect(head).toBeDefined();
  expect(ipc).toEqual({
    scope: RESULT_IPC_SCOPE,
    source: join(flow.taskRoot, RESULT_IPC_DIRECTORY_NAME),
    target: RESULT_IPC_MOUNT_TARGET,
    readOnly: true,
  });
  expect(flow.resultMcp.socketPath).toBe(RESULT_SOCKET_TARGET);
  expect(readFileSync(join(head!.source, ".agent-ipc"), "utf8")).toBe(
    "repository-controlled file\n",
  );
}

test.skipIf(process.platform === "win32")(
  "runFlow starts and cleans IPC after a successful result",
  async () => {
    const fixture = flowFixture();
    let captured: ManagedFlowOptions | undefined;
    const result = await runFlow({
      root: resolve(import.meta.dir, ".."),
      flowId: "comment",
      settings: fixture.settings,
      inputs: {},
      context: fixture.context,
      octokit: fixture.octokit,
      githubToken: "host-token",
      cwd: fixture.repo,
      tempRoot: fixture.tempRoot,
      signal: new AbortController().signal,
      runManaged: async (request) => {
        captured = request.flow;
        if (!captured) throw new Error("flow options were not supplied");
        expectFixedIpcFlow(captured);
        const ipc = captured.mounts.find(
          (mount) => mount.scope === RESULT_IPC_SCOPE,
        )!;
        await submitCommentOverSocket(join(ipc.source, RESULT_SOCKET_NAME));
        return successfulOutcome();
      },
    });

    expect(result.publicationStatus).toBe("published");
    expect(fixture.comments).toEqual(["Validated reply."]);
    expect(captured).toBeDefined();
    expect(existsSync(captured!.taskRoot)).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "runFlow preserves diagnostics after a real flow failure",
  async () => {
    const fixture = flowFixture();
    const directory = join(fixture.root, "agent-diagnostics");
    const summaryFile = join(directory, "summary.md");
    const nativeFile = join(directory, "native.jsonl");
    mkdirSync(directory);
    writeFileSync(join(directory, "host.log"), "managed prepare failed\n");
    writeFileSync(summaryFile, "# Agent diagnostics\n\n- Status: failure\n");
    writeFileSync(nativeFile, '{"type":"error"}\n');
    const diagnostics = { directory, summaryFile, nativeFile };
    let captured: ManagedFlowOptions | undefined;

    const failure: unknown = await runFlow({
      root: resolve(import.meta.dir, ".."),
      flowId: "comment",
      settings: fixture.settings,
      inputs: {},
      context: fixture.context,
      octokit: fixture.octokit,
      githubToken: "host-token",
      cwd: fixture.repo,
      tempRoot: fixture.tempRoot,
      signal: new AbortController().signal,
      runManaged: async (request) => {
        captured = request.flow;
        if (!captured) throw new Error("flow options were not supplied");
        expectFixedIpcFlow(captured);
        throw attachManagedAgentDiagnostics(
          new Error("simulated managed-agent failure"),
          diagnostics,
        );
      },
    }).catch((error) => error);

    expect(failure).toBeInstanceOf(FlowRunFailure);
    expect(selectFailureDiagnostics(failure, undefined)).toEqual(diagnostics);
    expect(existsSync(join(directory, "host.log"))).toBe(true);
    expect(captured).toBeDefined();
    expect(existsSync(captured!.taskRoot)).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "runFlow cleans IPC after cancellation",
  async () => {
    const fixture = flowFixture();
    const controller = new AbortController();
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolveEntered) => {
      enteredResolve = resolveEntered;
    });
    let captured: ManagedFlowOptions | undefined;

    const running = runFlow({
      root: resolve(import.meta.dir, ".."),
      flowId: "comment",
      settings: fixture.settings,
      inputs: {},
      context: fixture.context,
      octokit: fixture.octokit,
      githubToken: "host-token",
      cwd: fixture.repo,
      tempRoot: fixture.tempRoot,
      signal: controller.signal,
      runManaged: async (request) => {
        captured = request.flow;
        if (!captured) throw new Error("flow options were not supplied");
        expectFixedIpcFlow(captured);
        enteredResolve();
        await new Promise<void>((resolveAbort) => {
          request.signal.addEventListener("abort", () => resolveAbort(), {
            once: true,
          });
        });
        request.signal.throwIfAborted();
        return successfulOutcome();
      },
    });

    await entered;
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: "FlowRunFailure" });
    expect(captured).toBeDefined();
    expect(existsSync(captured!.taskRoot)).toBe(false);
  },
);
