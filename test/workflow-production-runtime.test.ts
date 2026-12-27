import {
  startResponsesGateway,
  type ResponsesGatewayExecution,
} from "../src/codex/responses-gateway";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import type { IssueCommentEvent } from "@octokit/webhooks-types";
import { existsSync } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { ParsedGitHubContext } from "../src/github/context";
import type {
  PrAgentReviewSnapshot,
  PrAgentReviewSourceSnapshot,
} from "../src/github/pr-agent-review";
import {
  createRuntimeAwareManagedAgentRunner,
  runWorkflowEntrypoint,
  type PreparedWorkflowSnapshot,
  type WorkflowEntrypointDependencies,
  type WorkflowEntrypointResult,
} from "../src/flows/workflow-production-runtime";
import { run } from "../src/entrypoints/run";
import type {
  ManagedAgentOutcome,
  RunManagedAgentOptions,
} from "../src/managed-agent";
import {
  attachManagedAgentDiagnostics,
  probeWorkspaceToolsServer,
  workspaceContextPathForMountTargets,
  workspaceToolsMcpArguments,
} from "../src/managed-agent";
import { spawnIsolatedCli } from "../base-action/src/runtime/isolated-cli";
import type { RepositorySettings } from "../src/flows/schema";
import type { WorkflowDiagnosticsBuildInput } from "../src/flows/workflow-diagnostics-artifacts";
import type { WorkflowAgentExecutionRequest } from "../src/flows/workflow-runtime";
import type {
  NodeResultMcpTransport,
  NodeResultMcpTurnOutcome,
} from "../src/flows/node-result-mcp";
import {
  SUBMIT_RESULT_TOOL_NAME,
  type JsonRpcRequest,
  type ResultTrustedConnectionLease,
} from "../src/mcp/result-broker";
import type { NormalizedCandidatesResult } from "../src/flows/review-transform-contracts";
import {
  GITHUB_PR_REVIEW_CONCURRENCY_MODE,
  computeGitHubPrReviewConcurrencyKey,
} from "../src/flows/github-pr-review-publisher";
import {
  mockIssueCommentContext,
  mockPullRequestCommentContext,
  mockPullRequestOpenedContext,
} from "./mockContext";
import { parseGitHubOutput } from "./e2e/github-output";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "workflow-production-runtime-"));
  roots.push(root);
  return root;
}

function managedOutcome(
  status: "success" | "failure",
  backend: RunManagedAgentOptions["backend"] = "codex",
): ManagedAgentOutcome {
  return {
    schemaVersion: 1,
    runId: `managed-${status}`,
    backend,
    status,
    conclusion: status === "success" ? "success" : "failure",
    phase: status === "success" ? "execute" : "install",
    durationMs: 1,
    ...(status === "failure"
      ? { error: { code: "INSTALL_ERROR" as const, message: "install failed" } }
      : {}),
    artifacts: {},
  };
}

function runManagedOptions(
  root: string,
  runtimeRoot: string,
): RunManagedAgentOptions {
  return {
    backend: "codex",
    inputs: {},
    cwd: root,
    stageId: "runtime-test",
    tempRoot: join(root, "temp"),
    prompt: "test prompt",
    signal: new AbortController().signal,
    profile: "read-only",
    flow: {
      taskRoot: root,
      mounts: [],
      workingDirectory: "/agent/workspace",
      runtimeRoot,
      reuseRuntime: false,
      retainRuntime: false,
      nativeTools: [],
      enableSubagents: false,
      enableSkills: false,
      shellEnabled: false,
      applyPatchEnabled: false,
      workspaceTools: [],
      homeFiles: [],
      resultMcp: {
        serverId: "result",
        socketPath: "/agent/result/result.sock",
      },
    },
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function streamText(stream: NodeJS.ReadableStream): Promise<string> {
  let value = "";
  for await (const chunk of stream) value += chunk.toString();
  return value;
}

async function exerciseWorkspaceMcpReads(
  flow: NonNullable<RunManagedAgentOptions["flow"]>,
): Promise<Map<number, Record<string, any>>> {
  const runtimeDir = join(flow.runtimeRoot, "runtime");
  const binDir = join(runtimeDir, "bin");
  const bunPath = join(binDir, "bun");
  const projectRoot = resolve(import.meta.dir, "..");
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  if (!existsSync(bunPath)) {
    await copyFile(process.execPath, bunPath);
    await chmod(bunPath, 0o755);
  }
  const launcherPath = join(runtimeDir, "workspace-tools-launcher.ts");
  const serverPath = join(runtimeDir, "workspace-tools-server.ts");
  const bunfigPath = join(runtimeDir, "workspace-tools-bunfig.toml");
  const tsconfigPath = join(runtimeDir, "workspace-tools-tsconfig.json");
  await Promise.all([
    copyFile(
      resolve(projectRoot, "src/mcp/workspace-tools-launcher.ts"),
      launcherPath,
    ),
    copyFile(
      resolve(projectRoot, "src/mcp/workspace-tools-server.ts"),
      serverPath,
    ),
    writeFile(bunfigPath, "# host-owned test config\n"),
    writeFile(tsconfigPath, "{}\n"),
  ]);
  const mountedTargets = new Set(flow.mounts.map((mount) => mount.target));
  const contextPath = workspaceContextPathForMountTargets(mountedTargets);
  if (contextPath !== "/agent/context") {
    throw new Error("Judge mounts did not enable the workspace context root");
  }
  const mcpArgs = workspaceToolsMcpArguments({
    launcherPath,
    serverPath,
    bunfigPath,
    tsconfigPath,
    workspacePath: "/agent/workspace",
    ...(mountedTargets.has("/agent/base") ? { basePath: "/agent/base" } : {}),
    ...(mountedTargets.has("/agent/review")
      ? { reviewPath: "/agent/review" }
      : {}),
    contextPath,
    statePath: join(flow.homeRoot!, "workspace-tools-state.json"),
  });
  const child = spawnIsolatedCli({
    taskRoot: flow.taskRoot,
    mounts: flow.mounts,
    ...(flow.sharedRoots === undefined
      ? {}
      : { sharedRoots: flow.sharedRoots }),
    cwdTarget: "/agent/workspace",
    home: flow.homeRoot!,
    runtimeDir,
    command: bunPath,
    args: mcpArgs,
    env: {},
  });
  const stdout = streamText(child.process.stdout);
  const stderr = streamText(child.process.stderr);
  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "production-acceptance", version: "1" },
      },
    },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "Read",
        arguments: {
          file_path: "/agent/context/nodes/router/selection.json",
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "Read",
        arguments: {
          file_path:
            "/agent/context/nodes/normalize-candidates/candidates.json",
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "Read",
        arguments: {
          file_path: "/agent/context/nodes/router/undeclared.json",
        },
      },
    },
  ];
  child.process.stdin.end(
    messages.map((message) => JSON.stringify(message)).join("\n") + "\n",
  );
  const [exit, output, errors] = await Promise.all([
    child.exited,
    stdout,
    stderr,
  ]);
  if (exit.code !== 0) {
    throw new Error(`workspace MCP exited unsuccessfully: ${errors}`);
  }
  return new Map(
    output
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const value = JSON.parse(line) as Record<string, any>;
        return [Number(value.id), value] as const;
      }),
  );
}

class MemoryTransport implements NodeResultMcpTransport {
  #epoch = 0;
  #started = false;
  #closed = false;

  async start(): Promise<void> {
    this.#started = true;
  }

