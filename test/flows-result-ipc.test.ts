import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";

import {
  RESULT_IPC_DIRECTORY_NAME,
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
  RESULT_SOCKET_NAME,
  RESULT_SOCKET_TARGET,
} from "../base-action/src/runtime/result-ipc-contract";
import {
  probeIsolatedCli,
  spawnIsolatedCli,
  type IsolatedCliProcess,
} from "../base-action/src/runtime/isolated-cli";
import { resolveMountPlan } from "../base-action/src/runtime/mount-plan";
import { createResultIpcLease } from "../src/flows/result-ipc";
import { FlowRunFailure, runFlow } from "../src/flows/run-flow";
import type { RepositorySettings } from "../src/flows/schema";
import {
  attachManagedAgentDiagnostics,
  type ManagedAgentOutcome,
  type ManagedFlowOptions,
} from "../src/managed-agent";
import type { PrAgentReviewSnapshot } from "../src/github/pr-agent-review";
import { materializePrReviewRepositoryContext } from "../src/github/pr-review-repository-context";
import {
  ResultJsonRpcHandler,
  ResultUnixSocketBroker,
  SUBMIT_RESULT_TOOL_NAME,
} from "../src/mcp/result-broker";
import { commentReplyContract } from "../src/mcp/result-contracts";
import { ResultDraft } from "../src/mcp/result-draft";
import { connectResultStdioBridge } from "../src/mcp/result-stdio-bridge";
import { linuxIsolationRequired } from "./linux-isolation";
import { createMockContext } from "./mockContext";

const roots: string[] = [];
const children = new Set<IsolatedCliProcess>();
const sockets = new Set<Socket>();
const isolationRequired = linuxIsolationRequired();
const isolationAvailable =
  process.platform === "linux"
    ? await probeIsolatedCli().then(
        () => true,
        () => false,
      )
    : false;

