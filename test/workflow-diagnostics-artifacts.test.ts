import { FullSession } from "../src/diagnostics/full-session";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";

import {
  WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME,
  WORKFLOW_DIAGNOSTICS_OUTPUT_PREVIEW_BYTES,
  WORKFLOW_DIAGNOSTICS_MAX_TOTAL_BYTES,
  writeWorkflowDiagnosticsArtifact,
  writeWorkflowDiagnosticsBestEffort,
  type WorkflowAttemptDiagnosticSource,
  type WorkflowDiagnosticsBuildInput,
  type WorkflowDiagnosticsManifestContext,
} from "../src/flows/workflow-diagnostics-artifacts";
import { NodeResultStore } from "../src/flows/node-result-store";
import type { WorkflowRunResult } from "../src/flows/workflow-runtime";
import { canonicalWorkflowPlanJson } from "../src/flows/workflow-plan";
import type {
  WorkflowNodePlan,
  WorkflowPlan,
} from "../src/flows/workflow-plan";
import type { CommandDiagnostic } from "../src/diagnostics/command-diagnostics";
import type { DelegationEvidence } from "../src/diagnostics/delegation";
import type { NodeResultMcpDiagnosticEvent } from "../src/flows/node-result-mcp";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const FIXED_TIME = new Date("2026-03-04T05:06:07.000Z");

interface Fixture {
  readonly root: string;
  readonly runRoot: string;
  readonly diagnosticsRoot: string;
  readonly store: NodeResultStore;
  readonly plan: WorkflowPlan;
  readonly run: WorkflowRunResult;
  readonly manifest: WorkflowDiagnosticsManifestContext;
  readonly sources: readonly WorkflowAttemptDiagnosticSource[];
}

function activation(result = true) {
  return Object.freeze({
    evaluated: true,
    result,
    evaluatedAt: new Date().toISOString(),
    reason: result ? "always" : "when",
    conditionDigest: null,
  });
}

function planNode(
  id: string,
  type: WorkflowNodePlan["type"],
): WorkflowNodePlan {
  return Object.freeze({
    id,
    type,
    outputs: Object.freeze({
      result: Object.freeze({
        name: "result",
        contractId: "diagnostic-result@1",
        canonical: true,
        rootType: "object",
        pathTypes: Object.freeze({}),
      }),
    }),
    dependencies: Object.freeze([]),
  }) as unknown as WorkflowNodePlan;
}

function nodeTypeForId(id: string): WorkflowNodePlan["type"] {
  if (id === "compile-review-report") return "reduce";
  if (id === "publish-review") return "publish";
  return "agent";
}

function buildPlan(ids: readonly string[]): WorkflowPlan {
  const nodes = ids.map((id) => planNode(id, nodeTypeForId(id)));
  return {
    format: "workflow-plan@1",
    schemaVersion: 2,
    workflowId: "pr-review",
    workflowVersion: 2,
    runtime: "linux-bubblewrap",
    scope: ["head", "diff"],
    snapshotPolicy: "once",
    execution: {
      mode: "serial-topological",
      order: "declaration",
      failFast: true,
    },
    nodes,
    evaluationOrder: ids,
    publications: [],
    limits: {
      maxNodes: 32,
      maxEdges: 256,
      maxOutputsPerNode: 16,
      maxContextBytes: 2 * 1024 * 1024,
      workflowTimeoutSeconds: 7_200,
    },
    digest: `sha256:${"1".repeat(64)}`,
  } as unknown as WorkflowPlan;
}

function manifest(): WorkflowDiagnosticsManifestContext {
  return Object.freeze({
    trigger: Object.freeze({
      kind: "pull-request-opened",
      identity: "event-1",
    }),
    repository: Object.freeze({ id: 101, fullName: "test-owner/test-repo" }),
    pullRequestNumber: 7,
    snapshot: Object.freeze({
      snapshotId: "snapshot-1",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      diffDigest: `sha256:${"2".repeat(64)}`,
    }),
    models: Object.freeze({ main: "openai/gpt-test", subagent: null }),
    route: "gateway",
  });
}