  openTrustedConnectionWindow(turnId: string): ResultTrustedConnectionLease {
    if (!this.#started || this.#closed)
      throw new Error("transport unavailable");
    this.#epoch += 1;
    return Object.freeze({ turnId, epoch: this.#epoch });
  }

  async waitForIdle(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.#closed = true;
  }
}

const BASE_SHA = "b".repeat(40);
const HEAD_SHA = "a".repeat(40);
const MOVED_HEAD_SHA = "c".repeat(40);
const lineRanges = {
  "src/example.ts": Object.freeze([{ start: 1, end: 5 }]),
};

function selectedRoles(selection: "zero" | "one" | "many") {
  if (selection === "zero") return [] as const;
  if (selection === "one") return ["correctness"] as const;
  return [
    "correctness",
    "compatibility",
    "tests",
    "security",
    "performance",
    "documentation",
    "duplication",
  ] as const;
}

function reviewPlan(selection: "zero" | "one" | "many") {
  return {
    version: 1 as const,
    decision: "run" as const,
    risk: "medium" as const,
    roles: selectedRoles(selection).map((role) => ({
      role,
      mandatory: role === "correctness",
      reason: "Selected by the test Router.",
      budget: "medium" as const,
    })),
    judgeRequired: true,
    context: {
      mode: "repository" as const,
      needsBase: false,
      reason: "Test snapshot",
    },
    skipReason: null,
  };
}

async function submit(
  request: WorkflowAgentExecutionRequest,
  item: unknown,
  sequence: number,
): Promise<void> {
  const lease = request.lifecycle.currentConnectionLease;
  if (lease === undefined) throw new Error("missing trusted result lease");
  const rpc: JsonRpcRequest = Object.freeze({
    jsonrpc: "2.0" as const,
    id: sequence,
    method: "tools/call" as const,
    params: Object.freeze({
      name: SUBMIT_RESULT_TOOL_NAME,
      arguments: Object.freeze({
        requestId: `${request.node.id}:${sequence}`,
        item,
      }),
    }),
  });
  const response = await request.lifecycle.handleRequest(rpc, lease);
  if (response === undefined || "error" in response) {
    throw new Error(`${request.node.id} Result MCP submission failed`);
  }
}

function fakeAgent(selection: "zero" | "one" | "many", acceptFindings = false) {
  return {
    async execute(
      request: WorkflowAgentExecutionRequest,
    ): Promise<NodeResultMcpTurnOutcome> {
      if (request.node.id === "comment-agent") {
        await submit(
          request,
          { kind: "reply", body: "Validated comment reply" },
          1,
        );
      } else if (request.node.id === "router") {
        await submit(request, { kind: "plan", plan: reviewPlan(selection) }, 1);
      } else if (request.node.id.startsWith("review-")) {
        const role = request.node.agent.agentName;
        await submit(
          request,
          { kind: "summary", summary: `${role} summary` },
          1,
        );
        await submit(
          request,
          {
            kind: "finding",
            path: "src/example.ts",
            line: 2,
            lineEnd: 2,
            severity: "high",
            category: role,
            title: `${role} issue`,
            body: "The changed line has a concrete defect.",
            evidence: ["src/example.ts:2"],
            confidence: 0.9,
          },
          2,
        );
      } else if (request.node.id === "judge") {
        const normalizedResult = await request.store.readResult(
          "normalize-candidates",
        );
        if (normalizedResult.status !== "succeeded") {
          throw new Error("Normalized review result is unavailable.");
        }
        const normalized = (await normalizedResult.readOutput(
          "candidates",
        )) as NormalizedCandidatesResult;
        await submit(
          request,
          {
            kind: "report",
            report: {
              version: 1,
              summary: acceptFindings
                ? "The test Judge accepts the findings."
                : "No finding is accepted by the test Judge.",
              accepted: acceptFindings
                ? normalized.candidates.map((candidate) => ({
                    candidateIds: [candidate.candidateId],
                    path: candidate.path,
                    line: candidate.line,
                    lineEnd: candidate.lineEnd,
                    severity: candidate.severity,
                    category: candidate.role,
                    title: candidate.title,
                    body: candidate.body,
                    evidence: candidate.evidence,
                    confidence: candidate.confidence,
                  }))
                : [],
              rejected: acceptFindings
                ? []
                : normalized.candidates.map((candidate) => ({
                    candidateId: candidate.candidateId,
                    reason: "low_impact",
                    detail: "Test Judge rejects the candidate.",
                  })),
              coverage: {
                degraded: false,
                missingRoles: [],
                notes: "",
              },
            },
          },
          1,
        );
      } else {
        throw new Error(`Unexpected agent node ${request.node.id}`);
      }
      return { status: "success" };
    },
  };
}

function settings(): RepositorySettings {
  return Object.freeze({
    backend: "codebuddy",
    mainModel: "test-model",
    subagentModel: "test-model",
    timeoutSeconds: 7_200,
    diagnosticMode: "summary",
    maxParallelNodes: 1,
  });
}

async function prepareSnapshot(input: {
  readonly root: string;
  readonly review: boolean;
  readonly headSha?: string;
  readonly sourceSnapshot?: PrAgentReviewSourceSnapshot;
}): Promise<PreparedWorkflowSnapshot> {
  const snapshotRoot = join(input.root, "snapshot");
  const headPath = join(snapshotRoot, "workspace");
  const basePath = join(snapshotRoot, "base");
  const diffPath = join(snapshotRoot, "review");
  await mkdir(headPath, { recursive: true, mode: 0o700 });
  await writeFile(join(headPath, "example.ts"), "example\n");
  if (!input.review) {
    return Object.freeze({
      snapshot: Object.freeze({
        id: "comment-snapshot",
        headPath,
      }),
      snapshotRoot,
      ...(input.sourceSnapshot === undefined
        ? {}
        : { sourceSnapshot: input.sourceSnapshot }),
      repositoryId: 1,
      repositoryFullName: "test-owner/test-repo",
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      diffDigest: `sha256:${"0".repeat(64)}`,
    });
  }
  await mkdir(basePath, { recursive: true, mode: 0o700 });
  await mkdir(diffPath, { recursive: true, mode: 0o700 });
  await writeFile(
    join(diffPath, "changes.diff"),
    "diff --git a/example b/example\n",
  );
  const reviewSnapshot: PrAgentReviewSnapshot = {
    version: 1,
    kind: "review",
    contextMode: "repository",
    repository: { id: 1, fullName: "test-owner/test-repo" },
    headRepository: { id: 1, fullName: "test-owner/test-repo" },
    number: 456,
    baseSha: BASE_SHA,
    headSha: input.headSha ?? HEAD_SHA,
    expectedChangedFiles: 1,
    mentionThreadCommentId: null,
    title: "Runtime review",
    body: "Runtime review body",
    prompt: [
      "LEGACY_REVIEW_INSTRUCTIONS",
      "title: Runtime review",
      "body:",
      "Runtime review body",
    ].join("\n"),
    diff: "diff --git a/example b/\n",
    diffBytes: 24,
    files: [
      {
        path: "src/example.ts",
        previousPath: null,
        status: "added",
        patch: "+example",
        lineRanges: lineRanges["src/example.ts"],
      },
    ],
    lineRanges,
  };
  return Object.freeze({
    snapshot: Object.freeze({
      id: "review-snapshot",
      headPath,
      basePath,
      diffPath,
    }),
    snapshotRoot,
    sourceSnapshot: reviewSnapshot,
    reviewSnapshot,
    repositoryId: 1,
    repositoryFullName: "test-owner/test-repo",
    headSha: reviewSnapshot.headSha,
    baseSha: BASE_SHA,
    diffDigest: `sha256:${"1".repeat(64)}`,
  });
}

interface FakeGitHubOptions {
  readonly headSha?: string;
  readonly createReviewError?: (
    input: Record<string, any>,
  ) => Error | undefined;
}

interface FakeGitHub {
  readonly octokit: Octokit;
  readonly comments: Array<{ body: string }>;
  readonly reviews: Array<Record<string, unknown>>;
  readonly reviewRequests: Array<Record<string, unknown>>;
}

function fakeGitHub(options: FakeGitHubOptions = {}): FakeGitHub {
  const comments: Array<{ body: string }> = [];
  const reviews: Array<Record<string, unknown>> = [];
  const reviewRequests: Array<Record<string, unknown>> = [];
  const o = {
    pulls: {
      get: async () => ({
        data: {
          number: 456,
          state: "open",
          merged: false,
          title: "Runtime acceptance PR",
          body: "Runtime acceptance body",
          base: {
            sha: BASE_SHA,
            repo: {
              id: 1,
              full_name: "test-owner/test-repo",
              name: "test-repo",
              owner: { login: "test-owner" },
            },
          },
          head: {
            sha: options.headSha ?? HEAD_SHA,
            repo: {
              id: 1,
              full_name: "test-owner/test-repo",
              name: "test-repo",
              owner: { login: "test-owner" },
            },
          },
        },
      }),
      listReviews: async () => ({ data: reviews }),
      createReview: async (input: Record<string, any>) => {
        reviewRequests.push(input);
        const review = {
          id: 90,
          html_url:
            "https://github.com/test-owner/test-repo/pull/456#review-90",
          commit_id: input.commit_id,
          state: "COMMENT",
          user: { login: "github-actions[bot]", id: 1, type: "Bot" },
          body: input.body,
        };
        reviews.push(review);
        const failure = options.createReviewError?.(input);
        if (failure !== undefined) throw failure;
        return { data: review };
      },
    },
    issues: {
      createComment: async (input: Record<string, any>) => {
        comments.push({ body: input.body });
        return { data: { id: 1 } };
      },
    },
    paginate: async (
      method: (input: Record<string, unknown>) => Promise<{ data: unknown }>,
      input: Record<string, unknown>,
    ) => (await method(input)).data,
  };
  return {
    octokit: o as unknown as Octokit,
    comments,
    reviews,
    reviewRequests,
  };
}

function commentContext(): ParsedGitHubContext {
  return {
    ...mockIssueCommentContext,
    payload: {
      ...(mockIssueCommentContext.payload as any),
      comment: {
        ...(mockIssueCommentContext.payload as any).comment,
        body: "@agent explain how to configure logging",
      },
    } as any,
  };
}

function openedContextWithId(): ParsedGitHubContext {
  const context = structuredClone(mockPullRequestOpenedContext);
  (context.payload as any).pull_request.id = 456;
  return context;
}

function ciSuccessReviewContext(): ParsedGitHubContext {
  const context = openedContextWithId();
  const payload = context.payload as any;
  return {
    ...context,
    sourceEventName: "workflow_run",
    eventAction: "completed",
    payload: {
      action: "completed",
      pull_request: {
        ...payload.pull_request,
        head: {
          sha: HEAD_SHA,
          repo: { id: 1, full_name: "test-owner/test-repo" },
        },
        base: {
          sha: BASE_SHA,
          repo: { id: 1, full_name: "test-owner/test-repo" },
        },
      },
      repository: payload.repository,
      ci: {
        pullRequestAction: "opened",
        workflowRunId: 9001,
        workflowRunAttempt: 1,
        workflowName: "CI All",
        workflowPath: ".github/workflows/ci-all.yml",
        conclusion: "success",
        testedHeadSha: HEAD_SHA,
      },
    },
  };
}

function prepareOptions(
  context: ParsedGitHubContext,
  octokit: Octokit,
  root: string,
  requestedFlowId: "comment" | "pr-review",
  signal: AbortSignal = new AbortController().signal,
) {
  return {
    root: process.cwd(),
    inputs: {
      INPUT_AGENT_BACKEND: "codebuddy",
      RUNNER_TEMP: root,
    },
    context,
    octokit,
    githubToken: "fixture-token",
    cwd: root,
    tempRoot: root,
    diagnosticsRoot: join(root, "diagnostics"),
    signal,
    requestedFlowId,
  };
}

function openedContextSource() {
  const context = openedContextWithId();
  const payload = structuredClone(context.payload) as Record<string, any>;
  const pullRequest = payload.pull_request as Record<string, any>;
  pullRequest.head = {
    sha: HEAD_SHA,
    repo: { id: 1, full_name: "test-owner/test-repo" },
  };
  pullRequest.base = {
    sha: BASE_SHA,
    repo: { id: 1, full_name: "test-owner/test-repo" },
  };
  return {
    eventName: "pull_request",
    payload,
    repo: {
      owner: context.repository.owner,
      repo: context.repository.repo,
    },
    actor: context.actor,
  };
}

type WriteDiagnostics = WorkflowEntrypointDependencies["writeDiagnostics"];

async function withEntrypointEnvironment<T>(
  root: string,
  callback: () => Promise<T>,
): Promise<{
  readonly value: T;
  readonly outputs: Readonly<Record<string, string>>;
  readonly summary: string;
  readonly errors: readonly string[];
}> {
  const outputFile = join(root, "github-output.txt");
  const stepSummary = join(root, "github-step-summary.md");
  await writeFile(outputFile, "");
  await writeFile(stepSummary, "pre-existing step summary\n");
  const errors: string[] = [];
  const previous = {
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
    GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,
  };
  process.env.GITHUB_OUTPUT = outputFile;
  process.env.GITHUB_STEP_SUMMARY = stepSummary;
  process.env.GITHUB_RUN_ID = "1234567890";
  const errorSpy = spyOn(console, "error").mockImplementation((...values) => {
    errors.push(values.map(String).join(" "));
  });
  try {
    const value = await callback();
    return {
      value,
      outputs: parseGitHubOutput(await readFile(outputFile, "utf8")),
      summary: await readFile(stepSummary, "utf8"),
      errors: Object.freeze([...errors]),
    };
  } finally {
    errorSpy.mockRestore();
    if (previous.GITHUB_OUTPUT === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = previous.GITHUB_OUTPUT;
    if (previous.GITHUB_STEP_SUMMARY === undefined)
      delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previous.GITHUB_STEP_SUMMARY;
    if (previous.GITHUB_RUN_ID === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = previous.GITHUB_RUN_ID;
  }
}

async function runPrReviewEntrypoint(input: {
  readonly root: string;
  readonly github: FakeGitHub;
  readonly stageDiagnostics: string[];
  readonly durableArtifacts?: {
    readonly resultFile: string;
    readonly eventsFile: string;
  };
  readonly writeDiagnostics?: WriteDiagnostics;
}): Promise<WorkflowEntrypointResult | null> {
  let captured: WorkflowEntrypointResult | null = null;
  await run({
    inputs: {
      RUNNER_TEMP: input.root,
      INPUT_AGENT_BACKEND: "codebuddy",
      INPUT_MODEL: "test-model",
    },
    context: openedContextSource(),
    cwd: input.root,
    registerCancellation: () => () => undefined,
    setupToken: () => "fixture-token",
    createOctokit: () =>
      ({
        rest: input.github.octokit,
      }) as unknown as import("../src/github/api/client").Octokits,
    checkWritePermissions: async () => true,
    checkBotActor: async () => true,
    checkHumanActor: async () => undefined,
    isCommentOnRefusedForkPr: async () => false,
    runWorkflow: async (options) => {
      captured = await runWorkflowEntrypoint(options, {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: true }),
        runManaged: async (runOptions) => {
          const diagnosticsRoot = runOptions.diagnosticsRoot;
          if (diagnosticsRoot === undefined) {
            throw new Error("Expected a stage diagnostics directory.");
          }
          const summaryFile = join(diagnosticsRoot, "summary.md");
          const nativeFile = join(diagnosticsRoot, "native.jsonl");
          await mkdir(diagnosticsRoot, { recursive: true, mode: 0o700 });
          await writeFile(
            summaryFile,
            `# Agent diagnostics\n\n- Stage: ${runOptions.stageId ?? "unknown"}\n`,
          );
          await writeFile(
            nativeFile,
            `${JSON.stringify({ kind: "native" })}\n`,
          );
          input.stageDiagnostics.push(diagnosticsRoot);
          runOptions.onRuntimeReady?.();
          return {
            ...managedOutcome("success", runOptions.backend),
            session: {
              backend: runOptions.backend,
              id: `session-${runOptions.stageId ?? "unknown"}`,
            },
            artifacts:
              input.durableArtifacts === undefined
                ? {}
                : {
                    resultFile: input.durableArtifacts.resultFile,
                    eventsFile: input.durableArtifacts.eventsFile,
                    nativeFile,
                  },
            diagnostics: {
              directory: diagnosticsRoot,
              summaryFile,
              nativeFile,
            },
          };
        },
        wrapAgentExecutor: (production) => ({
          async execute(request) {
            const outcome = await production.execute(request);
            await fakeAgent("one").execute(request);
            return outcome;
          },
        }),
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
        ...(input.writeDiagnostics === undefined
          ? {}
          : { writeDiagnostics: input.writeDiagnostics }),
      });
      return captured;
    },
  });
  return captured;
}

describe("production v2 workflow runtime", () => {
  test("reuses one completed runtime and resets a failed first install", async () => {
    const root = await tempRoot();
    const runtimeRoot = join(root, "runtime");
    await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
    const observed: Array<{
      readonly reuseRuntime: boolean;
      readonly retainRuntime: boolean;
    }> = [];
    let calls = 0;
    const fakeRunManaged = async (
      options: RunManagedAgentOptions,
    ): Promise<ManagedAgentOutcome> => {
      calls += 1;
      observed.push({
        reuseRuntime: options.flow!.reuseRuntime,
        retainRuntime: options.flow!.retainRuntime,
      });
      if (calls === 1) {
        await writeFile(join(runtimeRoot, "partial-install"), "incomplete");
        return managedOutcome("failure");
      }
      expect(await pathExists(join(runtimeRoot, "partial-install"))).toBe(
        false,
      );
      options.onRuntimeReady?.();
      return managedOutcome("success");
    };
    const runner = createRuntimeAwareManagedAgentRunner({
      runManaged: fakeRunManaged,
      runtimeRoot,
    });
    const options = runManagedOptions(root, runtimeRoot);

    expect((await runner(options)).status).toBe("failure");
    expect(await pathExists(runtimeRoot)).toBe(true);
    expect(await pathExists(join(runtimeRoot, "partial-install"))).toBe(false);
    expect((await runner(options)).status).toBe("success");
    expect((await runner(options)).status).toBe("success");
    expect(observed).toEqual([
      { reuseRuntime: false, retainRuntime: true },
      { reuseRuntime: false, retainRuntime: true },
      { reuseRuntime: true, retainRuntime: true },
    ]);
  });

  test("releases concurrent agents after runtime preparation completes", async () => {
    const root = await tempRoot();
    const runtimeRoot = join(root, "runtime");
    await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
    let releaseInitial!: () => void;
    const initialRelease = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    let initialPrepared!: () => void;
    const prepared = new Promise<void>((resolve) => {
      initialPrepared = resolve;
    });
    const calls: Array<{ stageId: string | undefined; reuseRuntime: boolean }> =
      [];
    const runner = createRuntimeAwareManagedAgentRunner({
      runtimeRoot,
      runManaged: async (options) => {
        calls.push({
          stageId: options.stageId,
          reuseRuntime: options.flow!.reuseRuntime,
        });
        if (!options.flow!.reuseRuntime) {
          options.onRuntimeReady?.();
          initialPrepared();
          await initialRelease;
        }
        return managedOutcome("success", options.backend);
      },
    });
    const firstOptions = {
      ...runManagedOptions(root, runtimeRoot),
      stageId: "first",
    };
    const secondOptions = {
      ...runManagedOptions(root, runtimeRoot),
      stageId: "second",
    };

    const first = runner(firstOptions);
    await prepared;
    const second = runner(secondOptions);
    await Promise.resolve();
    expect(calls).toEqual([
      { stageId: "first", reuseRuntime: false },
      { stageId: "second", reuseRuntime: true },
    ]);

    releaseInitial();
    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { status: "success" },
      { status: "success" },
    ]);
  });
  test("rejects every waiter when initial runtime preparation fails", async () => {
    const root = await tempRoot();
    const runtimeRoot = join(root, "runtime");
    await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
    let failPreparation = true;
    let releaseFailure!: () => void;
    const failureGate = new Promise<void>((resolve) => {
      releaseFailure = resolve;
    });
    const calls: Array<{ stageId: string | undefined; reuseRuntime: boolean }> =
      [];
    const runner = createRuntimeAwareManagedAgentRunner({
      runtimeRoot,
      runManaged: async (options) => {
        calls.push({
          stageId: options.stageId,
          reuseRuntime: options.flow!.reuseRuntime,
        });
        if (!options.flow!.reuseRuntime && failPreparation) {
          await failureGate;
          throw new Error("runtime preparation failed");
        }
        options.onRuntimeReady?.();
        return managedOutcome("success", options.backend);
      },
    });
    const first = runner({
      ...runManagedOptions(root, runtimeRoot),
      stageId: "first",
    });
    await Promise.resolve();
    const second = runner({
      ...runManagedOptions(root, runtimeRoot),
      stageId: "second",
    });
    await Promise.resolve();
    releaseFailure();
    const settled = await Promise.allSettled([first, second]);
    expect(settled.map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
    ]);

    failPreparation = false;
    await expect(
      runner({
        ...runManagedOptions(root, runtimeRoot),
        stageId: "retry",
      }),
    ).resolves.toMatchObject({ status: "success" });
    expect(calls).toEqual([
      { stageId: "first", reuseRuntime: false },
      { stageId: "retry", reuseRuntime: false },
    ]);
  });
  test("a router and dependent specialist share the production runtime install and invocation gateway", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const calls: Array<{ stageId: string | undefined; reuseRuntime: boolean }> =
      [];
    const connections: { baseUrl: string; token: string }[] = [];
    const result = await runWorkflowEntrypoint(
      prepareOptions(openedContextWithId(), github.octokit, root, "pr-review"),
      {
        settings: {
          ...settings(),
          backend: "codex",
          mainModel: "allin-ai/gpt-6.2-sol",
          subagentModel: "allin-ai/gpt-6.2-sol",
        },
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: true }),
        runManaged: async (options) => {
          calls.push({
            stageId: options.stageId,
            reuseRuntime: options.flow!.reuseRuntime,
          });
          expect(options.responsesGateway).toBeDefined();
          const execution = options.responsesGateway!.register({
            routes: [
              {
                role: "main",
                provider: "test",
                model: "unreachable",
                baseUrl: "https://upstream.example.test/v1",
                apiKey: "fixture",
              },
            ],
            signal: options.signal,
            stageId: options.stageId,
            attemptIndex: options.attemptIndex!,
            turnKind: "initial",
          });
          connections.push(execution);
          try {
            const response = await fetch(execution.baseUrl + "/responses", {
              method: "POST",
              headers: { authorization: "Bearer " + execution.token },
              body: JSON.stringify({ model: "invalid" }),
            });
            expect(response.status).toBe(400);
            await response.text();
          } finally {
            execution.revoke();
          }
          options.onRuntimeReady?.();
          return managedOutcome("success", options.backend);
        },
        wrapAgentExecutor: (production) => ({
          async execute(request) {
            const outcome = await production.execute(request);
            await fakeAgent("one").execute(request);
            return outcome;
          },
        }),
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
        cleanupRunRoot: false,
      },
    );

