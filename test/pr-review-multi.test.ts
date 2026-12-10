import { afterEach, describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { createConnection } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { compileFlow } from "../src/flows/compiler";
import {
  runPrReviewMulti,
  type PrReviewMultiFailure,
} from "../src/flows/pr-review-multi";
import { parseRepositorySettings } from "../src/flows/settings";
import {
  REVIEW_SPECIALIST_ROLES,
  type ReviewSpecialistRole,
} from "../src/flows/review-stage-contracts";
import { createMockContext } from "./mockContext";
import { RESULT_SOCKET_NAME } from "../base-action/src/runtime/result-ipc-contract";
import type { PrAgentReviewSnapshot } from "../src/github/pr-agent-review";
import { MAX_FINDING_CHARS } from "../src/shared/pr-review-limits";
import {
  attachManagedAgentDiagnostics,
  type ManagedAgentOutcome,
  type RunManagedAgentOptions,
} from "../src/managed-agent";

const roots: string[] = [];
const linux = process.platform !== "win32";

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "multi-review-test-"));
  roots.push(root);
  return root;
}

function snapshot(): PrAgentReviewSnapshot {
  return {
    version: 1,
    kind: "review",
    contextMode: "repository",
    repository: { id: 1, fullName: "test-owner/test-repo" },
    headRepository: { id: 1, fullName: "test-owner/test-repo" },
    number: 7,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    expectedChangedFiles: 1,
    prompt: "legacy prompt must not enter stages",
    diff: [
      "diff --git a/src/sample.ts b/src/sample.ts",
      "--- a/src/sample.ts",
      "+++ b/src/sample.ts",
      "@@ -1,3 +1,4 @@",
      " export function add(a: number, b: number) {",
      "-  return a + b;",
      "+  return a - b;",
      " }",
    ].join("\n"),
    diffBytes: 180,
    files: [
      {
        path: "src/sample.ts",
        previousPath: null,
        status: "modified",
        patch:
          "@@ -1,3 +1,4 @@\n export function add(a: number, b: number) {\n-  return a + b;\n+  return a - b;\n }",
        lineRanges: [{ start: 1, end: 4 }],
      },
    ],
    lineRanges: { "src/sample.ts": [{ start: 1, end: 4 }] },
    mentionThreadCommentId: null,
  };
}

function outcome(stageId: string, sessionId?: string): ManagedAgentOutcome {
  return {
    schemaVersion: 1,
    runId: `run-${stageId}`,
    backend: "codebuddy",
    status: "success",
    conclusion: "success",
    phase: "finalize",
    durationMs: 1,
    ...(sessionId === undefined
      ? {}
      : { session: { backend: "codebuddy" as const, id: sessionId } }),
    artifacts: {},
  };
}

async function submitItems(
  socketPath: string,
  items: readonly { readonly item: unknown; readonly requestId: string }[],
): Promise<void> {
  const socket = createConnection(socketPath);
  try {
    await new Promise<void>((resolveConnected, rejectConnected) => {
      socket.once("connect", resolveConnected);
      socket.once("error", rejectConnected);
    });
    let pending = "";
    const queued: string[] = [];
    const waiters: Array<{
      resolve(value: string): void;
      reject(error: Error): void;
    }> = [];
    let terminalError: Error | undefined;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      pending += chunk;
      for (
        let newline = pending.indexOf("\n");
        newline >= 0;
        newline = pending.indexOf("\n")
      ) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const waiter = waiters.shift();
        if (waiter === undefined) queued.push(line);
        else waiter.resolve(line);
      }
    });
    const fail = (error: Error) => {
      terminalError = error;
      for (const waiter of waiters.splice(0)) waiter.reject(error);
    };
    socket.once("error", fail);
    socket.once("end", () => fail(new Error("result socket ended")));
    socket.write(
      items
        .map(({ item, requestId }, index) =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: index + 1,
            method: "tools/call",
            params: {
              name: "submit_result",
              arguments: { requestId, item },
            },
          }),
        )
        .join("\n") + "\n",
    );
    for (let index = 0; index < items.length; index += 1) {
      const line =
        queued.shift() ??
        (await new Promise<string>((resolveLine, rejectLine) => {
          if (terminalError !== undefined) rejectLine(terminalError);
          else waiters.push({ resolve: resolveLine, reject: rejectLine });
        }));
      const response = JSON.parse(line) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      if (response.result?.isError) {
        throw new Error(
          response.result.content?.[0]?.text ?? "result rejected",
        );
      }
    }
  } finally {
    socket.destroy();
  }
}