async function createRun(input: {
  readonly root: string;
  readonly ids: readonly string[];
  readonly status?: "succeeded" | "failed" | "cancelled";
  readonly failure?: WorkflowRunResult["failure"];
  readonly maxParallelNodes?: number;
  readonly serial?: boolean;
}): Promise<Fixture> {
  const runRoot = join(input.root, "run");
  const diagnosticsRoot = join(input.root, "artifacts");
  const store = new NodeResultStore({
    runRoot,
    workflowRunId: "run-123",
    workflowId: "pr-review",
    workflowVersion: 2,
  });
  const plan = buildPlan(input.ids);
  for (const id of input.ids) {
    await store.createNode({
      nodeId: id,
      nodeType: nodeTypeForId(id),
      dependencies: [],
    });
  }
  await store.markReady("router", activation(true));
  await store.beginAttempt("router", { kind: "initial", backend: "codex" });
  await store.finalizeSucceeded("router", {
    attemptIndex: 1,
    outputs: [
      {
        name: "result",
        contract: "diagnostic-result@1",
        canonical: true,
        value: {
          selection: { tests: true },
          token: "super-secret-token",
          body: "raw model body",
        },
      },
    ],
  });
  await store.skip("review-tests", activation(false));
  await store.markReady("review-failed", activation(true));
  await store.beginAttempt("review-failed", {
    kind: "initial",
    backend: "codex",
  });
  await store.fail("review-failed", {
    error: {
      code: "NODE_EXECUTION_FAILED",
      phase: "execution",
      message: "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      retryable: true,
      issues: [],
    },
  });
  await store.markReady("review-cancelled", activation(true));
  await store.beginAttempt("review-cancelled", {
    kind: "initial",
    backend: "codex",
  });
  await store.cancel("review-cancelled", {
    error: {
      code: "WORKFLOW_CANCELLED",
      phase: "host",
      message: "cancelled",
      retryable: false,
      issues: [],
    },
  });
  await store.markReady("judge", activation(true));
  await store.beginAttempt("judge", { kind: "initial", backend: "codex" });
  await store.fail("judge", {
    error: {
      code: "NODE_EXECUTION_FAILED",
      phase: "execution",
      message: "retry",
      retryable: true,
      issues: [],
    },
  });
  await store.beginAttempt("judge", { kind: "retry", backend: "codex" });
  await store.recordResume("judge");
  await store.finalizeSucceeded("judge", {
    attemptIndex: 2,
    outputs: [
      {
        name: "result",
        contract: "diagnostic-result@1",
        canonical: true,
        value: { accepted: 2 },
      },
    ],
  });
  await store.markReady("compile-review-report", activation(true));
  await store.beginAttempt("compile-review-report", {
    kind: "initial",
    backend: null,
  });
  await store.finalizeSucceeded("compile-review-report", {
    attemptIndex: 1,
    outputs: [
      {
        name: "result",
        contract: "diagnostic-result@1",
        canonical: true,
        value: { findings: [] },
      },
    ],
  });
  await store.markReady("publish-review", activation(true));
  await store.beginAttempt("publish-review", {
    kind: "initial",
    backend: null,
  });
  await store.finalizeSucceeded("publish-review", {
    attemptIndex: 1,
    outputs: [
      {
        name: "result",
        contract: "diagnostic-result@1",
        canonical: true,
        value: { status: "published" },
      },
    ],
  });
  const nodes = await Promise.all(input.ids.map((id) => store.readMeta(id)));
  const run = Object.freeze({
    version: 1,
    workflowRunId: "run-123",
    workflowId: "pr-review",
    workflowVersion: 2,
    planDigest: plan.digest,
    status: input.status ?? "failed",
    serial: input.serial ?? true,
    maxParallelNodes: input.maxParallelNodes ?? 1,
    route: Object.freeze({ backend: "codex", model: "openai/gpt-test" }),
    startedAt: "2026-03-04T05:06:07.000Z",
    finishedAt: "2026-03-04T05:07:07.000Z",
    durationMs: 60_000,
    executedNodeIds: Object.freeze(
      input.ids.filter(
        (id) => !["review-tests", "review-pending"].includes(id),
      ),
    ),
    unstartedNodeIds: Object.freeze(
      input.ids.includes("review-pending") ? ["review-pending"] : [],
    ),
    contextManifest: null,
    nodes: Object.freeze(nodes),
    failure:
      input.failure ??
      Object.freeze({
        code: "NODE_EXECUTION_FAILED",
        phase: "execution",
        message: "failed",
        retryable: true,
        issues: Object.freeze([]),
      }),
    warnings: Object.freeze([]),
    cleanupErrors: Object.freeze([]),
  }) as unknown as WorkflowRunResult;
  return {
    root: input.root,
    runRoot,
    diagnosticsRoot,
    store,
    plan,
    run,
    manifest: manifest(),
    sources: [
      {
        nodeId: "router",
        attempt: 1,
        runtime: {
          backend: "codex",
          modelRole: "main",
          model: "openai/gpt-test",
          route: "gateway",
          cliVersion: "1.2.3",
        },
        hostLog: ["router started", "token=super-secret-token"],
        commands: [
          command(
            "bun test",
            "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789",
          ),
        ],
        events: [{ type: "completed", status: "success" }],
        result: {
          status: "success",
          finalText: "raw response body",
          access_token: "super-secret-token",
        },
        gateway: [
          {
            role: "main",
            provider: "openai",
            model: "openai/gpt-test",
            host: "gateway.local",
            method: "POST",
            path: "/v1/responses",
            status: 200,
          },
        ],
        delegation: delegationEvidence(),
        resultMcp: resultMcpEvents(),
        native: [
          {
            type: "event",
            prompt: "do not keep this prompt",
            content: "raw model body",
            status: "ok",
          },
        ],
      },
      {
        nodeId: "publish-review",
        attempt: 1,
        publication: {
          status: "published",
          publicationKey: `sha256:${"3".repeat(64)}`,
          commitId: HEAD_SHA,
        },
      },
    ],
  };
}

function command(command: string, stdoutTail: string): CommandDiagnostic {
  return Object.freeze({
    backend: "codex",
    id: "cmd-1",
    tool: "shell",
    command,
    exitCode: 0,
    status: "success",
    completed: true,
    stdoutTail,
    stderrTail: "",
    stdoutBytes: stdoutTail.length,
    stderrBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
  });
}

function delegationEvidence(): DelegationEvidence {
  return Object.freeze({
    schemaVersion: 1,
    spawnCalls: Object.freeze([
      Object.freeze({
        seq: 1,
        receiverThreadIds: Object.freeze(["thread-2"]),
        receiverAgents: Object.freeze(["agent-2"]),
        status: "completed",
      }),
    ]),
    childCompletions: Object.freeze([
      Object.freeze({ threadId: "thread-2", status: "completed" }),
    ]),
    markers: Object.freeze({ parentMain: true, parentSubagent: true }),
  });
}

function resultMcpEvents(): readonly NodeResultMcpDiagnosticEvent[] {
  return Object.freeze([
    Object.freeze({
      type: "finalize" as const,
      at: "2026-03-04T05:06:08.000Z",
      phase: "succeeded" as const,
      operation: "submit",
      revision: 1,
    }),
    Object.freeze({
      type: "resume" as const,
      at: "2026-03-04T05:06:09.000Z",
      phase: "started" as const,
      resumeCount: 1,
    }),
  ]);
}

function buildInput(
  fixture: Fixture,
  overrides: Partial<WorkflowDiagnosticsBuildInput> = {},
): WorkflowDiagnosticsBuildInput {
  return {
    diagnosticsRoot: fixture.diagnosticsRoot,
    artifactBuildId: "build-1",
    mode: "summary",
    plan: fixture.plan,
    run: fixture.run,
    resultReader: fixture.store,
    manifest: fixture.manifest,
    sources: fixture.sources,
    secrets: ["super-secret-token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    clock: { now: () => FIXED_TIME },
    ...overrides,
  };
}

function allFiles(root: string): string[] {
  const result: string[] = [];
  for (const name of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, name.name);
    if (name.isDirectory()) result.push(...allFiles(path));
    else result.push(path);
  }
  return result.sort();
}