    expect(result?.run.status).toBe("succeeded");
    expect(calls).toEqual([
      { stageId: "router", reuseRuntime: false },
      { stageId: "review-correctness", reuseRuntime: true },
      { stageId: "judge", reuseRuntime: true },
    ]);
    expect(github.reviews).toHaveLength(1);
    expect(new Set(connections.map(({ baseUrl }) => baseUrl)).size).toBe(3);
    expect(
      new Set(connections.map(({ baseUrl }) => new URL(baseUrl).origin)).size,
    ).toBe(1);
    expect(new Set(connections.map(({ token }) => token)).size).toBe(1);
    await expect(
      fetch(connections[0]!.baseUrl + "/responses"),
    ).rejects.toThrow();
    const artifact = result?.diagnostics.artifact;
    expect(artifact?.diagnosticDir).toBeDefined();
    const summary = JSON.parse(
      await readFile(
        join(artifact!.diagnosticDir, "gateway-summary.json"),
        "utf8",
      ),
    );
    expect(summary).toMatchObject({
      logicalRequests: 0,
      upstreamAttempts: 0,
      buckets: [],
    });
  });

  test("collects the failing turn and attached diagnostics before cleanup", async () => {
    const root = await tempRoot();
    const result = await runWorkflowEntrypoint(
      prepareOptions(
        openedContextWithId(),
        fakeGitHub().octokit,
        root,
        "pr-review",
      ),
      {
        settings: { ...settings(), diagnosticMode: "full" },
        prepareSnapshot: async ({ root }) =>
          prepareSnapshot({ root, review: true }),
        agentTransportFactory: () => new MemoryTransport(),
        runManaged: async (options) => {
          const directory = options.diagnosticsRoot!;
          const nativeFile = join(directory, "native.jsonl");
          const error = {
            type: "error",
            message: "provider rejected the request",
          };
          await mkdir(directory, { recursive: true });
          await writeFile(nativeFile, JSON.stringify(error) + "\n");
          options.observeSession?.("native", error);
          throw attachManagedAgentDiagnostics(
            new Error("execution interrupted"),
            {
              directory,
              nativeFile,
              summaryFile: join(directory, "summary.md"),
            },
          );
        },
      },
    );
    expect(result?.run.status).toBe("failed");
    const path = join(
      result!.diagnostics.artifact!.diagnosticDir,
      "nodes/router/diagnostics/attempt-1",
    );
    expect(await readFile(join(path, "native.jsonl"), "utf8")).toContain(
      "provider rejected the request",
    );
    const session = await readFile(join(path, "session.jsonl"), "utf8");
    expect(session).toContain("provider rejected the request");
    expect(session).toContain("execution interrupted");
  });

  test("keeps the workflow diagnostics artifact after per-node diagnostics cleanup", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const stageDiagnostics: string[] = [];

    const result = await runWorkflowEntrypoint(
      prepareOptions(openedContextWithId(), github.octokit, root, "pr-review"),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: true }),
        runManaged: async (options) => {
          const diagnosticsRoot = options.diagnosticsRoot;
          if (diagnosticsRoot === undefined) {
            throw new Error("Expected a stage diagnostics directory.");
          }
          const summaryFile = join(diagnosticsRoot, "summary.md");
          const nativeFile = join(diagnosticsRoot, "native.jsonl");
          await mkdir(diagnosticsRoot, { recursive: true, mode: 0o700 });
          await writeFile(
            summaryFile,
            `# Agent diagnostics\n\n- Stage: ${options.stageId ?? "unknown"}\n`,
          );
          await writeFile(
            nativeFile,
            `${JSON.stringify({ kind: "native" })}\n`,
          );
          stageDiagnostics.push(diagnosticsRoot);
          options.onRuntimeReady?.();
          return {
            ...managedOutcome("success", options.backend),
            diagnostics: {
              directory: diagnosticsRoot,
              summaryFile,
              nativeFile,
            },
          };
        },
        wrapAgentExecutor: (production) => ({
          async execute(request) {
            const outcome = await production.execute(request);
            await fakeAgent("one").execute(request);
            return outcome;
          },
        }),
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
      },
    );

    expect(result?.run.status).toBe("succeeded");
    expect(result?.publicationStatus).toBe("published");
    const artifact = result?.diagnostics.artifact;
    expect(artifact?.complete).toBe(true);
    expect(await pathExists(artifact!.summaryPath)).toBe(true);
    expect(await pathExists(artifact!.manifestPath)).toBe(true);
    expect(await pathExists(artifact!.stagesPath)).toBe(true);
    const manifest = JSON.parse(await readFile(artifact!.manifestPath, "utf8"));
    expect(manifest.plannedNodeIds).toEqual(
      expect.arrayContaining([
        "router",
        "review-correctness",
        "judge",
        "compile-review-report",
        "publish-review",
      ]),
    );
    expect(manifest.plannedNodeIds.length).toBeGreaterThanOrEqual(5);
    const stages = JSON.parse(await readFile(artifact!.stagesPath, "utf8"));
    expect(stages.nodes).toHaveLength(manifest.plannedNodeIds.length);
    expect(stages.nodes.map((node: { nodeId: string }) => node.nodeId)).toEqual(
      expect.arrayContaining(["router", "review-correctness", "judge"]),
    );
    const artifactSummary = await readFile(artifact!.summaryPath, "utf8");
    expect(artifactSummary).toContain("# Workflow diagnostics");
    expect(artifactSummary).toContain("router (agent)");
    expect(artifactSummary).toContain("review-correctness (agent)");
    expect(artifactSummary).toContain("judge (agent)");

    expect(stageDiagnostics.length).toBeGreaterThanOrEqual(3);
    for (const directory of stageDiagnostics) {
      expect(await pathExists(directory)).toBe(false);
    }
    const perNode = result?.agentOutcome?.diagnostics;
    expect(perNode).toBeDefined();
    expect(stageDiagnostics).toContain(perNode!.directory);
    expect(await pathExists(perNode!.summaryFile)).toBe(false);
    expect(await pathExists(perNode!.directory)).toBe(false);
    expect(await pathExists(artifact!.diagnosticDir)).toBe(true);
  });

  test("publishes the durable workflow diagnostics summary once from the entrypoint", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const durableResultFile = join(root, "normalized-result.json");
    const durableEventsFile = join(root, "normalized-events.jsonl");
    await writeFile(durableResultFile, JSON.stringify({ status: "success" }));
    await writeFile(
      durableEventsFile,
      `${JSON.stringify({ kind: "test.event" })}\n`,
    );
    const stageDiagnostics: string[] = [];
    let captured: WorkflowEntrypointResult | null = null;

    const harness = await withEntrypointEnvironment(root, async () => {
      captured = await runPrReviewEntrypoint({
        root,
        github,
        stageDiagnostics,
        durableArtifacts: {
          resultFile: durableResultFile,
          eventsFile: durableEventsFile,
        },
      });
    });

    const result = captured as WorkflowEntrypointResult | null;
    expect(result?.run.status).toBe("succeeded");
    expect(result?.publicationStatus).toBe("published");
    const artifact = result?.diagnostics.artifact;
    expect(artifact?.complete).toBe(true);
    const artifactDir = artifact!.diagnosticDir;
    expect(await pathExists(artifactDir)).toBe(true);
    expect(artifactDir.startsWith(root)).toBe(true);
    expect(stageDiagnostics.length).toBeGreaterThanOrEqual(3);
    for (const directory of stageDiagnostics) {
      expect(await pathExists(directory)).toBe(false);
      expect(artifactDir.startsWith(directory)).toBe(false);
    }

    const artifactSummary = await readFile(artifact!.summaryPath, "utf8");
    expect(artifactSummary).toContain("# Workflow diagnostics");
    expect(harness.summary).toBe(
      `pre-existing step summary\n${artifactSummary}`,
    );
    expect(harness.summary.split("# Workflow diagnostics").length - 1).toBe(1);
    expect(harness.summary).not.toContain("# Agent diagnostics");
    expect(harness.errors.join("\n")).not.toContain(
      "Failed to append agent diagnostics summary",
    );

    expect(harness.outputs.diagnostic_dir).toBe(artifactDir);
    expect(harness.outputs.flow_id).toBe("pr-review");
    expect(harness.outputs.backend).toBe("codebuddy");
    expect(harness.outputs.result_status).toBe("valid");
    expect(harness.outputs.publication_status).toBe("published");
    expect(harness.outputs.run_status).toBe("success");
    expect(harness.outputs.conclusion).toBe("success");
    expect(harness.outputs.result_file).toBe(durableResultFile);
    expect(harness.outputs.execution_file).toBe(durableResultFile);
    expect(harness.outputs.events_file).toBe(durableEventsFile);
    expect(harness.outputs.session_id).toBe(result?.agentOutcome?.session?.id);
    expect(result?.agentOutcome?.session?.id).toBeDefined();
    expect(harness.outputs.native_execution_file).toBeUndefined();
    const nodeNativeFile = result?.agentOutcome?.artifacts.nativeFile;
    expect(nodeNativeFile).toBeDefined();
    expect(await pathExists(nodeNativeFile!)).toBe(false);
  });

  test("does not fall back to per-node diagnostics when the workflow artifact is unavailable", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const stageDiagnostics: string[] = [];
    let captured: WorkflowEntrypointResult | null = null;

    const harness = await withEntrypointEnvironment(root, async () => {
      captured = await runPrReviewEntrypoint({
        root,
        github,
        stageDiagnostics,
        writeDiagnostics: async () => ({
          artifact: null,
          warnings: ["DIAGNOSTIC_BUILD_FAILED"],
        }),
      });
    });

    const result = captured as WorkflowEntrypointResult | null;
    expect(result?.run.status).toBe("succeeded");
    expect(result?.diagnostics.artifact).toBeNull();
    expect(result?.diagnostics.warnings).toEqual(["DIAGNOSTIC_BUILD_FAILED"]);
    expect(result?.agentOutcome?.diagnostics).toBeDefined();
    expect(stageDiagnostics.length).toBeGreaterThanOrEqual(3);
    for (const directory of stageDiagnostics) {
      expect(await pathExists(directory)).toBe(false);
    }
    expect(
      await pathExists(result!.agentOutcome!.diagnostics!.summaryFile),
    ).toBe(false);
    expect(await pathExists(result!.agentOutcome!.diagnostics!.directory)).toBe(
      false,
    );
    expect(harness.summary).toBe("pre-existing step summary\n");
    expect(harness.errors.join("\n")).not.toContain(
      "Failed to append agent diagnostics summary",
    );
    expect(harness.outputs.diagnostic_dir).toBeUndefined();
    expect(harness.outputs.flow_id).toBe("pr-review");
    expect(harness.outputs.backend).toBe("codebuddy");
    expect(harness.outputs.result_status).toBe("valid");
    expect(harness.outputs.publication_status).toBe("published");
    expect(harness.outputs.run_status).toBe("success");
    expect(harness.outputs.conclusion).toBe("success");
  });

  test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/bwrap"))(
    "the real pr-review path reads Judge context results through the isolated workspace MCP",
    async () => {
      const root = await tempRoot();
      const github = fakeGitHub();
      const calls: Array<{
        stageId: string | undefined;
        contextTargets: readonly string[];
      }> = [];
      const mcpReadEvidence: Array<{
        stageId: string | undefined;
        tools: Map<number, Record<string, any>>;
      }> = [];
      const result = await runWorkflowEntrypoint(
        prepareOptions(
          openedContextWithId(),
          github.octokit,
          root,
          "pr-review",
        ),
        {
          settings: settings(),
          prepareSnapshot: async ({ root: runRoot }) =>
            await prepareSnapshot({ root: runRoot, review: true }),
          runManaged: async (options) => {
            const flow = options.flow!;
            const contextTargets = flow.mounts
              .filter(
                (mount) => mount.kind === "file" && mount.scope === "context",
              )
              .map((mount) => mount.target)
              .sort();
            const runtimeDir = join(flow.runtimeRoot, "runtime");
            await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
            if (contextTargets.length > 0) {
              mcpReadEvidence.push({
                stageId: options.stageId,
                tools: await exerciseWorkspaceMcpReads(flow),
              });
            } else {
              const scriptPath = join(
                runtimeDir,
                `workspace-probe-${options.stageId ?? "unknown"}.sh`,
              );
              await writeFile(
                scriptPath,
                `#!/bin/sh
set -eu
printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"workspace"}}}'
printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"Read"},{"name":"Glob"},{"name":"Grep"}]}}'
printf '%s\\n' '{"jsonrpc":"2.0","id":3,"result":{"isError":false}}'
printf '%s\\n' '{"jsonrpc":"2.0","id":4,"result":{"isError":false}}'
cat >/dev/null
`,
                { mode: 0o755 },
              );
              await probeWorkspaceToolsServer({
                taskRoot: flow.taskRoot,
                mounts: flow.mounts,
                ...(flow.sharedRoots === undefined
                  ? {}
                  : { sharedRoots: flow.sharedRoots }),
                home: flow.homeRoot!,
                runtimeDir,
                command: scriptPath,
                args: [],
              });
            }
            calls.push({ stageId: options.stageId, contextTargets });
            return managedOutcome("success", options.backend);
          },
          wrapAgentExecutor: (production) => ({
            async execute(request) {
              const outcome = await production.execute(request);
              await fakeAgent("one").execute(request);
              return outcome;
            },
          }),
          agentTransportFactory: () => new MemoryTransport(),
          prReviewLock: {
            acquire: async () => ({ release: async () => undefined }),
          },
          cleanupRunRoot: false,
        },
      );

      expect(result?.run.status).toBe("succeeded");
      expect(calls.map(({ stageId }) => stageId)).toEqual([
        "router",
        "review-correctness",
        "judge",
      ]);
      const judge = calls.find(({ stageId }) => stageId === "judge");
      expect(judge?.contextTargets).toEqual([
        "/agent/context/nodes/normalize-candidates/candidates.json",
        "/agent/context/nodes/router/selection.json",
      ]);
      expect(mcpReadEvidence).toHaveLength(1);
      expect(mcpReadEvidence[0]?.stageId).toBe("judge");
      const tools = mcpReadEvidence[0]!.tools;
      expect(tools.get(2)?.result?.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "Read" })]),
      );
      expect(tools.get(3)?.result?.isError).toBe(false);
      expect(tools.get(4)?.result?.isError).toBe(false);
      expect(tools.get(5)?.result?.isError).toBe(true);
      expect(tools.get(3)?.result?.content?.[0]?.text).toContain(
        "selection.json",
      );
      expect(tools.get(4)?.result?.content?.[0]?.text).toContain(
        "candidates.json",
      );
      expect(github.reviews).toHaveLength(1);
    },
  );

  test("retains managed stage evidence in workflow diagnostics sources", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const stageDiagnostics = join(root, "stage-diagnostics");
    await mkdir(stageDiagnostics, { recursive: true, mode: 0o700 });
    let captured: WorkflowDiagnosticsBuildInput | undefined;

    const result = await runWorkflowEntrypoint(
      prepareOptions(commentContext(), github.octokit, root, "comment"),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: false }),
        runManaged: async (options) => {
          await Promise.all([
            writeFile(
              join(stageDiagnostics, "host.log"),
              "host detail\nsecond detail\n",
            ),
            writeFile(
              join(stageDiagnostics, "commands.jsonl"),
              `${JSON.stringify({ command: "bun test" })}\n`,
            ),
            writeFile(
              join(stageDiagnostics, "events.jsonl"),
              `${JSON.stringify({ kind: "tool.finished", data: { status: "success" } })}\n`,
            ),
            writeFile(
              join(stageDiagnostics, "gateway.jsonl"),
              '{"status":429,"outcome":"exhausted"}\n',
            ),
            writeFile(
              join(stageDiagnostics, "result.json"),
              JSON.stringify({ status: "success" }),
            ),
          ]);
          return {
            ...managedOutcome("success", options.backend),
            diagnostics: {
              directory: stageDiagnostics,
              summaryFile: join(stageDiagnostics, "summary.md"),
              eventsFile: join(stageDiagnostics, "events.jsonl"),
            },
          };
        },
        wrapAgentExecutor: (production) => ({
          async execute(request) {
            const outcome = await production.execute(request);
            await fakeAgent("zero").execute(request);
            return outcome;
          },
        }),
        agentTransportFactory: () => new MemoryTransport(),
        writeDiagnostics: async (input) => {
          captured = input;
          return { artifact: null, warnings: [] };
        },
        cleanupRunRoot: false,
      },
    );

    expect(result?.run.status).toBe("succeeded");
    expect(captured?.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: "comment-agent",
          hostLog: ["host detail", "second detail"],
          commands: `${JSON.stringify({ command: "bun test" })}\n`,
          events: `${JSON.stringify({ kind: "tool.finished", data: { status: "success" } })}\n`,
          result: { status: "success" },
          gateway: '{"status":429,"outcome":"exhausted"}\n',
        }),
      ]),
    );
  });
  test("runs comment through Result MCP and the GitHub reply publisher", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    let capturedPrompt: string | undefined;
    const result = await runWorkflowEntrypoint(
      prepareOptions(commentContext(), github.octokit, root, "comment"),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: false }),
        runManaged: async (options) => {
          capturedPrompt = options.prompt;
          return managedOutcome("success", options.backend);
        },
        wrapAgentExecutor: (production) => ({
          async execute(request) {
            const outcome = await production.execute(request);
            await fakeAgent("zero").execute(request);
            return outcome;
          },
        }),
        agentTransportFactory: () => new MemoryTransport(),
        cleanupRunRoot: false,
      },
    );
    expect(result?.run.status).toBe("succeeded");
    expect(result?.publicationStatus).toBe("published");
    expect(github.comments).toEqual([
      {
        body: "Validated comment reply\n\n<!-- agent-issue-reply v=1 repository=1 issue=55 trigger=issue-comment:12345678 run=1234567890 -->",
      },
    ]);
    const suffix = github.comments[0]!.body.slice(
      "Validated comment reply".length,
    );
    expect(suffix.length).toBeGreaterThan(0);
    expect(capturedPrompt).toContain(
      `Allow ${suffix.length} characters for the Host suffix.`,
    );
    expect(capturedPrompt).not.toContain(suffix);
    expect(result?.diagnostics.artifact?.complete).toBe(true);
  });
  test("comment prompt includes untrusted PR text and redacts trigger credentials", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const githubToken = ["ghp", "g".repeat(36)].join("_");
    const anthropicKey = ["sk", "ant", "api03", "a".repeat(32)].join("-");
    const awsKeyId = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const encodedAwsKeyId = `&#65;${awsKeyId.slice(1)}`;
    const slackToken = ["xoxb", "1234567890", "abcdefghijklmnop"].join("-");
    const jwt = ["eyJabcdefghijk", "eyJabcdefghijklm", "abcdefghijklmnop"].join(
      ".",
    );
    const hiddenInstruction = "<!-- hidden trigger instruction -->";
    const context = commentContext();
    (context.payload as any).comment.body =
      `@agent inspect the PR contract ${githubToken} ${anthropicKey} ` +
      `${encodedAwsKeyId} ${slackToken} ${jwt} ${hiddenInstruction}`;
    const sourceSnapshot: PrAgentReviewSourceSnapshot = {
      version: 1,
      kind: "mention",
      contextMode: "repository",
      repository: { id: 1, fullName: "test-owner/test-repo" },
      headRepository: { id: 1, fullName: "test-owner/test-repo" },
      number: 456,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      expectedChangedFiles: null,
      mentionThreadCommentId: null,
      title: "Runtime PR title",
      body: "Runtime PR body with the review contract.",
    };
    let capturedPrompt: string | undefined;

    const result = await runWorkflowEntrypoint(
      prepareOptions(context, github.octokit, root, "comment"),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({
            root: runRoot,
            review: false,
            sourceSnapshot,
          }),
        runManaged: async (options) => {
          capturedPrompt = options.prompt;
          return managedOutcome("success", options.backend);
        },
        wrapAgentExecutor: (production) => ({
          async execute(request) {
            const outcome = await production.execute(request);
            await fakeAgent("zero").execute(request);
            return outcome;
          },
        }),
        agentTransportFactory: () => new MemoryTransport(),
        cleanupRunRoot: false,
      },
    );

    expect(result?.run.status).toBe("succeeded");
    expect(result?.publicationStatus).toBe("published");
    expect(github.comments).toHaveLength(1);
    expect(capturedPrompt).toContain("BEGIN_UNTRUSTED_PR_DATA");
    expect(capturedPrompt).toContain('"title":"Runtime PR title"');
    expect(capturedPrompt).toContain(
      "Runtime PR body with the review contract.",
    );
    for (const secret of [
      githubToken,
      anthropicKey,
      awsKeyId,
      encodedAwsKeyId,
      slackToken,
      jwt,
    ]) {
      expect(capturedPrompt).not.toContain(secret);
    }
    expect(capturedPrompt).not.toContain("hidden trigger instruction");
    for (const marker of [
      "[REDACTED_GITHUB_TOKEN]",
      "[REDACTED_ANTHROPIC_KEY]",
      "[REDACTED_AWS_KEY_ID]",
      "[REDACTED_SLACK_TOKEN]",
      "[REDACTED_JWT]",
    ]) {
      expect(capturedPrompt).toContain(marker);
    }
  });

  test("pr-review projects structured evidence once without the legacy instructions", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const prompts: string[] = [];
    const result = await runWorkflowEntrypoint(
      prepareOptions(openedContextWithId(), github.octokit, root, "pr-review"),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: true }),
        runManaged: async (options) => {
          prompts.push(options.prompt);
          return managedOutcome("success", options.backend);
        },
        wrapAgentExecutor: (production) => ({
          async execute(request) {
            const outcome = await production.execute(request);
            await fakeAgent("zero").execute(request);
            return outcome;
          },
        }),
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
        cleanupRunRoot: false,
      },
    );

    expect(result?.run.status).toBe("succeeded");
    expect(result?.publicationStatus).toBe("published");
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) {
      expect(prompt).toContain("BEGIN_UNTRUSTED_PR_DATA");
      expect(prompt).toContain('"title":"Runtime review"');
      expect(prompt).toContain('"body":"Runtime review body"');
      expect(prompt).not.toContain("LEGACY_REVIEW_INSTRUCTIONS");
      expect(prompt.match(/Active result contract:/g)).toHaveLength(1);
      expect(prompt.indexOf("END_UNTRUSTED_PR_DATA")).toBeLessThan(
        prompt.indexOf("Result MCP operations"),
      );
    }
  });

  for (const selection of ["zero", "one", "many"] as const) {
    test(`runs pr-review with ${selection} specialist activation`, async () => {
      const root = await tempRoot();
      const github = fakeGitHub();
      const result = await runWorkflowEntrypoint(
        prepareOptions(
          mockPullRequestOpenedContext,
          github.octokit,
          root,
          "pr-review",
        ),
        {
          settings: settings(),
          prepareSnapshot: async ({ root: runRoot }) =>
            await prepareSnapshot({ root: runRoot, review: true }),
          agentExecutor: fakeAgent(selection),
          agentTransportFactory: () => new MemoryTransport(),
          prReviewLock: {
            acquire: async () => ({ release: async () => undefined }),
          },
          cleanupRunRoot: false,
        },
      );
      expect(result?.run.status).toBe("succeeded");
      expect(result?.publicationStatus).toBe("published");
      expect(github.reviews).toHaveLength(1);
      expect(github.reviews[0]).toMatchObject({
        state: "COMMENT",
        commit_id: HEAD_SHA,
      });
      const executed = result?.run.executedNodeIds ?? [];
      expect(executed).toContain("router");
      expect(executed).toContain("normalize-candidates");
      expect(executed).toContain("judge");
      expect(executed).toContain("compile-review-report");
      expect(executed).toContain("publish-review");
      const specialists = executed.filter((nodeId) =>
        nodeId.startsWith("review-"),
      );
      expect(specialists).toHaveLength(
        selection === "zero" ? 0 : selection === "one" ? 1 : 7,
      );
    });
  }

  test("skips publication when GitHub reports a different head", async () => {
    const root = await tempRoot();
    const github = fakeGitHub({ headSha: MOVED_HEAD_SHA });
    const result = await runWorkflowEntrypoint(
      prepareOptions(
        mockPullRequestOpenedContext,
        github.octokit,
        root,
        "pr-review",
      ),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: true }),
        agentExecutor: fakeAgent("one"),
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
      },
    );

    expect(result?.run.status).toBe("succeeded");
    expect(result?.publicationStatus).toBe("skipped");
    expect(github.reviews).toHaveLength(0);
  });

  test("reconciles a lost create response without a duplicate review", async () => {
    const root = await tempRoot();
    let failedOnce = false;
    const github = fakeGitHub({
      createReviewError: () => {
        if (failedOnce) return undefined;
        failedOnce = true;
        return new Error(
          "socket reset; Authorization: Bearer fixture-token; response body omitted",
        );
      },
    });
    const result = await runWorkflowEntrypoint(
      prepareOptions(
        mockPullRequestOpenedContext,
        github.octokit,
        root,
        "pr-review",
      ),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: true }),
        agentExecutor: fakeAgent("one"),
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
      },
    );

    expect(result?.run.status).toBe("succeeded");
    expect(result?.publicationStatus).toBe("published");
    expect(github.reviews).toHaveLength(1);
  });

  test("returns existing on duplicate delivery instead of creating twice", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const dependencies = {
      settings: settings(),
      prepareSnapshot: async ({ root: runRoot }: { readonly root: string }) =>
        await prepareSnapshot({ root: runRoot, review: true }),
      agentExecutor: fakeAgent("one"),
      agentTransportFactory: () => new MemoryTransport(),
      prReviewLock: {
        acquire: async () => ({ release: async () => undefined }),
      },
    };
    const options = prepareOptions(
      mockPullRequestOpenedContext,
      github.octokit,
      root,
      "pr-review",
    );

    const first = await runWorkflowEntrypoint(options, dependencies);
    const second = await runWorkflowEntrypoint(options, dependencies);

    expect(first?.run.status).toBe("succeeded");
    expect(second?.run.status).toBe("succeeded");
    expect(first?.publicationStatus).toBe("published");
    expect(second?.publicationStatus).toBe("published");
    expect(github.reviews).toHaveLength(1);
  });

  test("uses the host-provided workflow concurrency lease without an injected lock", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const context = openedContextWithId();
    const publicationConcurrencyKey = computeGitHubPrReviewConcurrencyKey({
      repositoryFullName: context.repository.full_name,
      pullRequestNumber: context.entityNumber,
      trigger: {
        kind: "opened",
        identity: "pull-request-opened:456",
      },
      headSha: HEAD_SHA,
    });
    const options = prepareOptions(context, github.octokit, root, "pr-review");
    const previous = {
      actions: process.env.GITHUB_ACTIONS,
      runId: process.env.GITHUB_RUN_ID,
      mode: process.env.PUBLICATION_CONCURRENCY_MODE,
    };
    process.env.GITHUB_ACTIONS = "true";
    process.env.GITHUB_RUN_ID = "123";
    process.env.PUBLICATION_CONCURRENCY_MODE =
      GITHUB_PR_REVIEW_CONCURRENCY_MODE;
    try {
      const result = await runWorkflowEntrypoint(
        {
          ...options,
          inputs: {
            ...options.inputs,
            INPUT_PUBLICATION_CONCURRENCY_KEY: publicationConcurrencyKey,
          },
        },
        {
          settings: settings(),
          prepareSnapshot: async ({ root: runRoot }) =>
            await prepareSnapshot({ root: runRoot, review: true }),
          agentExecutor: fakeAgent("one"),
          agentTransportFactory: () => new MemoryTransport(),
        },
      );

      expect(result?.run.status).toBe("succeeded");
      expect(result?.publicationStatus).toBe("published");
      expect(github.reviews).toHaveLength(1);
    } finally {
      if (previous.actions === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = previous.actions;
      if (previous.runId === undefined) delete process.env.GITHUB_RUN_ID;
      else process.env.GITHUB_RUN_ID = previous.runId;
      if (previous.mode === undefined)
        delete process.env.PUBLICATION_CONCURRENCY_MODE;
      else process.env.PUBLICATION_CONCURRENCY_MODE = previous.mode;
    }
  });

  test("publishes an automatic review for a successful CI workflow_run", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const context = ciSuccessReviewContext();
    const publicationConcurrencyKey = computeGitHubPrReviewConcurrencyKey({
      repositoryFullName: context.repository.full_name,
      pullRequestNumber: context.entityNumber,
      trigger: {
        kind: "opened",
        identity: "pull-request-opened:456",
      },
      headSha: HEAD_SHA,
    });
    const options = prepareOptions(context, github.octokit, root, "pr-review");
    const previous = {
      actions: process.env.GITHUB_ACTIONS,
      runId: process.env.GITHUB_RUN_ID,
      mode: process.env.PUBLICATION_CONCURRENCY_MODE,
    };
    process.env.GITHUB_ACTIONS = "true";
    process.env.GITHUB_RUN_ID = "123";
    process.env.PUBLICATION_CONCURRENCY_MODE =
      GITHUB_PR_REVIEW_CONCURRENCY_MODE;
    try {
      const result = await runWorkflowEntrypoint(
        {
          ...options,
          inputs: {
            ...options.inputs,
            INPUT_PUBLICATION_CONCURRENCY_KEY: publicationConcurrencyKey,
          },
        },
        {
          settings: settings(),
          prepareSnapshot: async ({ root: runRoot }) =>
            await prepareSnapshot({ root: runRoot, review: true }),
          agentExecutor: fakeAgent("one"),
          agentTransportFactory: () => new MemoryTransport(),
        },
      );

      expect(result?.run.status).toBe("succeeded");
      expect(result?.publicationStatus).toBe("published");
      expect(github.reviews).toHaveLength(1);
      const manifest = JSON.parse(
        await readFile(result!.diagnostics.artifact!.manifestPath, "utf8"),
      );
      expect(manifest.trigger).toMatchObject({
        kind: "pull-request-ci-success",
        identity: "pull-request-opened:456",
        ci: {
          workflowRunId: 9001,
          workflowRunAttempt: 1,
          conclusion: "success",
          testedHeadSha: HEAD_SHA,
        },
      });
    } finally {
      if (previous.actions === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = previous.actions;
      if (previous.runId === undefined) delete process.env.GITHUB_RUN_ID;
      else process.env.GITHUB_RUN_ID = previous.runId;
      if (previous.mode === undefined)
        delete process.env.PUBLICATION_CONCURRENCY_MODE;
      else process.env.PUBLICATION_CONCURRENCY_MODE = previous.mode;
    }
  });

  test("deduplicates a rerun of CI All for the same PR head across workflow runs", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const sharedLock = {
      acquire: async () => ({ release: async () => undefined }),
    };
    const dependencies = {
      settings: settings(),
      prepareSnapshot: async ({ root: runRoot }: { readonly root: string }) =>
        await prepareSnapshot({ root: runRoot, review: true }),
      agentExecutor: fakeAgent("one"),
      agentTransportFactory: () => new MemoryTransport(),
      prReviewLock: sharedLock,
    };
    const first = await runWorkflowEntrypoint(
      prepareOptions(
        { ...ciSuccessReviewContext(), runId: "workflow-run-1" },
        github.octokit,
        root,
        "pr-review",
      ),
      dependencies,
    );
    const second = await runWorkflowEntrypoint(
      prepareOptions(
        { ...ciSuccessReviewContext(), runId: "workflow-run-2" },
        github.octokit,
        root,
        "pr-review",
      ),
      dependencies,
    );

    expect(first?.run.status).toBe("succeeded");
    expect(second?.run.status).toBe("succeeded");
    expect(github.reviews).toHaveLength(1);
  });

  test("an explicit review command publishes inline findings on the rebased head", async () => {
    const root = await tempRoot();
    const context = {
      ...structuredClone(mockPullRequestCommentContext),
      entityNumber: 456,
    };
    (context.payload as IssueCommentEvent).comment.body = "@agent review-pr";
    const github = fakeGitHub({ headSha: MOVED_HEAD_SHA });
    const result = await runWorkflowEntrypoint(
      prepareOptions(context, github.octokit, root, "pr-review"),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({
            root: runRoot,
            review: true,
            headSha: MOVED_HEAD_SHA,
          }),
        agentExecutor: fakeAgent("one", true),
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
      },
    );
    expect(result?.publicationStatus).toBe("published");
    expect(github.reviews).toHaveLength(1);
    expect(github.reviews[0]).toMatchObject({
      state: "COMMENT",
      commit_id: MOVED_HEAD_SHA,
    });
    expect(github.reviewRequests[0]).toMatchObject({
      comments: [expect.objectContaining({ path: "src/example.ts" })],
    });
  });
  test("fails closed without a supported host concurrency mode", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const context = openedContextWithId();
    const publicationConcurrencyKey = computeGitHubPrReviewConcurrencyKey({
      repositoryFullName: context.repository.full_name,
      pullRequestNumber: context.entityNumber,
      trigger: {
        kind: "opened",
        identity: "pull-request-opened:456",
      },
      headSha: HEAD_SHA,
    });
    const options = prepareOptions(context, github.octokit, root, "pr-review");
    const previous = {
      actions: process.env.GITHUB_ACTIONS,
      runId: process.env.GITHUB_RUN_ID,
      mode: process.env.PUBLICATION_CONCURRENCY_MODE,
    };
    process.env.GITHUB_ACTIONS = "true";
    process.env.GITHUB_RUN_ID = "123";
    delete process.env.PUBLICATION_CONCURRENCY_MODE;
    try {
      const result = await runWorkflowEntrypoint(
        {
          ...options,
          inputs: {
            ...options.inputs,
            INPUT_PUBLICATION_CONCURRENCY_KEY: publicationConcurrencyKey,
          },
        },
        {
          settings: settings(),
          prepareSnapshot: async ({ root: runRoot }) =>
            await prepareSnapshot({ root: runRoot, review: true }),
          agentExecutor: fakeAgent("one"),
          agentTransportFactory: () => new MemoryTransport(),
        },
      );

      expect(result?.run.status).toBe("failed");
      expect(result?.run.failure?.code).toBe(
        "PUBLICATION_CONCURRENCY_UNAVAILABLE",
      );
      expect(github.reviews).toHaveLength(0);
    } finally {
      if (previous.actions === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = previous.actions;
      if (previous.runId === undefined) delete process.env.GITHUB_RUN_ID;
      else process.env.GITHUB_RUN_ID = previous.runId;
      if (previous.mode === undefined)
        delete process.env.PUBLICATION_CONCURRENCY_MODE;
      else process.env.PUBLICATION_CONCURRENCY_MODE = previous.mode;
    }
  });

  test("cancels the live workflow path without attempts or publication", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const controller = new AbortController();
    controller.abort();
    let agentCalls = 0;
    const base = fakeAgent("zero");

    const result = await runWorkflowEntrypoint(
      prepareOptions(
        mockPullRequestOpenedContext,
        github.octokit,
        root,
        "pr-review",
        controller.signal,
      ),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: true }),
        agentExecutor: {
          async execute(request) {
            agentCalls += 1;
            return await base.execute(request);
          },
        },
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
      },
    );

    expect(result?.run.status).toBe("cancelled");
    expect(agentCalls).toBe(0);
    expect(result?.publicationStatus).toBe("skipped");
    expect(github.reviews).toHaveLength(0);
  });

  test("a workflow deadline closes the gateway while an upstream retry is backing off", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    let active: ResponsesGatewayExecution | undefined;
    let request: Promise<Response | null> | undefined;
    let listenerClosedOnAbort = false;
    let upstreamAttempts = 0;
    let clearBackoff = false;
    const result = await runWorkflowEntrypoint(
      prepareOptions(commentContext(), github.octokit, root, "comment"),
      {
        settings: {
          ...settings(),
          backend: "codex",
          mainModel: "allin-ai/gpt-6.2-sol",
          subagentModel: "allin-ai/gpt-6.2-sol",
          timeoutSeconds: 1,
        },
        prepareSnapshot: ({ root: runRoot }) =>
          prepareSnapshot({ root: runRoot, review: false }),
        startGateway: (options) =>
          startResponsesGateway({
            ...options,
            // Hold retry backoff until shutdown, independently of the workflow timer.
            clock: {
              now: () => 0,
              wallNow: () => 0,
              schedule() {
                return () => {
                  clearBackoff = true;
                };
              },
            },
            fetchUpstream: async () => {
              upstreamAttempts++;
              return new Response(null, { status: 500 });
            },
          }),
        runManaged: async (options) => {
          const gateway = options.responsesGateway!;
          const registration = {
            routes: [
              {
                role: "main" as const,
                provider: "fixture",
                model: "fixture-model",
                baseUrl: "https://upstream.example.test/v1",
                apiKey: "fixture-key",
              },
            ],
            // Keep this registration independent of the attempt signal so only
            // invocation shutdown can stop its retry timer.
            signal: new AbortController().signal,
            attemptIndex: 1,
            turnKind: "initial" as const,
          };
          active = gateway.register(registration);
          request = fetch(active.baseUrl + "/responses", {
            method: "POST",
            headers: { authorization: "Bearer " + active.token },
            body: '{"model":"fixture-model"}',
          }).catch(() => null);
          options.onRuntimeReady?.();
          await new Promise<void>((resolve) => {
            options.signal.addEventListener(
              "abort",
              () => {
                try {
                  gateway.register(registration).revoke();
                } catch {
                  listenerClosedOnAbort = true;
                }
                resolve();
              },
              { once: true },
            );
          });
          return {
            ...managedOutcome("failure", options.backend),
            status: "cancelled",
          };
        },
        agentTransportFactory: () => new MemoryTransport(),
      },
    );
    expect(result?.run.failure?.code).toBe("WORKFLOW_TIMEOUT");
    expect(upstreamAttempts).toBe(1);
    expect(clearBackoff).toBe(true);
    expect(listenerClosedOnAbort).toBe(true);
    expect((await request)?.status ?? 499).toBe(499);
    await expect(fetch(active!.baseUrl + "/responses")).rejects.toThrow();
    const summary = JSON.parse(
      await readFile(
        join(
          result!.diagnostics.artifact!.diagnosticDir,
          "gateway-summary.json",
        ),
        "utf8",
      ),
    );
    expect(summary).toMatchObject({
      upstreamAttempts: 1,
      cancelled: 1,
      retries: 0,
    });
  });

  test("fails a timed-out agent attempt without publication or secret leakage", async () => {
    const root = await tempRoot();
    const github = fakeGitHub();
    const result = await runWorkflowEntrypoint(
      prepareOptions(
        mockPullRequestOpenedContext,
        github.octokit,
        root,
        "pr-review",
      ),
      {
        settings: settings(),
        prepareSnapshot: async ({ root: runRoot }) =>
          await prepareSnapshot({ root: runRoot, review: true }),
        agentExecutor: {
          async execute() {
            return { status: "timed_out" };
          },
        },
        agentTransportFactory: () => new MemoryTransport(),
        prReviewLock: {
          acquire: async () => ({ release: async () => undefined }),
        },
      },
    );

    expect(result?.run.status).toBe("failed");
    expect(result?.run.failure?.code).toBe("WORKFLOW_TIMEOUT");
    const stages = JSON.parse(
      await readFile(
        join(result!.diagnostics.artifact!.diagnosticDir, "stages.json"),
        "utf8",
      ),
    );
    expect(stages.status).toBe("timed_out");
    expect(result?.publicationStatus).toBe("skipped");
    expect(github.reviews).toHaveLength(0);
    const diagnostic = await readFile(
      result!.diagnostics.artifact!.summaryPath,
      "utf8",
    );
    expect(diagnostic).not.toContain("fixture-token");
    expect(diagnostic).not.toContain("Review this pull request.");
  });
});
