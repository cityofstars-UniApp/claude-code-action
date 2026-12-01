import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { createTrustedHostContext } from "../base-action/src/contracts";
import type {
  AgentBackend,
  AgentRunOutcome,
  AgentRunRequest,
  BackendDescriptor,
  BackendId,
} from "../base-action/src/contracts";
import { createAgentRunner } from "../base-action/src/run-agent";
import {
  formatNormalizedReport,
  readNormalizedRunReport,
  type NormalizedReport,
} from "../src/entrypoints/normalized-report";
import {
  updateCommentLink,
  type UpdateCommentLinkParams,
} from "../src/entrypoints/update-comment-link";
import * as updateClaudeCommentModule from "../src/github/operations/comments/update-claude-comment";
import { handleCreateInlineComment } from "../src/mcp/github-inline-comment-server";
import {
  INLINE_COMMENT_BUFFER_ENV,
  readBufferedComments,
  resolveRunBufferPath,
} from "../src/mcp/inline-comment-buffer";
import { prepareMcpConfig } from "../src/mcp/install-mcp-server";
import { postBufferedInlineComments } from "../src/entrypoints/post-buffered-inline-comments";
import { createMockContext } from "./mockContext";

const BACKENDS: readonly BackendId[] = ["claude", "codex", "codebuddy"];

const BACKEND_LABEL: Record<BackendId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  codebuddy: "CodeBuddy",
};

const PR_CONTEXT = () => createMockContext({ isPR: true, entityNumber: 7 });

type RunOptions = { finalText: string; costUsd?: number };

let roots: string[] = [];
let spies: { mockRestore: () => void }[] = [];
let requests: string[] = [];
let postedBodies: string[] = [];
let commentBody: string | undefined;

beforeEach(() => {
  roots = [];
  requests = [];
  postedBodies = [];
  commentBody = undefined;
  spies = [
    spyOn(globalThis, "fetch").mockImplementation((async (
      input: any,
      init: any,
    ) => {
      const url = String(input?.url ?? input);
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/pulls/7")) {
        return Response.json({ head: { sha: "head-sha" } });
      }
      if (url.endsWith("/pulls/7/comments")) {
        postedBodies.push(JSON.parse(init.body).body);
        return Response.json({
          id: 1,
          html_url: "url",
          path: "a.ts",
          line: 1,
        });
      }
      return Response.json({});
    }) as any),
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(process.stdout, "write").mockImplementation(() => true),
    spyOn(updateClaudeCommentModule, "updateClaudeComment").mockImplementation(
      (async (_octokit: unknown, params: any) => {
        commentBody = params.body;
        return { id: 1 };
      }) as any,
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-report-chain-"));
  roots.push(root);
  const requestFile = join(root, "prompt.txt");
  writeFileSync(requestFile, "fake prompt");

  const host = createTrustedHostContext({
    target: "windows-local",
    approvedWorkspaceRoots: [root],
    approvedTempRoots: [root],
    requiredControls: [],
    enforcedNativeDenyRules: {},
    protectedMcpServerIds: [],
    trustedConfigPaths: [],
    toolEnvGrants: [],
    verifiedExternalControls: [],
  });

  return { root, requestFile, host };
}

function makeRequest(
  backend: BackendId,
  requestFile: string,
  root: string,
): AgentRunRequest {
  return {
    backend,
    cwd: root,
    prompt: { requestFile },
    installation: { policy: "preinstalled" },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "workspace-write", requiredControls: [] },
    backendOptions: {},
  };
}

function descriptorFor(backend: BackendId): BackendDescriptor {
  return {
    id: backend,
    version: "fake-1",
    platform: "win32",
    architecture: "x64",
    capabilities: new Set<string>(),
  };
}

function successfulBackend(
  backend: BackendId,
  options: RunOptions,
): AgentBackend {
  return {
    id: backend,
    prepare: async () => ({
      descriptor: descriptorFor(backend),
      execute: async (emit) => {
        await emit({
          kind: "session.started",
          data: { session: { backend, id: `session-${backend}` } },
        });
        await emit({
          kind: "message",
          data: { role: "assistant", text: "working on the request" },
        });
        await emit({ kind: "tool.started", data: { tool: "shell" } });
        await emit({
          kind: "tool.finished",
          data: { tool: "shell", status: "success", exitCode: 0 },
        });
        await emit({
          kind: "file.changed",
          data: { path: "src/a.ts", change: "modified" },
        });
        if (options.costUsd !== undefined) {
          await emit({
            kind: "usage.updated",
            data: {
              scope: "session",
              mode: "snapshot",
              inputTokens: 12,
              outputTokens: 4,
              costUsd: options.costUsd,
            },
          });
        }
        return {
          status: "success",
          session: { backend, id: `session-${backend}` },
          finalText: options.finalText,
        };
      },
    }),
  };
}

function failingBackend(backend: BackendId): AgentBackend {
  return {
    id: backend,
    prepare: async () => ({
      descriptor: descriptorFor(backend),
      execute: async (emit) => {
        await emit({
          kind: "message",
          data: { role: "assistant", text: "about to fail" },
        });
        return {
          status: "failure",
          error: { code: "BACKEND_ERROR", message: "fake failure" },
        };
      },
    }),
  };
}

function cancellingBackend(
  backend: BackendId,
  markStarted: () => void,
): AgentBackend {
  return {
    id: backend,
    prepare: async (_request, context) => ({
      descriptor: descriptorFor(backend),
      execute: async (emit) => {
        await emit({
          kind: "message",
          data: { role: "assistant", text: "working before cancellation" },
        });
        markStarted();
        await new Promise<void>((resolveAbort) => {
          if (context.signal.aborted) {
            resolveAbort();
            return;
          }
          context.signal.addEventListener("abort", () => resolveAbort(), {
            once: true,
          });
        });
        return { status: "cancelled" };
      },
    }),
  };
}

function runner(backend: AgentBackend, artifactRoot: string) {
  return createAgentRunner({
    backend,
    artifactRoot,
    abortGraceMs: 5,
    cleanupTimeoutMs: 30,
  });
}

function deferred() {
  let resolveStarted!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolveStarted = resolvePromise;
  });
  return { promise, resolve: resolveStarted };
}