function hostIpcSocket(request: RunManagedAgentOptions): string {
  const ipc = request.flow?.mounts.find((mount) => mount.scope === "ipc");
  if (ipc === undefined) throw new Error("missing result IPC mount");
  return join(ipc.source, RESULT_SOCKET_NAME);
}

function stageId(request: RunManagedAgentOptions): string {
  const taskRoot = request.flow?.taskRoot;
  if (taskRoot === undefined) throw new Error("missing stage task root");
  return basename(taskRoot);
}

function stageOutcome(
  request: RunManagedAgentOptions,
  id: string,
  sessionId: string | undefined,
  writeDiagnostics: boolean | undefined,
  status: ManagedAgentOutcome["status"] = "success",
): ManagedAgentOutcome {
  const base = outcome(id, sessionId);
  const traced: ManagedAgentOutcome = {
    ...base,
    status,
    conclusion: status === "success" ? "success" : "failure",
  };
  if (writeDiagnostics !== true) return base;
  if (request.diagnosticsRoot === undefined) {
    throw new Error("missing diagnostics root");
  }
  mkdirSync(request.diagnosticsRoot, { recursive: true });
  const directory = mkdtempSync(
    join(request.diagnosticsRoot, "agent-diagnostics-"),
  );
  const agentFile = join(directory, "agent.json");
  const summaryFile = join(directory, "summary.md");
  writeFileSync(
    agentFile,
    JSON.stringify(
      {
        schemaVersion: 1,
        agentName: request.agentName,
        stageId: request.stageId,
        backend: traced.backend,
        status: traced.status,
        runId: traced.runId,
        route: "fixture-route",
        models: { main: "fixture-model" },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    summaryFile,
    `# Agent diagnostics\n\n- Agent: ${request.agentName}\n- Stage: ${request.stageId}\n`,
  );
  return {
    ...traced,
    diagnostics: { directory, agentFile, summaryFile },
  };
}

function candidateFiles(request: RunManagedAgentOptions): unknown[] {
  const mount = request.flow?.mounts.find((entry) => entry.scope === "context");
  if (mount === undefined) throw new Error("missing context mount");
  const directory = join(mount.source, "candidates");
  return readdirSync(directory)
    .sort()
    .flatMap((name) => {
      const value = JSON.parse(readFileSync(join(directory, name), "utf8")) as {
        candidates?: unknown[];
      };
      return value.candidates ?? [];
    });
}

interface HarnessOptions {
  readonly routerFails?: boolean;
  readonly invalidRouterPlan?: boolean;
  readonly resumeCorrectness?: boolean;
  readonly longCorrectnessBody?: boolean;
  readonly warmRuntime?: boolean;
  readonly cancelSpecialists?: boolean;
  readonly routerRoles?: readonly ReviewSpecialistRole[];
  readonly findingsPerSpecialist?: number;
  readonly acceptOnlyFirstCandidate?: boolean;
  readonly writeDiagnostics?: boolean;
  readonly failDiagnosticsStage?: string;
}

function harness(options: HarnessOptions = {}) {
  const planPromise = compileFlow({
    root: resolve(import.meta.dir, ".."),
    flowId: "pr-review-multi",
    settings: parseRepositorySettings({
      INPUT_AGENT_BACKEND: "codebuddy",
      INPUT_CODEBUDDY_MODEL: "deepseek-v4.1-flash",
    }),
  });
  const prepareCalls = { value: 0 };
  const materializeCalls = { value: 0 };
  const prompts: Record<string, string> = {};
  const shares: Array<{
    stage: string;
    taskRoot: string;
    homeRoot: string | undefined;
    runtimeRoot: string;
    socket: string;
    head: string;
    review: string;
    context?: string;
    reuseRuntime: boolean;
  }> = [];
  const calls: string[] = [];
  const runtimeEvents: string[] = [];
  const writes: Array<Record<string, unknown>> = [];
  const contexts: string[] = [];
  const resumeCounts = new Map<string, number>();
  let judgeCandidateCount: number | undefined;
  const source = snapshot();
  const originalFiles = source.files;
  const sourceFilesReads = { value: 0 };
  Object.defineProperty(source, "files", {
    configurable: true,
    get() {
      sourceFilesReads.value += 1;
      return originalFiles;
    },
  });
  const temp = tempRoot();
  const octokit = {
    pulls: {
      get: async () => ({
        data: {
          number: source.number,
          state: "open",
          merged: false,
          title: "Buggy change",
          body: "Body",
          changed_files: 1,
          base: {
            sha: source.baseSha,
            repo: {
              id: 1,
              full_name: source.repository.fullName,
              name: "test-repo",
              owner: { login: "test-owner" },
            },
          },
          head: {
            sha: source.headSha,
            repo: {
              id: 1,
              full_name: source.repository.fullName,
              name: "test-repo",
              owner: { login: "test-owner" },
            },
          },
        },
      }),
      createReview: async (params: Record<string, unknown>) => {
        writes.push(params);
        return { data: { id: 1 } };
      },
    },
  } as unknown as Octokit;

  const runManaged = async (request: RunManagedAgentOptions) => {
    if (request.flow === undefined) throw new Error("missing stage flow");
    const id = stageId(request);
    expect(request.agentName).toBe(id);
    expect(request.stageId).toBe(id);
    calls.push(id);
    if (options.failDiagnosticsStage === id) {
      const failed = stageOutcome(
        request,
        id,
        undefined,
        options.writeDiagnostics,
        "failure",
      );
      if (failed.diagnostics === undefined) {
        throw new Error("failed stage diagnostics were not created");
      }
      throw attachManagedAgentDiagnostics(
        new Error("fixture stage failed"),
        failed.diagnostics,
      );
    }
    const head = request.flow.mounts.find((mount) => mount.scope === "head");
    const review = request.flow.mounts.find(
      (mount) => mount.scope === "review",
    );
    const context = request.flow.mounts.find(
      (mount) => mount.scope === "context",
    );
    shares.push({
      stage: id,
      taskRoot: request.flow.taskRoot,
      homeRoot: request.flow.homeRoot,
      runtimeRoot: request.flow.runtimeRoot,
      socket: hostIpcSocket(request),
      head: head!.source,
      review: review!.source,
      ...(context === undefined ? {} : { context: context.source }),
      reuseRuntime: request.flow.reuseRuntime,
    });
    prompts[id] = request.prompt;
    if (context !== undefined) {
      contexts.push(
        readFileSync(join(context.source, "manifest.json"), "utf8"),
      );
    }
    if (
      options.cancelSpecialists === true &&
      (id === "correctness" || id === "tests")
    ) {
      await new Promise<void>((resolveAbort) => {
        request.signal.addEventListener("abort", () => resolveAbort(), {
          once: true,
        });
      });
      request.signal.throwIfAborted();
    }
    const socket = hostIpcSocket(request);
    if (id === "router") {
      if (options.routerFails === true) throw new Error("router unavailable");
      await submitItems(socket, [
        {
          requestId: "router-plan",
          item: {
            kind: "plan",
            plan: {
              version: 1,
              decision: "run",
              risk: "medium",
              roles:
                options.invalidRouterPlan === true
                  ? [
                      {
                        role: "correctness",
                        mandatory: true,
                        reason: "runtime behavior",
                        budget: "medium",
                      },
                      {
                        role: "correctness",
                        mandatory: true,
                        reason: "duplicate role",
                        budget: "medium",
                      },
                    ]
                  : (options.routerRoles ?? ["correctness", "tests"]).map(
                      (role) => ({
                        role,
                        mandatory: true,
                        reason: `${role} review`,
                        budget: "medium",
                      }),
                    ),
              judgeRequired: true,
              context: {
                mode: "repository",
                needsBase: false,
                reason: "trace behavior",
              },
              skipReason: null,
            },
          },
        },
      ]);
      return stageOutcome(request, id, undefined, options.writeDiagnostics);
    }
    if (id === "correctness") {
      const turns = (resumeCounts.get(id) ?? 0) + 1;
      resumeCounts.set(id, turns);
      if (
        options.resumeCorrectness === true &&
        request.flow.resume === undefined
      ) {
        return stageOutcome(
          request,
          id,
          "correctness-session",
          options.writeDiagnostics,
        );
      }
      const finding = {
        kind: "finding",
        path: "src/sample.ts",
        line: 3,
        lineEnd: 3,
        severity: "high",
        category: "correctness",
        title: "Return subtraction instead of addition",
        body: options.longCorrectnessBody
          ? "x".repeat(MAX_FINDING_CHARS)
          : "The changed return value computes the wrong result; token=ghp_123456789012345678901234567890123456",
        evidence: ["src/sample.ts:3"],
        confidence: 0.95,
      };
      const findings: Array<{ requestId: string; item: unknown }> = [
        {
          requestId: "correctness-summary",
          item: {
            kind: "summary",
            summary: "The arithmetic operation regressed.",
          },
        },
        { requestId: "correctness-finding-1", item: finding },
      ];
      if (request.flow.resume === undefined) {
        findings.push({
          requestId: "correctness-finding-2",
          item: {
            ...finding,
            body: "Lower confidence duplicate.",
            confidence: 0.7,
          },
        });
      }
      await submitItems(socket, findings);
      return stageOutcome(request, id, undefined, options.writeDiagnostics);
    }
    if (id === "tests") {
      const items: Array<{ requestId: string; item: unknown }> = [
        {
          requestId: "tests-summary",
          item: {
            kind: "summary",
            summary: "No regression test catches the arithmetic change.",
          },
        },
      ];
      for (
        let index = 0;
        index < (options.findingsPerSpecialist ?? 0);
        index += 1
      ) {
        items.push({
          requestId: `tests-finding-${index + 1}`,
          item: {
            kind: "finding",
            path: "src/sample.ts",
            line: 3,
            lineEnd: 3,
            severity: "low",
            category: "tests",
            title: `Tests finding ${index + 1}`,
            body: `Concrete test gap ${index + 1}.`,
            evidence: ["src/sample.ts:3"],
            confidence: 0.7,
          },
        });
      }
      await submitItems(socket, items);
      return stageOutcome(request, id, undefined, options.writeDiagnostics);
    }
    if (
      id !== "judge" &&
      REVIEW_SPECIALIST_ROLES.includes(id as ReviewSpecialistRole)
    ) {
      const role = id as ReviewSpecialistRole;
      const items: Array<{ requestId: string; item: unknown }> = [
        {
          requestId: `${id}-summary`,
          item: {
            kind: "summary",
            summary: `${id} review completed.`,
          },
        },
      ];
      for (
        let index = 0;
        index < (options.findingsPerSpecialist ?? 0);
        index += 1
      ) {
        items.push({
          requestId: `${id}-finding-${index + 1}`,
          item: {
            kind: "finding",
            path: "src/sample.ts",
            line: 3,
            lineEnd: 3,
            severity: "low",
            category: role,
            title: `${id} finding ${index + 1}`,
            body: `Concrete ${role} issue ${index + 1}.`,
            evidence: ["src/sample.ts:3"],
            confidence: 0.7,
          },
        });
      }
      await submitItems(socket, items);
      return stageOutcome(request, id, undefined, options.writeDiagnostics);
    }
    if (id === "judge") {
      const candidates = candidateFiles(request) as Array<{
        candidateId: string;
        role: string;
        path: string;
        line: number;
        lineEnd: number;
        severity: string;
        title: string;
        body: string;
        evidence: string[];
        confidence: number;
      }>;
      judgeCandidateCount = candidates.length;
      const acceptedCandidates = options.acceptOnlyFirstCandidate
        ? candidates.slice(0, 1)
        : candidates;
      const rejectedCandidates = options.acceptOnlyFirstCandidate
        ? candidates.slice(1)
        : [];
      await submitItems(socket, [
        {
          requestId: "judge-report",
          item: {
            kind: "report",
            report: {
              version: 1,
              summary: "One validated correctness defect remains.",
              accepted: acceptedCandidates.map((candidate) => ({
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
              })),
              rejected: rejectedCandidates.map((candidate) => ({
                candidateId: candidate.candidateId,
                reason: "low_impact",
                detail:
                  "Fixture rejects extra candidates to keep publication bounded.",
              })),
              coverage: {
                degraded: options.routerFails === true,
                missingRoles: [],
                notes: options.routerFails ? "router fallback" : "",
              },
            },
          },
        },
      ]);
      return stageOutcome(request, id, undefined, options.writeDiagnostics);
    }
    throw new Error(`unexpected stage ${id}`);
  };

  return {
    planPromise,
    prepareCalls,
    materializeCalls,
    prompts,
    shares,
    calls,
    writes,
    contexts,
    runtimeEvents,
    sourceFilesReads,
    temp,
    get judgeCandidateCount() {
      return judgeCandidateCount;
    },
    async run(overrides: Partial<Parameters<typeof runPrReviewMulti>[0]> = {}) {
      return await runPrReviewMulti({
        root: resolve(import.meta.dir, ".."),
        flowId: "pr-review-multi",
        plan: await planPromise,
        settings: parseRepositorySettings({
          INPUT_AGENT_BACKEND: "codebuddy",
          INPUT_CODEBUDDY_MODEL: "deepseek-v4.1-flash",
        }),
        inputs: {},
        context: createMockContext({
          eventName: "pull_request",
          eventAction: "opened",
          isPR: true,
          entityNumber: 7,
          payload: { repository: { default_branch: "codex" } } as never,
        }),
        octokit,
        githubToken: "fixture-token",
        cwd: temp,
        tempRoot: temp,
        signal: new AbortController().signal,
        runtimeHooks: {
          onPrepared: (prepared) => {
            runtimeEvents.push("prepared");
            if (options.warmRuntime === true) {
              const bin = join(prepared.runtimeRoot, "runtime", "bin");
              mkdirSync(bin, { recursive: true });
              writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 0\n", {
                mode: 0o700,
              });
            }
          },
          onStage: (stageId) => runtimeEvents.push(`stage:${stageId}`),
          onPublished: (outcome) =>
            runtimeEvents.push(`published:${outcome.status}`),
        },
        prepareState: async () => {
          prepareCalls.value += 1;
          return { sourceSnapshot: source, reviewSnapshot: source };
        },
        materializeArtifacts: async ({ workspaceRoot }) => {
          materializeCalls.value += 1;
          const headPath = join(workspaceRoot, "workspace");
          const reviewPath = join(workspaceRoot, "review");
          mkdirSync(headPath);
          mkdirSync(reviewPath);
          writeFileSync(join(headPath, "AGENTS.md"), "review rules\n");
          mkdirSync(join(headPath, "src"));
          writeFileSync(
            join(headPath, "src/sample.ts"),
            "export function add(a: number, b: number) {\n  return a - b;\n}\n",
          );
          writeFileSync(join(reviewPath, "changes.diff"), source.diff);
          return {
            version: 1,
            root: workspaceRoot,
            headPath,
            basePath: null,
            reviewPath,
            repository: source.repository.fullName,
            number: source.number,
            headSha: source.headSha,
            baseSha: source.baseSha,
            changedFiles: 1,
            snapshotEntries: 2,
            snapshotBytes: 100,
            diffBytes: source.diffBytes,
            allowedTools: [],
            materializedScopes: ["head", "diff"],
          };
        },
        revalidateSnapshot: async () => {},
        runManaged,
        ...overrides,
      });
    },
  };
}