function readTree(root: string): Record<string, string> {
  return Object.fromEntries(
    allFiles(root).map((path) => [
      relative(root, path).replaceAll("\\", "/"),
      readFileSync(path, "utf8"),
    ]),
  );
}

const IDS = [
  "router",
  "review-tests",
  "review-failed",
  "review-cancelled",
  "judge",
  "compile-review-report",
  "publish-review",
  "review-pending",
] as const;

async function fixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "workflow-diagnostics-"));
  roots.push(root);
  return await createRun({ root, ids: IDS });
}

describe("workflow diagnostics artifacts", () => {
  test("builds the stable summary artifact matrix and ordered stages", async () => {
    const f = await fixture();
    const result = await writeWorkflowDiagnosticsArtifact(buildInput(f));
    const read = readTree(result.diagnosticDir);
    const names = Object.keys(read);

    expect(result.mode).toBe("summary");
    expect(result.artifactNames).toEqual([...result.artifactNames].sort());
    expect(result.artifactNames).toEqual(
      expect.arrayContaining([
        "workflow.json",
        "stages.json",
        "summary.md",
        "nodes/router/meta.json",
        "nodes/router/result.json",
        "nodes/router/diagnostics/attempt-1/agent.json",
        "nodes/router/diagnostics/attempt-1/commands.jsonl",
        "nodes/router/diagnostics/attempt-1/events.jsonl",
        "nodes/router/diagnostics/attempt-1/result.json",
        "nodes/router/diagnostics/attempt-1/gateway.jsonl",
        "nodes/router/diagnostics/attempt-1/delegation.json",
        "nodes/router/diagnostics/attempt-1/result-mcp.jsonl",
        "nodes/review-tests/meta.json",
        "nodes/review-failed/meta.json",
        "nodes/review-cancelled/meta.json",
        "nodes/judge/meta.json",
        "nodes/judge/diagnostics/attempt-1/agent.json",
        "nodes/judge/diagnostics/attempt-2/agent.json",
        "nodes/compile-review-report/meta.json",
        "nodes/publish-review/meta.json",
        "nodes/publish-review/diagnostics/attempt-1/publication.json",
        "nodes/review-pending/meta.json",
      ]),
    );
    expect(names).not.toContain(
      "nodes/router/diagnostics/attempt-1/native.jsonl",
    );
    expect(
      names.filter((name) => name.startsWith("nodes/review-tests/")),
    ).toEqual(["nodes/review-tests/meta.json"]);
    expect(
      names.some((name) =>
        name.startsWith("nodes/compile-review-report/diagnostics/"),
      ),
    ).toBe(false);
    const stages = JSON.parse(read["stages.json"]!) as {
      status: string;
      nodes: Array<{
        nodeId: string;
        status: string;
        currentAttempt: number | null;
        backend: string | null;
        modelRole: string | null;
        model: string | null;
        route: string | null;
        cliVersion: string | null;
      }>;
    };
    expect(stages.status).toBe("incomplete");
    expect(stages.nodes.map(({ nodeId }) => nodeId)).toEqual([...IDS]);
    expect(stages.nodes.map(({ status }) => status)).toEqual([
      "succeeded",
      "skipped",
      "failed",
      "cancelled",
      "succeeded",
      "succeeded",
      "succeeded",
      "pending",
    ]);
    expect(
      stages.nodes.find(({ nodeId }) => nodeId === "judge")?.currentAttempt,
    ).toBe(2);
    const summary = read["summary.md"]!;
    expect(JSON.parse(read["workflow.json"]!)).toMatchObject({
      maxParallelNodes: 1,
      serial: true,
    });
    expect(summary).toContain("Plan digest: sha256:");
    expect(summary).toContain("Mode: summary");
    expect(summary).toContain("Gateway requests: main=1 subagent=0");
    expect(summary).toContain("Node concurrency: max=1 serial=yes");
    expect(summary).toContain("Delegation: spawns=1 completions=1");
    expect(summary).toContain("Result MCP: finalize=1 resume=1");
    expect(summary).toContain("published key=sha256:");
    expect(summary).toContain("judge (agent) status=succeeded");
    expect(summary).toContain("resumes=1");
    expect(summary).toContain("review-tests (agent) status=skipped");
    expect(summary).toContain("reason=when");
    expect(summary).toContain("## Recent test commands");
    expect(summary).toContain("bun test | status=success | exit=0");
    expect(summary).toContain("review-pending (agent) status=pending");
    expect(summary).toContain("Phase: execution");
    expect(summary).toContain("Code: NODE_EXECUTION_FAILED");
    expect(summary).toContain("## Artifacts");
  });
  test("records non-serial concurrency in workflow.json and summary.md", async () => {
    const root = mkdtempSync(join(tmpdir(), "workflow-diagnostics-parallel-"));
    roots.push(root);
    const fixture = await createRun({
      root,
      ids: IDS,
      maxParallelNodes: 2,
      serial: false,
      failure: null,
    });
    const result = await writeWorkflowDiagnosticsArtifact(buildInput(fixture));
    const workflow = JSON.parse(
      readFileSync(join(result.diagnosticDir, "workflow.json"), "utf8"),
    ) as Record<string, unknown>;
    const summary = readFileSync(
      join(result.diagnosticDir, "summary.md"),
      "utf8",
    );
    expect(workflow).toMatchObject({ maxParallelNodes: 2, serial: false });
    expect(summary).toContain("Node concurrency: max=2 serial=no");
  });

  test("full preserves ordered turns, sharded session bodies and exact GitHub redaction", async () => {
    const f = await fixture();
    const token = "super-secret-token";
    const auth = Buffer.from("x-access-token:" + token).toString("base64");
    const session = new FullSession(
      join(f.diagnosticsRoot, ".."),
      "router",
      1,
      [token],
    );
    const message =
      "upstream 错误: Authorization: Bearer sk-example\nJWT eyJabcdefghi.payload";
    const turns = ["initial", "resume"].map((kind) => {
      session.observe("mcp.lifecycle", { phase: "opened" });
      session.observe("user", { content: kind });
      const error = {
        type: "error",
        message,
        reasoning: "private fixture",
        tool: { input: token, output: auth },
        [token]: kind,
      };
      session.observe("native", error);
      if (kind === "initial")
        session.observe("native", { text: "z".repeat(5 * 1024 * 1024) });
      return {
        native: [error],
        events: [{ message, kind }],
        result: { finalText: kind, token, authorization: "Basic " + auth },
      };
    });
    const artifact = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        mode: "full",
        sources: [{ nodeId: "router", attempt: 1, turns, session }],
      }),
    );
    const root = join(
      artifact.diagnosticDir,
      "nodes/router/diagnostics/attempt-1",
    );
    const read = (path: string) => readFileSync(join(root, path), "utf8");
    const index = JSON.parse(read("turns.json")).turns;
    expect(index[0].files).toEqual(["session.jsonl", "session-2.jsonl"]);
    expect(index[1].dir).toBe("resume");
    let seq = 0;
    for (const { dir, files, kind } of index) {
      for (const file of files)
        for (const line of read(join(dir, file)).trim().split("\n")) {
          const record = JSON.parse(line);
          expect(record.seq).toBe(++seq);
          expect(record.turnKind).toBe(kind);
          if (record.source === "user") expect(record.data.content).toBe(kind);
        }
      expect(JSON.parse(read(join(dir, "native.jsonl"))).message).toBe(message);
      expect(JSON.parse(read(join(dir, "events.jsonl"))).kind).toBe(kind);
      expect(JSON.parse(read(join(dir, "result.json"))).finalText).toBe(kind);
    }
    expect(seq).toBe(7);
    for (const path of allFiles(artifact.diagnosticDir)) {
      const content = readFileSync(path, "utf8");
      expect(content).not.toContain(token);
      expect(content).not.toContain(auth);
      expect(content).not.toContain("[REDACTED_BODY]");
    }
  });

  test("marks a failed session spool incomplete and still publishes other evidence", async () => {
    const f = await fixture();
    const session = new FullSession(
      join(f.diagnosticsRoot, "absent"),
      "router",
      1,
      [],
    );
    session.observe("user", { content: "missing" });
    const artifact = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        mode: "full",
        sources: [
          {
            nodeId: "router",
            attempt: 1,
            session,
            native: [{ type: "error", message: "still here" }],
          },
        ],
      }),
    );
    expect(artifact.complete).toBe(false);
    expect(readFileSync(artifact.summaryPath, "utf8")).toContain(
      "Artifact: incomplete",
    );
    expect(artifact.artifactNames).toContain(
      "nodes/router/diagnostics/attempt-1/native.jsonl",
    );
  });

  test("full mode adds native JSONL while summary mode omits it", async () => {
    const f = await fixture();
    const full = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, { mode: "full", artifactName: "full" }),
    );
    const native = readFileSync(
      join(
        full.diagnosticDir,
        "nodes/router/diagnostics/attempt-1/native.jsonl",
      ),
      "utf8",
    );
    expect(native).toContain('"status":"ok"');
    expect(native).toContain("do not keep this prompt");
    expect(native).toContain("raw model body");
    expect(full.artifactNames).toContain(
      "nodes/router/diagnostics/attempt-1/native.jsonl",
    );
  });

  test("full implement artifacts preserve native records and redact GitHub credentials", async () => {
    const f = await fixture();
    const workflowId = "implement";
    const artifact = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        mode: "full",
        plan: { ...f.plan, workflowId },
        run: { ...f.run, workflowId },
        sources: [
          {
            nodeId: "router",
            attempt: 1,
            native: [
              {
                type: "result",
                subtype: "success",
                session_id: "super-secret-token",
                prompt: "raw-prompt-fixture",
                result: "raw-result-fixture",
                response_body: "raw-http-fixture",
              },
              {
                type: "user",
                tool_events: [
                  {
                    type: "tool_result",
                    tool_use_id: "tool-42",
                    is_error: true,
                    content: "raw-tool-result",
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const native = readFileSync(
      join(
        artifact.diagnosticDir,
        "nodes/router/diagnostics/attempt-1/native.jsonl",
      ),
      "utf8",
    );
    expect(
      native
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        type: "result",
        subtype: "success",
        session_id: "[REDACTED]",
        prompt: "raw-prompt-fixture",
        result: "raw-result-fixture",
        response_body: "raw-http-fixture",
      },
      {
        type: "user",
        tool_events: [
          {
            type: "tool_result",
            tool_use_id: "tool-42",
            is_error: true,
            content: "raw-tool-result",
          },
        ],
      },
    ]);
  });

  test("includes correction commands after initial commands in the recent test summary", async () => {
    const f = await fixture();
    const artifact = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        sources: [
          {
            nodeId: "router",
            attempt: 1,
            commands: [1, 2, 3, 4].map((index) => ({
              command: `bun test initial-${index}.test.ts`,
              status: "success",
              exitCode: 0,
            })),
            resume: {
              commands: [
                {
                  command: "git status --short",
                  status: "success",
                  exitCode: 0,
                },
                {
                  command: "bun test correction-1.test.ts",
                  status: "failure",
                  exitCode: 1,
                  stderrTail: "assertion failed",
                },
                {
                  command: "bun test correction-2.test.ts",
                  status: "success",
                  exitCode: 0,
                },
              ],
            },
          },
        ],
      }),
    );
    const summary = readFileSync(artifact.summaryPath, "utf8");
    expect(
      summary.split("\n").filter((line) => line.startsWith("- bun test ")),
    ).toEqual([
      "- bun test initial-2.test.ts | status=success | exit=0",
      "- bun test initial-3.test.ts | status=success | exit=0",
      "- bun test initial-4.test.ts | status=success | exit=0",
      "- bun test correction-1.test.ts | status=failure | exit=1 | tail=assertion failed",
      "- bun test correction-2.test.ts | status=success | exit=0",
    ]);
  });

  test("reports incomplete, cancelled, and workflow-timeout stage status truthfully", async () => {
    const incomplete = await fixture();
    const incompleteResult = await writeWorkflowDiagnosticsArtifact(
      buildInput(incomplete, { artifactName: "incomplete-status" }),
    );
    expect(
      (
        JSON.parse(
          readFileSync(
            join(incompleteResult.diagnosticDir, "stages.json"),
            "utf8",
          ),
        ) as { status: string }
      ).status,
    ).toBe("incomplete");

    const cancelled = await fixture();
    const cancelledRun: WorkflowRunResult = {
      ...cancelled.run,
      status: "cancelled",
    };
    const cancelledResult = await writeWorkflowDiagnosticsArtifact(
      buildInput(cancelled, {
        artifactName: "cancelled-status",
        run: cancelledRun,
      }),
    );
    expect(
      (
        JSON.parse(
          readFileSync(
            join(cancelledResult.diagnosticDir, "stages.json"),
            "utf8",
          ),
        ) as { status: string }
      ).status,
    ).toBe("cancelled");

    const timedOut = await fixture();
    const timedOutRun: WorkflowRunResult = {
      ...timedOut.run,
      failure: {
        code: "WORKFLOW_TIMEOUT",
        phase: "host",
        message: "deadline",
        retryable: false,
        issues: [],
      },
    };
    const timedOutResult = await writeWorkflowDiagnosticsArtifact(
      buildInput(timedOut, {
        artifactName: "timed-out-status",
        run: timedOutRun,
      }),
    );
    expect(
      (
        JSON.parse(
          readFileSync(
            join(timedOutResult.diagnosticDir, "stages.json"),
            "utf8",
          ),
        ) as { status: string }
      ).status,
    ).toBe("timed_out");
  });

  test("redacts secrets and removes prompt/body/header fields from every artifact", async () => {
    const f = await fixture();
    const result = await writeWorkflowDiagnosticsArtifact(buildInput(f));
    const files = allFiles(result.diagnosticDir);
    const forbidden = [
      "super-secret-token",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "do not keep this prompt",
      "raw model body",
      "raw response body",
      "Authorization: Bearer",
    ];
    const offenders = files.filter((path) => {
      const content = readFileSync(path, "utf8");
      return forbidden.some((value) => content.includes(value));
    });

    expect(offenders).toEqual([]);
    expect(
      files.some((path) =>
        readFileSync(path, "utf8").includes("[REDACTED_BODY]"),
      ),
    ).toBe(true);
    expect(result.redactionCount).toBeGreaterThan(0);
  });

  test("redacts normalized sensitive keys and provider/private-key free text", async () => {
    const f = await fixture();
    const privateKey = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEprivatekeymaterial",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const openai = `sk-proj-${"A".repeat(40)}`;
    const anthropic = `sk-ant-${"B".repeat(32)}`;
    const envSecret = "ENV_EXACT_SECRET_123";
    const sources = f.sources.map((source) =>
      source.nodeId === "router"
        ? {
            ...source,
            hostLog: [
              privateKey,
              `Authorization: Bearer ${openai}`,
              `api_key=${anthropic}`,
              "Cookie: session=cookie-secret",
              "Set-Cookie: auth=cookie-secret",
              `env=${envSecret}`,
            ],
            events: [
              {
                type: "event",
                requestBody: { prompt: "hidden request" },
                responseHeaders: { Authorization: "Bearer hidden" },
                responseBody: "hidden response",
                apiKey: "hidden key",
                messages: [{ role: "user", content: "hidden message" }],
                prompt: "hidden prompt",
                itemBody: "hidden item",
              },
            ],
            native: [
              {
                type: "event",
                requestPayload: "hidden",
                setCookie: "hidden",
                text: "hidden text",
              },
            ],
            result: {
              requestBody: "hidden",
              responseHeaders: "hidden",
              responseBody: "hidden",
              apiKey: "hidden",
              messages: ["hidden"],
              safeStatus: "success",
            },
          }
        : source,
    );
    const result = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        mode: "summary",
        artifactName: "redaction-extra",
        sources,
        secrets: [envSecret],
      }),
    );
    const combined = allFiles(result.diagnosticDir)
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");

    for (const forbidden of [
      privateKey,
      "MIIEprivatekeymaterial",
      openai,
      anthropic,
      envSecret,
      "cookie-secret",
      "hidden request",
      "hidden response",
      "hidden key",
      "hidden message",
      "hidden prompt",
      "hidden item",
      "hidden text",
    ]) {
      expect(combined).not.toContain(forbidden);
    }
  });

  test("redacts a secret before a truncation boundary can split it", async () => {
    const f = await fixture();
    const secret = "BOUNDARY_SECRET_ABCDEFGHIJK";
    const sources = f.sources.map((source) =>
      source.nodeId === "router"
        ? {
            ...source,
            commands: [
              command("bun test", `${"x".repeat(53)}${secret}\nTAIL-LINE\n`),
            ],
          }
        : source,
    );
    const result = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        artifactName: "boundary-redaction",
        sources,
        secrets: [secret],
        limits: { commandTailBytes: 64 },
      }),
    );
    const commands = readFileSync(
      join(
        result.diagnosticDir,
        "nodes/router/diagnostics/attempt-1/commands.jsonl",
      ),
      "utf8",
    );

    expect(commands).not.toContain(secret);
    expect(commands).not.toContain("BOUNDARY_SECRET");
    expect(commands).toContain("TAIL-LINE");
  });

  test("writes successful output as one sanitized JSON document", async () => {
    const f = await fixture();
    const result = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, { artifactName: "exact-output" }),
    );
    const artifact = readFileSync(
      join(result.diagnosticDir, "nodes/router/result.json"),
      "utf8",
    );
    const parsed = JSON.parse(artifact) as Record<string, unknown>;

    expect(artifact.trimStart().startsWith("{")).toBe(true);
    expect(parsed).toMatchObject({
      body: "[REDACTED_BODY]",
      selection: { tests: true },
      token: "[REDACTED_BODY]",
    });
    expect(artifact).not.toContain("super-secret-token");
    expect(artifact).not.toContain("raw model body");
  });
  test("uses sanitized pretty bytes for compact-under-limit output previews", async () => {
    const f = await fixture();
    const run = structuredClone(f.run);
    const router = run.nodes.find(({ nodeId }) => nodeId === "router")!;
    const output = router.outputs.result!;
    const customSecret = "CUSTOM_OUTPUT_SECRET_ABCDEFGHIJK";
    const value = {
      items: Array.from({ length: 300_000 }, () => "123456789012"),
      tail: customSecret,
    };
    const compact = canonicalWorkflowPlanJson(value);
    const pretty = JSON.stringify(value, null, 2) + "\n";
    expect(Buffer.byteLength(compact, "utf8")).toBeLessThan(5 * 1024 * 1024);
    expect(Buffer.byteLength(pretty, "utf8")).toBeGreaterThan(5 * 1024 * 1024);
    const digest = `sha256:${createHash("sha256").update(compact, "utf8").digest("hex")}`;
    router.outputs = Object.freeze({
      result: Object.freeze({
        ...output,
        bytes: Buffer.byteLength(compact, "utf8"),
        digest,
      }),
    });
    const resultReader = {
      async readResult(nodeId: string) {
        const real = await f.store.readResult(nodeId);
        if (nodeId !== "router") return real;
        return {
          ...real,
          meta: router,
          readOutput: async () => value,
        };
      },
    } as unknown as WorkflowDiagnosticsBuildInput["resultReader"];
    const result = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        artifactName: "large-output",
        run,
        resultReader,
        secrets: [customSecret],
      }),
    );

    const previewPath = join(
      result.diagnosticDir,
      "nodes/router/result.preview.txt",
    );
    expect(existsSync(previewPath)).toBe(true);
    const previewFile = readFileSync(previewPath, "utf8");
    const preview = JSON.parse(previewFile) as {
      truncated: boolean;
      reason: string;
      hostDigest: string;
      preview: string;
    };
    expect(preview).toMatchObject({
      truncated: true,
      reason: "OUTPUT_ARTIFACT_LIMIT",
      hostDigest: digest,
    });
    expect(preview.preview).toContain("TRUNCATED");
    expect(previewFile).not.toContain(customSecret);
    expect(previewFile).toContain("[REDACTED]");
    expect(Buffer.byteLength(previewFile, "utf8")).toBeLessThanOrEqual(
      WORKFLOW_DIAGNOSTICS_OUTPUT_PREVIEW_BYTES + 4_096,
    );
    expect(
      existsSync(join(result.diagnosticDir, "nodes/router/result.json")),
    ).toBe(false);
    const stages = JSON.parse(
      readFileSync(join(result.diagnosticDir, "stages.json"), "utf8"),
    ) as {
      nodes: Array<{
        nodeId: string;
        outputs: Array<{ digest: string; truncated: boolean }>;
      }>;
    };
    const routerStage = stages.nodes.find(({ nodeId }) => nodeId === "router")!;
    expect(routerStage.outputs[0]?.truncated).toBe(true);
    expect(routerStage.outputs[0]?.digest).toBe(digest);
  });

  test("previews later outputs when one node crosses the sixteen MiB output cap", async () => {
    const f = await fixture();
    const run = structuredClone(f.run);
    const router = run.nodes.find(({ nodeId }) => nodeId === "router")!;
    const values = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [
        `output-${index}`,
        "x".repeat(4 * 1024 * 1024),
      ]),
    ) as Record<string, string>;
    router.outputs = Object.freeze(
      Object.fromEntries(
        Object.entries(values).map(([name, value], index) => {
          const canonical = canonicalWorkflowPlanJson(value);
          return [
            name,
            Object.freeze({
              name,
              contract: "diagnostic-result@1",
              canonical: index === 0,
              ...(index === 0 ? {} : { derivedFrom: "output-0" }),
              bytes: Buffer.byteLength(canonical, "utf8"),
              digest: `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`,
              producedByAttempt: 1,
            }),
          ];
        }),
      ),
    );
    const resultReader = {
      async readResult(nodeId: string) {
        const real = await f.store.readResult(nodeId);
        if (nodeId !== "router") return real;
        return {
          ...real,
          meta: router,
          readOutput: async (name: string) => values[name],
        };
      },
    } as unknown as WorkflowDiagnosticsBuildInput["resultReader"];
    const result = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, { artifactName: "node-cap", run, resultReader }),
    );
    const laterPreview = join(
      result.diagnosticDir,
      "nodes/router/output-4.preview.txt",
    );
    const marker = JSON.parse(readFileSync(laterPreview, "utf8")) as {
      reason: string;
      hostBytes: number;
      hostDigest: string;
    };
    const stages = JSON.parse(
      readFileSync(join(result.diagnosticDir, "stages.json"), "utf8"),
    ) as {
      nodes: Array<{
        nodeId: string;
        outputs: Array<{
          name: string;
          bytes: number;
          digest: string;
          truncated: boolean;
        }>;
      }>;
    };
    const outputs = stages.nodes.find(
      ({ nodeId }) => nodeId === "router",
    )!.outputs;
    const later = outputs.find(({ name }) => name === "output-4")!;

    expect(marker.reason).toBe("OUTPUT_NODE_BUDGET_EXCEEDED");
    expect(marker.hostBytes).toBe(later.bytes);
    expect(marker.hostDigest).toBe(later.digest);
    expect(later.truncated).toBe(true);
  });

  test("writes a valid explicit preview when successful output reading fails", async () => {
    const f = await fixture();
    const resultReader = {
      async readResult(nodeId: string) {
        if (nodeId === "router") throw new Error("output unavailable");
        return await f.store.readResult(nodeId);
      },
    } as unknown as WorkflowDiagnosticsBuildInput["resultReader"];
    const result = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, { artifactName: "read-failure", resultReader }),
    );
    const previewPath = join(
      result.diagnosticDir,
      "nodes/router/result.preview.txt",
    );
    const preview = JSON.parse(readFileSync(previewPath, "utf8")) as {
      truncated: boolean;
      reason: string;
    };

    expect(preview.truncated).toBe(true);
    expect(preview.reason).toBe("OUTPUT_READ_FAILED");
  });

  test("marks missing, undefined, and changed outputs as truncated error artifacts", async () => {
    const f = await fixture();
    for (const scenario of [
      {
        name: "throw",
        read: async () => {
          throw new Error("missing");
        },
        reason: "OUTPUT_READ_FAILED",
      },
      {
        name: "undefined",
        read: async () => undefined,
        reason: "OUTPUT_SERIALIZATION_FAILED",
      },
      {
        name: "changed",
        read: async () => ({ changed: true }),
        reason: "OUTPUT_DIGEST_MISMATCH",
      },
    ]) {
      const resultReader = {
        async readResult(nodeId: string) {
          const real = await f.store.readResult(nodeId);
          if (nodeId !== "router") return real;
          return { ...real, readOutput: scenario.read };
        },
      } as unknown as WorkflowDiagnosticsBuildInput["resultReader"];
      const result = await writeWorkflowDiagnosticsArtifact(
        buildInput(f, {
          artifactName: `output-error-${scenario.name}`,
          resultReader,
        }),
      );
      const previewPath = join(
        result.diagnosticDir,
        "nodes/router/result.preview.txt",
      );
      const preview = JSON.parse(readFileSync(previewPath, "utf8")) as {
        truncated: boolean;
        reason: string;
      };
      const stages = JSON.parse(
        readFileSync(join(result.diagnosticDir, "stages.json"), "utf8"),
      ) as {
        nodes: Array<{
          nodeId: string;
          outputs: Array<{ artifactPath: string; truncated: boolean }>;
        }>;
      };
      const routerOutput = stages.nodes.find(
        ({ nodeId }) => nodeId === "router",
      )!.outputs[0]!;

      expect(preview.truncated).toBe(true);
      expect(preview.reason).toBe(scenario.reason);
      expect(routerOutput.truncated).toBe(true);
      expect(routerOutput.artifactPath).toBe("nodes/router/result.preview.txt");
      expect(
        existsSync(join(result.diagnosticDir, "nodes/router/result.json")),
      ).toBe(false);
    }
  });

  test("rebuilds byte-identical artifacts with deterministic clock and id", async () => {
    const f = await fixture();
    const first = await writeWorkflowDiagnosticsArtifact(buildInput(f));
    const firstTree = readTree(first.diagnosticDir);
    const second = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, { artifactBuildId: "build-2" }),
    );
    const secondTree = readTree(second.diagnosticDir);

    expect(secondTree).toEqual(firstTree);
    expect(second.artifactNames).toEqual(first.artifactNames);
    expect(second.totalBytes).toBe(first.totalBytes);
  });

  test("keeps the previous complete tree and run status when staging fails", async () => {
    const f = await fixture();
    const first = await writeWorkflowDiagnosticsArtifact(buildInput(f));
    const before = readTree(first.diagnosticDir);
    const statusBefore = f.run.status;
    let caught: unknown;

    try {
      await writeWorkflowDiagnosticsArtifact(
        buildInput(f, {
          artifactBuildId: "build-2",
          hooks: {
            async beforePublish() {
              throw new Error("injected artifact failure Authorization secret");
            },
          },
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ code: "DIAGNOSTIC_BUILD_FAILED" });
    expect((caught as Error).message).not.toContain("Authorization");
    expect(readTree(first.diagnosticDir)).toEqual(before);
    expect(
      existsSync(
        join(
          f.diagnosticsRoot,
          `${WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME}-build-2`,
        ),
      ),
    ).toBe(false);
    expect(f.run.status).toBe(statusBefore);
  });

  test("keeps a complete tree present across a post-rename mid-publish failure", async () => {
    const f = await fixture();
    const first = await writeWorkflowDiagnosticsArtifact(buildInput(f));
    let caught: unknown;
    try {
      await writeWorkflowDiagnosticsArtifact(
        buildInput(f, {
          artifactBuildId: "build-mid",
          hooks: {
            async afterPublish() {
              throw new Error("mid publish failure");
            },
          },
        }),
      );
    } catch (error) {
      caught = error;
    }
    const secondTarget = join(
      f.diagnosticsRoot,
      `${WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME}-build-mid`,
    );

    expect(caught).toMatchObject({ code: "DIAGNOSTIC_BUILD_FAILED" });
    expect(existsSync(first.diagnosticDir)).toBe(true);
    expect(existsSync(secondTarget)).toBe(true);
    expect(() =>
      JSON.parse(readFileSync(join(secondTarget, "workflow.json"), "utf8")),
    ).not.toThrow();
    expect(() =>
      JSON.parse(readFileSync(join(secondTarget, "stages.json"), "utf8")),
    ).not.toThrow();
    expect(existsSync(join(secondTarget, "summary.md"))).toBe(true);
  });

  test("fails closed without truncating required evidence when total budget is exhausted", async () => {
    const f = await fixture();
    const first = await writeWorkflowDiagnosticsArtifact(buildInput(f));
    let caught: unknown;
    try {
      await writeWorkflowDiagnosticsArtifact(
        buildInput(f, {
          artifactBuildId: "build-low-budget",
          limits: {
            maxFileBytes: 200,
            maxTotalBytes: 400,
            maxSummaryBytes: 200,
          },
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({
      code: "DIAGNOSTIC_REQUIRED_EVIDENCE_INCOMPLETE",
    });
    expect(existsSync(first.diagnosticDir)).toBe(true);
    expect(() =>
      JSON.parse(
        readFileSync(join(first.diagnosticDir, "workflow.json"), "utf8"),
      ),
    ).not.toThrow();
    expect(() =>
      JSON.parse(
        readFileSync(join(first.diagnosticDir, "stages.json"), "utf8"),
      ),
    ).not.toThrow();
    expect(existsSync(join(first.diagnosticDir, "summary.md"))).toBe(true);
    expect(
      existsSync(
        join(
          f.diagnosticsRoot,
          `${WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME}-build-low-budget`,
        ),
      ),
    ).toBe(false);

    const bestEffort = await writeWorkflowDiagnosticsBestEffort(
      buildInput(f, {
        artifactBuildId: "build-low-budget-best-effort",
        limits: {
          maxFileBytes: 200,
          maxTotalBytes: 400,
          maxSummaryBytes: 200,
        },
      }),
    );
    expect(bestEffort.artifact).toBeNull();
    expect(bestEffort.warnings).toContain(
      "DIAGNOSTIC_REQUIRED_EVIDENCE_INCOMPLETE",
    );
  });

  test("reserves budget for required evidence when optional attempt evidence is large", async () => {
    const f = await fixture();
    const huge = "x".repeat(200_000);
    const sources = f.sources.map((source) =>
      source.nodeId === "router"
        ? {
            ...source,
            hostLog: [huge],
            commands: huge,
            events: huge,
            result: { status: "success", padding: huge },
          }
        : source,
    );
    const result = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        artifactName: "reserved",
        mode: "summary",
        sources,
        limits: {
          maxFileBytes: 200_000,
          maxTotalBytes: 128_000,
          maxSummaryBytes: 32_000,
          maxNativeBytes: 200_000,
          commandTailBytes: 64,
          outputPreviewBytes: 100,
        },
      }),
    );

    expect(result.complete).toBe(true);
    expect(result.totalBytes).toBeLessThanOrEqual(128_000);
    expect(result.artifactNames).toContain("stages.json");
    expect(result.artifactNames).toContain("summary.md");
  });
  test("best-effort build reports failure without changing the business run", async () => {
    const f = await fixture();
    const result = await writeWorkflowDiagnosticsBestEffort(
      buildInput(f, {
        hooks: {
          async beforePublish() {
            throw new Error("failure");
          },
        },
      }),
    );

    expect(result.artifact).toBeNull();
    expect(result.warnings).toContain("DIAGNOSTIC_BUILD_FAILED");
    expect(
      existsSync(join(f.diagnosticsRoot, WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME)),
    ).toBe(false);
    expect(f.run.status).toBe("failed");
    expect(f.run.nodes.find(({ nodeId }) => nodeId === "router")?.status).toBe(
      "succeeded",
    );
  });

  test("ignores phantom attempt sources with warnings and rejects duplicate source identity", async () => {
    const f = await fixture();
    const orphan = {
      nodeId: "router",
      attempt: 99,
      hostLog: ["orphan attempt"],
    };
    const artifact = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        artifactName: "orphan-source",
        sources: [...f.sources, orphan],
      }),
    );

    expect(
      artifact.warnings.some((warning) =>
        warning.includes("phantom diagnostic source"),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(artifact.diagnosticDir, "nodes/router/diagnostics/attempt-99"),
      ),
    ).toBe(false);

    await expect(
      writeWorkflowDiagnosticsArtifact(
        buildInput(f, {
          artifactName: "duplicate-source",
          sources: [f.sources[0]!, { ...f.sources[0]! }],
        }),
      ),
    ).rejects.toMatchObject({ code: "DIAGNOSTIC_SOURCE_INVALID" });
    expect(
      readdirSync(f.diagnosticsRoot).filter((name) =>
        name.startsWith(`.${WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME}.tmp-`),
      ),
    ).toEqual([]);

    await expect(
      writeWorkflowDiagnosticsArtifact(
        buildInput(f, {
          artifactName: "invalid-source",
          sources: [{ nodeId: "router", attempt: 0 }],
        }),
      ),
    ).rejects.toMatchObject({ code: "DIAGNOSTIC_SOURCE_INVALID" });
    expect(
      readdirSync(f.diagnosticsRoot).filter((name) =>
        name.startsWith(`.${WORKFLOW_DIAGNOSTICS_ARTIFACT_NAME}.tmp-`),
      ),
    ).toEqual([]);
  });

  test("enforces file/total limits and records malformed native JSONL", async () => {
    const f = await fixture();
    const sources = f.sources.map((source) =>
      source.nodeId === "router"
        ? {
            ...source,
            commands: [
              command(
                "bun test",
                `HEAD-LINE\n${"x".repeat(2_000)}\nTAIL-LINE\n`,
              ),
            ],
            native: `{"type":"event"}\nnot-json\n{"type":"event","padding":"${"y".repeat(2_000)}"}\n`,
          }
        : source,
    );
    const limits = {
      maxFileBytes: 20_000,
      maxTotalBytes: 50_000,
      maxSummaryBytes: 20_000,
      maxNativeBytes: 300,
      commandTailBytes: 64,
      outputPreviewBytes: 100,
    };
    const result = await writeWorkflowDiagnosticsArtifact(
      buildInput(f, {
        mode: "full",
        artifactName: "limited",
        sources,
        limits,
      }),
    );
    const native = readFileSync(
      join(
        result.diagnosticDir,
        "nodes/router/diagnostics/attempt-1/native.jsonl",
      ),
      "utf8",
    );
    const commands = readFileSync(
      join(
        result.diagnosticDir,
        "nodes/router/diagnostics/attempt-1/commands.jsonl",
      ),
      "utf8",
    );

    expect(native).toContain("y".repeat(2000));
    expect(native).toContain("malformed-native-line");
    expect(commands).toContain("TRUNCATED");
    expect(commands).toContain("TAIL-LINE");
    expect(commands).not.toContain("HEAD-LINE");
    expect(result.totalBytes).toBeLessThanOrEqual(limits.maxTotalBytes);
    expect(
      result.warnings.some((warning) => warning.includes("malformed JSONL")),
    ).toBe(true);
  });

  test("returns the existing seven-day always-upload contract without uploading", async () => {
    const f = await fixture();
    const result = await writeWorkflowDiagnosticsArtifact(buildInput(f));

    expect(result.upload).toEqual({
      condition: "always()",
      name: "agent-diagnostics-run-123",
      path: result.diagnosticDir,
      ifNoFilesFound: "warn",
      retentionDays: 7,
    });
    expect(result.totalBytes).toBeLessThanOrEqual(
      WORKFLOW_DIAGNOSTICS_MAX_TOTAL_BYTES,
    );
    expect(existsSync(result.manifestPath)).toBe(true);
    expect(statSync(result.summaryPath).isFile()).toBe(true);
  });

  test("is wired into the production v2 workflow runtime", () => {
    const source = readFileSync(
      join(import.meta.dir, "../src/flows/workflow-production-runtime.ts"),
      "utf8",
    );
    expect(source).toContain("writeWorkflowDiagnosticsBestEffort");
    expect(source).toContain('artifactName: "agent-workflow-diagnostics"');
  });
});