type Chain = {
  runDir: string;
  bufferPath: string;
  outcome: AgentRunOutcome;
  committed: NormalizedReport;
  report: string;
};

/**
 * Real runner artifacts for a backend id, read through the committed reader,
 * then consumed by the tracking-comment path. GitHub is a local mock.
 */
async function runChain(
  backend: BackendId,
  mode: "success" | "failure",
  options: RunOptions = { finalText: "final answer" },
): Promise<Chain> {
  const { root, requestFile, host } = fixture();
  const agent =
    mode === "success"
      ? successfulBackend(backend, options)
      : failingBackend(backend);
  const outcome = await runner(agent, join(root, "artifacts"))(
    makeRequest(backend, requestFile, root),
    { host },
  );

  const committed = readNormalizedRunReport({
    resultFile: outcome.artifacts.resultFile!,
    expectedRunId: outcome.runId,
  });
  expect(committed.outcome.status).toBe(mode);
  const report = formatNormalizedReport(committed);
  expect(report).toContain(`## ${BACKEND_LABEL[backend]} Report`);
  expect(report).toContain(
    mode === "success" ? "**Status:** ✅ Success" : "**Status:** ❌ Failure",
  );

  const runDir = dirname(outcome.artifacts.resultFile!);
  const bufferPath = resolveRunBufferPath(runDir);

  const commentParams: UpdateCommentLinkParams = {
    commentId: 1,
    githubToken: "token",
    baseBranch: "main",
    triggerUsername: "test-actor",
    context: createMockContext({
      eventName: "issue_comment",
      isPR: false,
      entityNumber: 5,
      actor: "test-actor",
    }),
    octokit: {
      rest: {
        issues: {
          getComment: async () => ({
            data: { body: "Claude Code is working…" },
          }),
        },
      },
    } as any,
    claudeSuccess: false,
    prepareSuccess: true,
    useCommitSigning: false,
    agentOutcome: committed.outcome,
    ...(committed.usage.costUsd !== undefined && {
      agentCostUsd: committed.usage.costUsd,
    }),
  };
  await updateCommentLink(commentParams);

  return { runDir, bufferPath, outcome, committed, report };
}

async function produceBufferedComment(bufferPath: string): Promise<void> {
  await handleCreateInlineComment(
    { path: "a.ts", line: 1, body: "real review" },
    {
      config: {
        owner: "test-owner",
        repo: "test-repo",
        pullNumber: 7,
        bufferPath,
        classificationEnabled: true,
        githubToken: "token",
      },
      getRest: (() => ({
        pulls: {
          get: async () => ({ data: { head: { sha: "head-sha" } } }),
          createReviewComment: async () => ({
            data: { id: 1, html_url: "url", path: "a.ts", line: 1 },
          }),
        },
      })) as any,
    },
  );
}