afterEach(async () => {
  for (const child of children) {
    await child.terminate().catch(() => {});
  }
  children.clear();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

class StreamCapture {
  #output = "";

  constructor(stream: NodeJS.ReadableStream) {
    stream.on("data", (chunk: Buffer | string) => {
      this.#output += chunk.toString();
    });
  }

  get text(): string {
    return this.#output;
  }
}
function assertIsolationAvailable(): void {
  if (isolationAvailable) return;
  throw new Error(
    "Linux bwrap isolation is required but probeIsolatedCli() failed",
  );
}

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

function successfulOutcome(
  runId = "result-ipc-run",
  session?: NonNullable<ManagedAgentOutcome["session"]>,
): ManagedAgentOutcome {
  return {
    schemaVersion: 1,
    runId,
    backend: "codebuddy",
    status: "success",
    conclusion: "success",
    phase: "finalize",
    durationMs: 1,
    ...(session === undefined ? {} : { session }),
    artifacts: {},
  };
}

interface SandboxResultClient {
  readonly child: IsolatedCliProcess;
  readonly stdout: StreamCapture;
  readonly stderr: StreamCapture;
}

const RESULT_CLIENT_SOURCE = String.raw`#!/usr/bin/env python3
import json
import os
import socket
import sys

socket_path = sys.argv[1]
mode = sys.argv[2]
expected_tool = sys.argv[3]

if os.getcwd() != "/agent/workspace":
    raise SystemExit("unexpected sandbox cwd: " + os.getcwd())
if not os.path.isfile("/agent/workspace/AGENTS.md"):
    raise SystemExit("head mount is missing AGENTS.md")
if os.path.exists("/agent/base") or os.path.exists("/agent/review"):
    raise SystemExit("unspecified scope was mounted")
if "GITHUB_TOKEN" in os.environ:
    raise SystemExit("ambient GitHub token reached the sandbox")

def request(sock, message):
    sock.sendall((json.dumps(message, separators=(",", ":")) + "\n").encode())
    data = b""
    while b"\n" not in data:
        chunk = sock.recv(65536)
        if not chunk:
            raise SystemExit("result socket closed before a response")
        data += chunk
    line, remainder = data.split(b"\n", 1)
    if remainder:
        raise SystemExit("unexpected extra result response data")
    return json.loads(line.decode())

sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.settimeout(5)
sock.connect(socket_path)
try:
    if mode == "list":
        response = request(sock, {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
        })
        tools = response.get("result", {}).get("tools", [])
        names = [tool.get("name") for tool in tools]
        if expected_tool not in names:
            raise SystemExit("result tool was not advertised: " + repr(names))
        print("LIST_OK", flush=True)
    elif mode == "submit":
        response = request(sock, {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": expected_tool,
                "arguments": {
                    "requestId": "run-flow-resume-result",
                    "item": {"kind": "reply", "body": "Validated reply."},
                },
            },
        })
        result = response.get("result", {})
        if result.get("isError"):
            raise SystemExit("result submission was rejected: " + json.dumps(result))
        print("SUBMITTED", flush=True)
    else:
        raise SystemExit("unknown result client mode: " + mode)
finally:
    sock.close()
`;

function startSandboxResultClient(
  flow: ManagedFlowOptions,
  mode: "list" | "submit",
): SandboxResultClient {
  const ipcMount = flow.mounts.find(
    (mount) => mount.scope === RESULT_IPC_SCOPE,
  );
  if (ipcMount === undefined) {
    throw new Error("result IPC mount was not supplied");
  }
  const hostSocketPath = join(ipcMount.source, RESULT_SOCKET_NAME);
  expect(Buffer.byteLength(hostSocketPath, "utf8")).toBeLessThanOrEqual(107);
  expect(flow.workingDirectory).toBe("/agent/workspace");
  expect(flow.resultMcp.socketPath).toBe(RESULT_SOCKET_TARGET);

  const mountPlan = resolveMountPlan({
    taskRoot: flow.taskRoot,
    mounts: flow.mounts,
    cwdTarget: flow.workingDirectory,
  });
  expect(
    mountPlan.mounts.map(({ scope, target, readOnly }) => ({
      scope,
      target,
      readOnly,
    })),
  ).toEqual([
    { scope: "head", target: "/agent/workspace", readOnly: true },
    {
      scope: RESULT_IPC_SCOPE,
      target: RESULT_IPC_MOUNT_TARGET,
      readOnly: true,
    },
  ]);

  const home = join(flow.taskRoot, "fake-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(flow.runtimeRoot, { recursive: true, mode: 0o700 });
  const command = join(flow.runtimeRoot, "result-client.py");
  writeFileSync(command, RESULT_CLIENT_SOURCE, { mode: 0o700 });
  chmodSync(command, 0o700);

  const child = spawnIsolatedCli({
    taskRoot: flow.taskRoot,
    mounts: flow.mounts,
    cwdTarget: flow.workingDirectory,
    home,
    runtimeDir: flow.runtimeRoot,
    command,
    args: [flow.resultMcp.socketPath, mode, SUBMIT_RESULT_TOOL_NAME],
    env: {},
  });
  children.add(child);
  return {
    child,
    stdout: new StreamCapture(child.process.stdout),
    stderr: new StreamCapture(child.process.stderr),
  };
}

async function awaitSandboxClient(client: SandboxResultClient): Promise<void> {
  const exit = await client.child.exited;
  await Promise.all([
    finished(client.child.process.stdout),
    finished(client.child.process.stderr),
  ]);
  if (exit.code !== 0 || exit.signal !== null) {
    throw new Error(
      `sandbox result client failed (${JSON.stringify(exit)})\n` +
        `stdout:\n${client.stdout.text}\nstderr:\n${client.stderr.text}`,
    );
  }
}

async function readSocketLine(socket: Socket): Promise<unknown> {
  return await new Promise<unknown>((resolveLine, rejectLine) => {
    let pending = "";
    const onData = (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      const newline = pending.indexOf("\n");
      if (newline < 0) return;
      const line = pending.slice(0, newline);
      cleanup();
      try {
        resolveLine(JSON.parse(line));
      } catch (error) {
        rejectLine(error);
      }
    };
    const onEnd = () => {
      cleanup();
      rejectLine(new Error("result socket closed before a response"));
    };
    const onError = (error: Error) => {
      cleanup();
      rejectLine(error);
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
    };
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("error", onError);
  });
}

async function connectAndListResultSocket(socketPath: string): Promise<Socket> {
  const socket = createConnection(socketPath);
  sockets.add(socket);
  await new Promise<void>((resolveConnected, rejectConnected) => {
    const onConnect = () => {
      socket.off("error", onError);
      resolveConnected();
    };
    const onError = (error: Error) => {
      socket.off("connect", onConnect);
      rejectConnected(error);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
  socket.on("error", () => {});
  socket.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })}\n`,
  );
  const response = await readSocketLine(socket);
  expect(JSON.stringify(response)).toContain(SUBMIT_RESULT_TOOL_NAME);
  return socket;
}

async function submitResultItems(
  socketPath: string,
  items: readonly unknown[],
): Promise<void> {
  const socket = createConnection(socketPath);
  sockets.add(socket);
  await new Promise<void>((resolveConnected, rejectConnected) => {
    socket.once("connect", resolveConnected);
    socket.once("error", rejectConnected);
  });
  socket.on("error", () => {});
  for (const [index, item] of items.entries()) {
    const response = readSocketLine(socket);
    socket.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: index + 1,
        method: "tools/call",
        params: {
          name: SUBMIT_RESULT_TOOL_NAME,
          arguments: {
            requestId: `review-result-${index + 1}`,
            item,
          },
        },
      })}\n`,
    );
    const value = (await response) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    if (value.result?.isError) {
      throw new Error(
        value.result.content?.[0]?.text ?? "result item was rejected",
      );
    }
  }
  socket.destroy();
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

function pullRequestFlowFixture() {
  const fixture = repository();
  const headSha = commitFiles(fixture.repo, {
    "src/head-only.txt": "head-only\n",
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
    isPR: true,
    payload: {
      action: "created",
      issue: { number: 1, pull_request: {} },
      comment: {
        id: 55,
        body: "@agent explain this pull request",
        user: { id: 1, login: "test-actor" },
      },
      repository: {
        full_name: "test-owner/test-repo",
        name: "test-repo",
        owner: { login: "test-owner" },
      },
    } as never,
  });
  let pullReads = 0;
  let listFiles = 0;
  const comments: string[] = [];
  const repositoryIdentity = {
    id: 1,
    full_name: "test-owner/test-repo",
    name: "test-repo",
    owner: { login: "test-owner" },
  };
  const pull = {
    number: 1,
    state: "open",
    merged: false,
    title: "Head-only PR",
    body: "Body",
    changed_files: 1,
    isCrossRepository: false,
    base: { sha: fixture.baseSha, repo: repositoryIdentity },
    head: { sha: headSha, repo: repositoryIdentity },
  };
  const octokit = {
    pulls: {
      get: async () => {
        pullReads += 1;
        return { data: pull };
      },
      listFiles: async () => {
        listFiles += 1;
        return { data: [], headers: {} };
      },
    },
    issues: {
      createComment: async ({ body }: { body: string }) => {
        comments.push(body);
        return { data: {} };
      },
    },
  } as never;
  return {
    ...fixture,
    headSha,
    tempRoot,
    settings,
    context,
    comments,
    octokit,
    pullReads: () => pullReads,
    listFiles: () => listFiles,
  };
}

function legacyReviewFlowFixture() {
  const fixture = repository();
  const headSha = commitFiles(fixture.repo, {
    "src/legacy-review.ts": "export const value = 1;\n",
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
    entityNumber: 2,
    isPR: true,
    payload: {
      action: "created",
      issue: { number: 2, pull_request: {} },
      comment: {
        id: 56,
        body: "@agent review this pull request",
        user: { id: 1, login: "test-actor" },
      },
      repository: {
        full_name: "test-owner/test-repo",
        name: "test-repo",
        owner: { login: "test-owner" },
      },
    } as never,
  });
  const reviews: Array<Record<string, unknown>> = [];
  const repositoryIdentity = {
    id: 1,
    full_name: "test-owner/test-repo",
    name: "test-repo",
    owner: { login: "test-owner" },
  };
  const pull = {
    number: 2,
    state: "open",
    merged: false,
    title: "Legacy review fixture",
    body: "Body",
    changed_files: 1,
    isCrossRepository: false,
    base: { sha: fixture.baseSha, repo: repositoryIdentity },
    head: { sha: headSha, repo: repositoryIdentity },
  };
  const octokit = {
    pulls: {
      get: async () => ({ data: pull }),
      listFiles: async () => ({
        data: [
          {
            filename: "src/legacy-review.ts",
            status: "added",
            additions: 1,
            deletions: 0,
            patch: "@@ -0,0 +1 @@\n+export const value = 1;",
          },
        ],
        headers: {},
      }),
      createReview: async (params: Record<string, unknown>) => {
        reviews.push(params);
        return { data: { id: 900 } };
      },
    },
  } as never;
  return {
    ...fixture,
    headSha,
    tempRoot,
    settings,
    context,
    reviews,
    octokit,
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

if (process.platform === "linux") {
  test.skipIf(!isolationAvailable && !isolationRequired)(
    "head-only PR comment reads no changed files and mounts only head",
    async () => {
      assertIsolationAvailable();
      const fixture = pullRequestFlowFixture();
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
          expect(captured.mounts.map(({ scope }) => scope)).toEqual([
            "head",
            RESULT_IPC_SCOPE,
          ]);
          const head = captured.mounts.find(({ scope }) => scope === "head")!;
          expect(
            readFileSync(join(head.source, "src/head-only.txt"), "utf8"),
          ).toBe("head-only\n");
          expect(existsSync(join(head.source, "..", "base"))).toBe(false);
          expect(existsSync(join(head.source, "..", "review"))).toBe(false);
          await request.beforeModelRequest?.();

          const client = startSandboxResultClient(captured, "submit");
          await awaitSandboxClient(client);
          expect(client.stdout.text).toContain("SUBMITTED");
          return successfulOutcome("head-only-pr");
        },
      });

      expect(result.publicationStatus).toBe("published");
      expect(fixture.comments).toEqual(["Validated reply."]);
      expect(fixture.listFiles()).toBe(0);
      expect(fixture.pullReads()).toBe(3);
      expect(captured).toBeDefined();
      expect(existsSync(captured!.taskRoot)).toBe(false);
    },
    30_000,
  );

  test.skipIf(!isolationAvailable && !isolationRequired)(
    "runFlow resumes the returned session, publishes once, and cleans the task root",
    async () => {
      assertIsolationAvailable();
      const fixture = flowFixture();
      const firstSession = {
        backend: "codebuddy" as const,
        id: "resume-session-1",
      };
      let firstFlow: ManagedFlowOptions | undefined;
      let resumedFlow: ManagedFlowOptions | undefined;
      let turns = 0;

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
          turns += 1;
          const flow = request.flow;
          if (!flow) throw new Error("flow options were not supplied");

          if (turns === 1) {
            firstFlow = flow;
            expect(flow.resume).toBeUndefined();
            expect(flow.reuseRuntime).toBe(false);
            expect(flow.retainRuntime).toBe(true);
            expectFixedIpcFlow(flow);

            const client = startSandboxResultClient(flow, "list");
            await awaitSandboxClient(client);
            expect(client.stdout.text).toContain("LIST_OK");
            expect(fixture.comments).toEqual([]);
            return successfulOutcome("initial-run", firstSession);
          }

          expect(turns).toBe(2);
          resumedFlow = flow;
          expect(flow.resume).toEqual(firstSession);
          expect(flow.reuseRuntime).toBe(true);
          expect(flow.retainRuntime).toBe(false);
          expect(flow.taskRoot).toBe(firstFlow!.taskRoot);
          expect(flow.mounts).toEqual(firstFlow!.mounts);
          expect(flow.resultMcp).toEqual(firstFlow!.resultMcp);
          expect(request.prompt).toContain(
            "Continue the previous managed-agent session for this task.",
          );
          expectFixedIpcFlow(flow);
          expect(fixture.comments).toEqual([]);

          const client = startSandboxResultClient(flow, "submit");
          await awaitSandboxClient(client);
          expect(client.stdout.text).toContain("SUBMITTED");
          return successfulOutcome("resume-run", firstSession);
        },
      });

      expect(turns).toBe(2);
      expect(firstFlow).toBeDefined();
      expect(resumedFlow).toBeDefined();
      expect(result.resultStatus).toBe("valid");
      expect(result.publicationStatus).toBe("published");
      expect(result.resumeCount).toBe(1);
      expect(result.agentOutcome.runId).toBe("resume-run");
      expect(fixture.comments).toEqual(["Validated reply."]);
      expect(existsSync(firstFlow!.taskRoot)).toBe(false);
    },
    45_000,
  );
}