describe.skipIf(!linux)("pr-review-multi host pipeline", () => {
  test("writes a top-level stage index with unique Agent directories", async () => {
    const fixture = harness({ writeDiagnostics: true });
    await fixture.run();

    const indexPath = join(fixture.temp, "agent-diagnostics", "stages.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8")) as {
      schemaVersion: number;
      stages: Array<Record<string, unknown>>;
    };
    expect(index.schemaVersion).toBe(1);
    expect(index.stages.map((stage) => stage.stageId)).toEqual([
      "router",
      "correctness",
      "tests",
      "judge",
    ]);
    expect(index.stages.map((stage) => stage.agentName)).toEqual([
      "router",
      "correctness",
      "tests",
      "judge",
    ]);
    for (const stage of index.stages) {
      expect(stage).toMatchObject({
        status: "success",
        backend: "codebuddy",
        model: "fixture-model",
        route: "fixture-route",
      });
      expect(String(stage.directory).startsWith("agent-diagnostics-")).toBe(
        true,
      );
    }
    expect(new Set(index.stages.map((stage) => stage.directory)).size).toBe(4);
  }, 30_000);

  test("retains failed-stage status in the top-level stage index", async () => {
    const fixture = harness({
      writeDiagnostics: true,
      failDiagnosticsStage: "judge",
    });
    await fixture.run().catch(() => undefined);

    const indexPath = join(fixture.temp, "agent-diagnostics", "stages.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8")) as {
      stages: Array<Record<string, unknown>>;
    };
    expect(index.stages.map((stage) => stage.stageId)).toEqual([
      "router",
      "correctness",
      "tests",
      "judge",
    ]);
    expect(
      index.stages.find((stage) => stage.stageId === "judge")?.status,
    ).toBe("failure");
    expect(
      String(
        index.stages.find((stage) => stage.stageId === "judge")?.directory,
      ).startsWith("agent-diagnostics-"),
    ).toBe(true);
  }, 30_000);

  test("runs Router, isolated specialists, Context-backed Judge, and one publisher", async () => {
    const fixture = harness();
    const result = await fixture.run();
    expect(result.publicationStatus).toBe("published");
    expect(fixture.prepareCalls.value).toBe(1);
    expect(fixture.materializeCalls.value).toBe(1);
    expect(fixture.calls).toEqual(["router", "correctness", "tests", "judge"]);
    expect(fixture.runtimeEvents[0]).toBe("prepared");
    expect(fixture.runtimeEvents.at(-1)).toBe("published:published");
    expect(
      new Set(
        fixture.runtimeEvents.filter((event) => event.startsWith("stage:")),
      ),
    ).toEqual(
      new Set([
        "stage:router",
        "stage:correctness",
        "stage:tests",
        "stage:judge",
      ]),
    );
    expect(new Set(fixture.shares.map((share) => share.taskRoot)).size).toBe(4);
    expect(new Set(fixture.shares.map((share) => share.homeRoot)).size).toBe(4);
    expect(new Set(fixture.shares.map((share) => share.socket)).size).toBe(4);
    expect(new Set(fixture.shares.map((share) => share.runtimeRoot)).size).toBe(
      1,
    );
    expect(new Set(fixture.shares.map((share) => share.head)).size).toBe(1);
    expect(new Set(fixture.shares.map((share) => share.review)).size).toBe(1);
    expect(
      fixture.shares.find((share) => share.stage === "judge")?.context,
    ).toBeDefined();
    expect(
      fixture.shares.find((share) => share.stage === "correctness")?.context,
    ).toBeUndefined();
    expect(fixture.prompts.router).not.toContain("return a - b");
    expect(fixture.prompts.router).not.toContain("maxSpecialists");
    expect(fixture.prompts.router).not.toContain("at most two");
    expect(fixture.prompts.router).not.toContain("Do not select all seven");
    expect(fixture.prompts.router).not.toContain("\\n");
    expect(fixture.prompts.router).not.toContain('"lineRanges"');
    expect(fixture.prompts.correctness).not.toContain('"lineRanges"');
    expect(fixture.prompts.judge).toContain("/agent/context/manifest.json");
    expect(fixture.prompts.judge).not.toContain(
      "Return subtraction instead of addition",
    );
    expect(fixture.writes).toHaveLength(1);
    expect(fixture.writes[0]?.commit_id).toBe("b".repeat(40));
    const comments = fixture.writes[0]?.comments as Array<
      Record<string, unknown>
    >;
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      path: "src/sample.ts",
      line: 3,
    });
    expect(String(comments[0]?.body)).toContain(
      "Return subtraction instead of addition",
    );
    expect(String(comments[0]?.body)).toContain("Evidence:");
    expect(JSON.stringify(fixture.writes[0])).not.toContain(
      "ghp_123456789012345678901234567890123456",
    );
    expect(result.stageSnapshots.map((stage) => stage.stageId)).toEqual([
      "router",
      "correctness",
      "tests",
      "judge",
    ]);
    expect(fixture.sourceFilesReads.value).toBe(1);
    expect(readdirSync(fixture.temp)).toEqual([]);
  }, 30_000);

  test("bounds composed findings when a valid specialist body reaches the limit", async () => {
    const fixture = harness({ longCorrectnessBody: true });
    const result = await fixture.run();
    expect(result.publicationStatus).toBe("published");
    const comments = fixture.writes[0]?.comments as Array<
      Record<string, unknown>
    >;
    expect(comments).toHaveLength(1);
    expect(String(comments[0]?.body).length).toBeLessThanOrEqual(
      MAX_FINDING_CHARS,
    );
    expect(String(comments[0]?.body)).toContain(
      "Return subtraction instead of addition",
    );
  }, 30_000);

  test("runs all selected specialists and exceeds the former 24-candidate budget", async () => {
    const fixture = harness({
      routerRoles: REVIEW_SPECIALIST_ROLES,
      findingsPerSpecialist: 4,
      acceptOnlyFirstCandidate: true,
    });
    const result = await fixture.run();
    expect(result.publicationStatus).toBe("published");
    expect(fixture.calls).toHaveLength(REVIEW_SPECIALIST_ROLES.length + 2);
    expect(fixture.calls[0]).toBe("router");
    expect(fixture.calls.at(-1)).toBe("judge");
    for (const role of REVIEW_SPECIALIST_ROLES) {
      expect(fixture.calls).toContain(role);
    }
    expect(fixture.judgeCandidateCount).toBe(25);
    expect(fixture.writes).toHaveLength(1);
    expect(fixture.writes[0]?.comments).toHaveLength(1);
  }, 30_000);

  test("records deterministic Correctness plus Tests fallback when Router fails", async () => {
    const fixture = harness({ routerFails: true });
    const result = await fixture.run();
    expect(result.publicationStatus).toBe("published");
    expect(fixture.calls).toEqual(["router", "correctness", "tests", "judge"]);
    expect(
      fixture.shares
        .filter((share) => share.stage !== "router")
        .map((share) => share.reuseRuntime),
    ).toEqual([false, true, true]);
    expect(fixture.contexts[0]).toContain('"degraded": true');
    expect(fixture.contexts[0]).toContain("Router fallback");
    expect(fixture.contexts[0]).toContain('"correctness"');
    expect(fixture.contexts[0]).toContain('"tests"');
  }, 30_000);

  test("uses deterministic fallback when Router submits an invalid plan", async () => {
    const fixture = harness({ invalidRouterPlan: true });
    const result = await fixture.run();
    expect(result.publicationStatus).toBe("published");
    expect(fixture.calls).toEqual(["router", "correctness", "tests", "judge"]);
    expect(fixture.contexts[0]).toContain('"degraded": true');
  }, 30_000);

  test("allows exactly one resume to complete a missing specialist result", async () => {
    const fixture = harness({ resumeCorrectness: true });
    const result = await fixture.run();
    expect(result.publicationStatus).toBe("published");
    expect(
      fixture.calls.filter((stage) => stage === "correctness"),
    ).toHaveLength(2);
    expect(
      result.stageSnapshots.find((stage) => stage.stageId === "correctness")
        ?.resumeCount,
    ).toBe(1);
  }, 30_000);

  test("times out a stage, fails closed, and removes the review run root", async () => {
    const fixture = harness();
    let reviewRoot = "";
    const failure = await fixture
      .run({
        stageTimeoutMs: 25,
        runManaged: async (request) => {
          if (request.flow === undefined) throw new Error("missing flow");
          reviewRoot = dirname(dirname(request.flow.taskRoot));
          await new Promise<void>((resolveAbort) => {
            request.signal.addEventListener("abort", () => resolveAbort(), {
              once: true,
            });
          });
          request.signal.throwIfAborted();
          return outcome("timeout");
        },
      })
      .catch((error) => error);
    expect((failure as PrReviewMultiFailure).name).toBe("PrReviewMultiFailure");
    expect(reviewRoot).not.toBe("");
    expect(existsSync(reviewRoot)).toBe(false);
  }, 30_000);

  test("cancels warm concurrent specialists on timeout and cleans frozen Context", async () => {
    const fixture = harness({
      warmRuntime: true,
      cancelSpecialists: true,
    });
    const failure = await fixture
      .run({ stageTimeoutMs: 150 })
      .catch((error) => error);
    expect((failure as PrReviewMultiFailure).name).toBe("PrReviewMultiFailure");
    expect(fixture.calls[0]).toBe("router");
    expect(new Set(fixture.calls.slice(1))).toEqual(
      new Set(["correctness", "tests"]),
    );
    expect(
      fixture.shares
        .filter((share) => share.stage !== "router")
        .map((share) => share.reuseRuntime),
    ).toEqual([true, true]);
    expect(readdirSync(fixture.temp)).toEqual([]);
  }, 30_000);
});