function consume(bufferPath: string): Promise<void> {
  return postBufferedInlineComments({
    context: PR_CONTEXT(),
    githubToken: "token",
    bufferPath,
    classificationPolicy: "buffered-unclassified",
  });
}

describe("agent run artifacts to report and comment", () => {
  test.each(BACKENDS)(
    "%s: committed reader exposes events/usage and the comment uses the outcome",
    async (backend) => {
      const chain = await runChain(backend, "success", {
        finalText: "the final answer",
        costUsd: 0.125,
      });

      // Detail the earlier four-field summary did not read.
      expect(chain.report).toContain("`shell` success (exit 0)");
      expect(chain.report).toContain("`src/a.ts` (modified)");
      expect(chain.report).toContain("**Cost:** $0.1250");
      // The final answer appears exactly once, not twice.
      expect(chain.report.split("the final answer")).toHaveLength(2);

      const comment = commentBody ?? "";
      expect(comment).toContain("finished @test-actor's task");
      // finalText is never republished as the tracking comment body.
      expect(comment).not.toContain("the final answer");
    },
  );

  test.each(BACKENDS)(
    "%s: the run-scoped inline buffer is produced and consumed exactly once",
    async (backend) => {
      const chain = await runChain(backend, "success");

      process.env.GITHUB_ACTION_PATH =
        process.env.GITHUB_ACTION_PATH ?? "/action";
      const mcpConfig = JSON.parse(
        await prepareMcpConfig({
          githubToken: "token",
          owner: "test-owner",
          repo: "test-repo",
          branch: "test-branch",
          baseBranch: "main",
          allowedTools: ["mcp__github_inline_comment"],
          mode: "tag",
          context: PR_CONTEXT(),
          inlineCommentBufferPath: chain.bufferPath,
        }),
      );
      expect(
        mcpConfig.mcpServers.github_inline_comment.env[
          INLINE_COMMENT_BUFFER_ENV
        ],
      ).toBe(chain.bufferPath);

      await produceBufferedComment(chain.bufferPath);
      expect(readBufferedComments(chain.bufferPath)?.records).toHaveLength(1);

      await consume(chain.bufferPath);
      expect(chain.bufferPath.startsWith(chain.runDir)).toBe(true);
      expect(postedBodies).toHaveLength(1);
      expect(readBufferedComments(chain.bufferPath)?.records).toHaveLength(0);

      // A replay of the same run must not post a duplicate.
      await consume(chain.bufferPath);
      expect(postedBodies).toHaveLength(1);
    },
  );

  test.each(BACKENDS)(
    "%s: a failed run never recovers an older run's buffer",
    async (backend) => {
      const chain = await runChain(backend, "failure");

      // A previous run left a buffered comment behind.
      const oldDir = resolve(chain.runDir, "..", "old-run");
      mkdirSync(oldDir, { recursive: true });
      const oldBuffer = resolveRunBufferPath(oldDir);
      writeFileSync(
        oldBuffer,
        JSON.stringify({ path: "old.ts", line: 9, body: "old comment" }) + "\n",
      );

      await consume(chain.bufferPath);

      expect(postedBodies).toEqual([]);
      expect(readBufferedComments(oldBuffer)?.records).toHaveLength(1);
      expect(existsSync(chain.bufferPath)).toBe(false);
      expect(commentBody).toContain("Claude encountered an error");
    },
  );

  test("a cancelled run finalizes a committed manifest and publishes no buffered comment", async () => {
    const backend: BackendId = "codex";
    const { root, requestFile, host } = fixture();
    const started = deferred();
    const controller = new AbortController();
    const running = runner(
      cancellingBackend(backend, started.resolve),
      join(root, "artifacts"),
    )(makeRequest(backend, requestFile, root), {
      host,
      signal: controller.signal,
    });

    await started.promise;
    controller.abort();
    const outcome = await running;
    expect(outcome.status).toBe("cancelled");

    const committed = readNormalizedRunReport({
      resultFile: outcome.artifacts.resultFile!,
      expectedRunId: outcome.runId,
    });
    expect(committed.outcome.status).toBe("cancelled");

    const bufferPath = resolveRunBufferPath(
      dirname(outcome.artifacts.resultFile!),
    );
    expect(existsSync(bufferPath)).toBe(false);

    await consume(bufferPath);
    expect(requests).toEqual([]);
    expect(
      readFileSync(join(dirname(bufferPath), "result.json"), "utf8"),
    ).toContain('"status": "cancelled"');
  });
});