if (process.platform === "linux") {
  test.skipIf(!isolationAvailable && !isolationRequired)(
    "runFlow publishes a valid first-turn result without resume",
    async () => {
      assertIsolationAvailable();
      const fixture = flowFixture();
      let captured: ManagedFlowOptions | undefined;
      let turns = 0;
      const runtimeEvents: string[] = [];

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
        runtimeHooks: {
          onPrepared: (prepared) => {
            runtimeEvents.push(
              `prepared:${prepared.singleTaskRoot !== undefined}`,
            );
          },
          onStage: (stageId, execution) => {
            runtimeEvents.push(`stage:${stageId}:${execution.outcome.runId}`);
          },
          onPublished: (outcome) => {
            runtimeEvents.push(`published:${outcome.status}`);
          },
        },
        runManaged: async (request) => {
          turns += 1;
          captured = request.flow;
          if (!captured) throw new Error("flow options were not supplied");
          expect(request.agentName).toBe("comment");
          expect(request.stageId).toBe("main");
          expect(captured.resume).toBeUndefined();
          expectFixedIpcFlow(captured);
          expect(fixture.comments).toEqual([]);

          const client = startSandboxResultClient(captured, "submit");
          await awaitSandboxClient(client);
          expect(client.stdout.text).toContain("SUBMITTED");
          return successfulOutcome("single-turn-run");
        },
      });

      expect(turns).toBe(1);
      expect(result.resultStatus).toBe("valid");
      expect(result.publicationStatus).toBe("published");
      expect(result.resumeCount).toBe(0);
      expect(result.agentOutcome.runId).toBe("single-turn-run");
      expect(runtimeEvents).toEqual([
        "prepared:true",
        "stage:main:single-turn-run",
        "published:published",
      ]);
      expect(fixture.comments).toEqual(["Validated reply."]);
      expect(captured).toBeDefined();
      expect(existsSync(captured!.taskRoot)).toBe(false);
    },
    30_000,
  );

  test.skipIf(!isolationAvailable && !isolationRequired)(
    "legacy pr-review uses the shared single-stage primitives",
    async () => {
      assertIsolationAvailable();
      const fixture = legacyReviewFlowFixture();
      let captured: ManagedFlowOptions | undefined;
      const runtimeEvents: string[] = [];

      const result = await runFlow({
        root: resolve(import.meta.dir, ".."),
        flowId: "pr-review",
        settings: fixture.settings,
        inputs: {},
        context: fixture.context,
        octokit: fixture.octokit,
        githubToken: "host-token",
        cwd: fixture.repo,
        tempRoot: fixture.tempRoot,
        signal: new AbortController().signal,
        runtimeHooks: {
          onPrepared: () => runtimeEvents.push("prepared"),
          onStage: (stageId) => runtimeEvents.push(`stage:${stageId}`),
          onPublished: (outcome) =>
            runtimeEvents.push(`published:${outcome.status}`),
        },
        runManaged: async (request) => {
          captured = request.flow;
          if (!captured) throw new Error("flow options were not supplied");
          expect(request.agentName).toBe("pr-review");
          expect(request.stageId).toBe("main");
          const ipc = captured.mounts.find(
            (mount) => mount.scope === RESULT_IPC_SCOPE,
          );
          if (ipc === undefined) throw new Error("missing result IPC mount");
          await submitResultItems(join(ipc.source, RESULT_SOCKET_NAME), [
            { kind: "summary", body: "Legacy review summary." },
            {
              kind: "finding",
              path: "src/legacy-review.ts",
              line: 1,
              body: "The legacy flow still publishes through the shared stage.",
            },
          ]);
          return successfulOutcome("legacy-review-run");
        },
      });

      expect(runtimeEvents).toEqual([
        "prepared",
        "stage:main",
        "published:published",
      ]);
      expect(result.flowId).toBe("pr-review");
      expect(result.publicationStatus).toBe("published");
      expect(fixture.reviews).toHaveLength(1);
      expect(fixture.reviews[0]?.commit_id).toBe(fixture.headSha);
      expect(captured).toBeDefined();
      expect(existsSync(captured!.taskRoot)).toBe(false);
    },
    30_000,
  );
}
if (process.platform !== "win32") {
  test("runFlow rejects resume while the previous trusted result connection is open", async () => {
    const fixture = flowFixture();
    let captured: ManagedFlowOptions | undefined;
    let staleSocket: Socket | undefined;
    let turns = 0;
    let failure: unknown;

    try {
      failure = await runFlow({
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
          turns += 1;
          captured = request.flow;
          if (!captured) throw new Error("flow options were not supplied");
          expect(captured.resume).toBeUndefined();
          expectFixedIpcFlow(captured);
          const ipc = captured.mounts.find(
            (mount) => mount.scope === RESULT_IPC_SCOPE,
          )!;
          staleSocket = await connectAndListResultSocket(
            join(ipc.source, RESULT_SOCKET_NAME),
          );
          return successfulOutcome("stale-connection", {
            backend: "codebuddy",
            id: "stale-session",
          });
        },
      }).catch((error) => error);
    } finally {
      staleSocket?.destroy();
    }

    expect(turns).toBe(1);
    expect(failure).toBeInstanceOf(FlowRunFailure);
    expect((failure as FlowRunFailure).message).toBe(
      "The previous result MCP bridge did not disconnect before resume",
    );
    expect(fixture.comments).toEqual([]);
    expect(captured).toBeDefined();
    expect(existsSync(captured!.taskRoot)).toBe(false);
  }, 30_000);
}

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
    expect((failure as FlowRunFailure).diagnostics).toEqual(diagnostics);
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
