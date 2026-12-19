import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  GATEWAY_DIAGNOSTIC_RECORD_LIMIT,
  HOST_LOG_LIMIT_BYTES,
  createBestEffortDiagnosticSession,
  createDiagnosticSession,
  redactDiagnosticText,
  readDiagnosticAgentMetadata,
  writeDiagnosticStageIndex,
} from "../src/diagnostics/session";

const roots: string[] = [];
const identity = (value: string) => value;

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "diagnostic-session-test-"));
  roots.push(root);
  return root;
}

function codexCommand(command: string, exitCode = 0): unknown {
  return {
    type: "item.completed",
    item: {
      type: "command_execution",
      command,
      aggregated_output: exitCode === 0 ? "ok\n" : "failed\n",
      exit_code: exitCode,
      status: "completed",
    },
  };
}

test("writes stable Agent metadata while keeping parallel directory suffixes unique", () => {
  const root = tempRoot();
  const router = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    agentName: "router",
    stageId: "router",
    redact: identity,
  });
  const tests = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    agentName: "tests",
    stageId: "tests",
    redact: identity,
  });

  expect(basename(router.directory).startsWith("agent-diagnostics-")).toBe(
    true,
  );
  expect(basename(tests.directory).startsWith("agent-diagnostics-")).toBe(true);
  expect(router.directory).not.toBe(tests.directory);

  const finished = router.finish({
    backend: "codex",
    status: "success",
    runId: "run-router",
    route: "direct-dual",
    models: { main: "main-model", subagent: "subagent-model" },
  });
  tests.finish({ backend: "codex", status: "failure" });

  expect(finished.artifacts).toContain("agent.json");
  expect(readDiagnosticAgentMetadata(finished.diagnosticDir)).toEqual({
    schemaVersion: 1,
    agentName: "router",
    stageId: "router",
    backend: "codex",
    status: "success",
    runId: "run-router",
    route: "direct-dual",
    models: { main: "main-model", subagent: "subagent-model" },
  });
  const summary = readFileSync(finished.summaryPath, "utf8");
  expect(summary).toContain("- Agent: router");
  expect(summary).toContain("- Stage: router");
});

test("retains Fake backend events as a durable diagnostic artifact", () => {
  const root = tempRoot();
  const eventsFile = join(root, "fake-events.jsonl");
  writeFileSync(
    eventsFile,
    `${JSON.stringify({ kind: "tool.started", data: { tool: "Read" } })}\n`,
    "utf8",
  );
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "fake",
    agentName: "router",
    stageId: "router",
    redact: identity,
  });
  const finished = session.finish({
    backend: "fake",
    status: "success",
    eventsFile,
  });

  expect(finished.artifacts).toContain("events.jsonl");
  expect(
    readFileSync(join(finished.diagnosticDir, "events.jsonl"), "utf8"),
  ).toContain('"tool.started"');
});
test("writes a top-level multi-Agent stage index from Agent metadata", () => {
  const root = tempRoot();
  const router = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    agentName: "router",
    stageId: "router",
    redact: identity,
  });
  const judge = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    agentName: "judge",
    stageId: "judge",
    redact: identity,
  });
  const routerDone = router.finish({
    backend: "codex",
    status: "success",
    runId: "run-router",
    route: "direct-dual",
    models: { main: "main-model", subagent: "subagent-model" },
  });
  const judgeDone = judge.finish({
    backend: "codex",
    status: "failure",
    runId: "run-judge",
  });

  const indexPath = writeDiagnosticStageIndex(root, [
    {
      agentName: "router",
      stageId: "router",
      status: "success",
      backend: "codex",
      directory: routerDone.diagnosticDir,
    },
    {
      agentName: "judge",
      stageId: "judge",
      status: "failure",
      backend: "codex",
      directory: judgeDone.diagnosticDir,
    },
  ]);

  expect(indexPath).toBe(join(root, "stages.json"));
  expect(JSON.parse(readFileSync(indexPath!, "utf8"))).toEqual({
    schemaVersion: 1,
    stages: [
      {
        agentName: "router",
        stageId: "router",
        status: "success",
        backend: "codex",
        model: "main-model",
        route: "direct-dual",
        runId: "run-router",
        directory: basename(routerDone.diagnosticDir),
      },
      {
        agentName: "judge",
        stageId: "judge",
        status: "failure",
        backend: "codex",
        model: null,
        route: null,
        runId: "run-judge",
        directory: basename(judgeDone.diagnosticDir),
      },
    ],
  });
});

test("writes summary artifacts without native.jsonl in summary mode", () => {
  const root = tempRoot();
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    redact: identity,
  });

  session.host("starting managed Codex");
  session.observeNativeRecord(codexCommand("bun test"));
  const result = session.finish({
    backend: "codex",
    status: "success",
    phase: "execute",
    route: "direct-dual",
    models: {
      main: "allin-ai/gpt-6.2-sol",
      subagent: "opencode/deepseek-v4.1-flash",
    },
    cliVersion: "0.173.0",
  });

  expect(result.diagnosticDir.startsWith(root)).toBe(true);
  expect(result.nativePath).toBeUndefined();
  expect(result.artifacts).toEqual([
    "agent.json",
    "host.log",
    "commands.jsonl",
    "delegation.json",
    "summary.md",
  ]);
  expect(existsSync(join(result.diagnosticDir, "host.log"))).toBe(true);
  expect(existsSync(join(result.diagnosticDir, "commands.jsonl"))).toBe(true);
  expect(existsSync(join(result.diagnosticDir, "summary.md"))).toBe(true);
  expect(existsSync(join(result.diagnosticDir, "native.jsonl"))).toBe(false);

  const summary = readFileSync(
    join(result.diagnosticDir, "summary.md"),
    "utf8",
  );
  expect(summary).toContain("- Status: success");
  expect(summary).toContain("- Backend: codex");
  expect(summary).toContain("- Route: direct-dual");
  expect(summary).toContain("- CLI version: 0.173.0");
  expect(summary).toContain("- Model (main): allin-ai/gpt-6.2-sol");
  expect(summary).toContain(
    "- Delegation: spawn_agent=0, completed_children=0",
  );
  expect(summary).toContain("\x60bun test\x60");
  expect(session.finish({ backend: "codex", status: "failure" })).toBe(result);
});

test("writes redacted native records in full mode", () => {
  const root = tempRoot();
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codebuddy",
    mode: "full",
    redact: (value) => value.replaceAll("CALLBACK_SECRET", "[REDACTED]"),
  });
  session.addSecret("added-secret");
  session.observeNativeRecord({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tool-1",
          name: "Bash",
          input: {
            command:
              "echo added-secret CALLBACK_SECRET && bun test test/session.test.ts",
          },
        },
      ],
    },
  });

  const result = session.finish({
    backend: "codebuddy",
    status: "success",
    models: {
      main: "opencode/deepseek-v4.1-flash",
      subagent: "opencode/deepseek-v4.1-flash",
    },
  });

  expect(result.nativePath).toBe(join(result.diagnosticDir, "native.jsonl"));
  expect(result.artifacts).toContain("native.jsonl");
  const native = readFileSync(result.nativePath!, "utf8");
  expect(native).toContain("[REDACTED]");
  expect(native).not.toContain("added-secret");
  expect(native).not.toContain("CALLBACK_SECRET");
});

test("bounds implementation native metadata without losing command collection", () => {
  const session = createDiagnosticSession({
    runnerTempRoot: tempRoot(),
    backend: "codex",
    mode: "full",
    nativeMetadataOnly: true,
  });
  session.addSecret("exact-fixture-secret");
  session.observeNativeRecord({
    type: "result",
    session_id: "exact-fixture-secret",
    result: "raw-result-fixture",
    prompt: "raw-prompt-fixture",
    response: { body: "raw-http-fixture" },
  });
  session.observeNativeRecord({
    type: "item.completed",
    item: {
      type: "command_execution",
      id: "command-1",
      exit_code: 128,
      status: "failed",
      command: "git commit",
      aggregated_output: "raw-output-fixture",
      response_body: "raw-body-fixture",
    },
  });
  for (let index = 0; index < 6; index++) {
    session.observeNativeRecord({
      type: "system",
      id: "x".repeat(1024 * 1024 - 128),
    });
  }
  session.observeNativeRecord(codexCommand("git status --short"));
  const result = session.finish({ backend: "codex", status: "failure" });
  const native = readFileSync(result.nativePath!, "utf8");
  expect(Buffer.byteLength(native)).toBeLessThanOrEqual(5 * 1024 * 1024);
  const records = native
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records[0]).toEqual({ type: "result", session_id: "[REDACTED]" });
  expect(records[1]).toEqual({
    type: "item.completed",
    item_type: "command_execution",
    item_id: "command-1",
    exit_code: 128,
    status: "failed",
  });
  expect(records.at(-1)).toEqual({ diagnostic: "native capture truncated" });
  expect(
    readFileSync(join(result.diagnosticDir, "commands.jsonl"), "utf8"),
  ).toContain("git status --short");
});

test.each(["codebuddy"] as const)(
  "preserves correlated %s tool metadata without persisting message bodies",
  (backend) => {
    const session = createDiagnosticSession({
      runnerTempRoot: tempRoot(),
      backend,
      mode: "full",
      nativeMetadataOnly: true,
    });
    const id = "tool-42";
    session.observeNativeRecord({
      type: "assistant",
      session_id: "session-1",
      message: {
        content: [
          { type: "text", text: "raw-assistant-message" },
          {
            type: "tool_use",
            id,
            name: "Bash",
            input: { command: "git status" },
          },
        ],
      },
    });
    session.observeNativeRecord({
      type: "user",
      session_id: "session-1",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            is_error: true,
            content: [{ type: "text", text: "raw-tool-result" }],
          },
        ],
      },
    });
    const result = session.finish({ backend, status: "failure" });
    const native = readFileSync(result.nativePath!, "utf8");
    expect(
      native
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        type: "assistant",
        session_id: "session-1",
        tool_events: [{ type: "tool_use", id, name: "Bash" }],
      },
      {
        type: "user",
        session_id: "session-1",
        tool_events: [{ type: "tool_result", tool_use_id: id, is_error: true }],
      },
    ]);
  },
);

test("redacts persisted files and copies safe absolute events/result files", () => {
  const root = tempRoot();
  const eventsSource = join(root, "events-source.jsonl");
  const resultSource = join(root, "result-source.json");
  writeFileSync(
    eventsSource,
    '{"token":"added-secret","text":"CALLBACK_SECRET"}\n',
  );
  writeFileSync(resultSource, '{"status":"success","token":"added-secret"}');

  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codebuddy",
    mode: "full",
    redact: (value) => value.replaceAll("CALLBACK_SECRET", "[REDACTED]"),
  });
  session.addSecret("added-secret");
  session.host("using added-secret and CALLBACK_SECRET");
  session.observeNativeRecord(codexCommand("echo added-secret && bun test"));

  const result = session.finish({
    backend: "codebuddy",
    status: "failure",
    errorCode: "agent_failed",
    eventsFile: eventsSource,
    resultFile: resultSource,
  });

  expect(result.artifacts).toEqual([
    "agent.json",
    "host.log",
    "commands.jsonl",
    "native.jsonl",
    "events.jsonl",
    "result.json",
    "summary.md",
  ]);
  for (const name of [
    "agent.json",
    "host.log",
    "commands.jsonl",
    "native.jsonl",
    "events.jsonl",
    "result.json",
    "summary.md",
  ]) {
    const contents = readFileSync(join(result.diagnosticDir, name), "utf8");
    expect(contents).not.toContain("added-secret");
    expect(contents).not.toContain("CALLBACK_SECRET");
  }
  expect(
    readFileSync(join(result.diagnosticDir, "events.jsonl"), "utf8"),
  ).toContain("[REDACTED]");
  expect(
    readFileSync(join(result.diagnosticDir, "result.json"), "utf8"),
  ).toContain("[REDACTED]");
});

test("summary includes only the last five test-like commands", () => {
  const root = tempRoot();
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    redact: identity,
  });
  for (let index = 1; index <= 7; index += 1) {
    session.observeNativeRecord(
      codexCommand("bun test test/" + index + ".test.ts"),
    );
  }
  session.observeNativeRecord(codexCommand("bun run typecheck"));

  const result = session.finish({ backend: "codex", status: "success" });
  const summary = readFileSync(
    join(result.diagnosticDir, "summary.md"),
    "utf8",
  );

  expect(summary).not.toContain("bun test test/1.test.ts");
  expect(summary).not.toContain("bun test test/2.test.ts");
  for (let index = 3; index <= 7; index += 1) {
    expect(summary).toContain("bun test test/" + index + ".test.ts");
  }
  expect(summary).not.toContain("bun run typecheck");
});

test("bounds host.log to one MiB", () => {
  const root = tempRoot();
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    redact: identity,
  });
  session.host("x".repeat(HOST_LOG_LIMIT_BYTES + 4096));
  const result = session.finish({ backend: "codex", status: "success" });

  const hostLog = readFileSync(join(result.diagnosticDir, "host.log"));
  expect(hostLog.byteLength).toBeLessThanOrEqual(HOST_LOG_LIMIT_BYTES);
});

test("falls back without failing when diagnostic storage cannot be created", () => {
  const root = tempRoot();
  const notDirectory = join(root, "diagnostic-root-file");
  writeFileSync(notDirectory, "not a directory");

  const session = createBestEffortDiagnosticSession({
    runnerTempRoot: notDirectory,
    backend: "codex",
  });
  expect(session.directory).toBe("");
  expect(() => session.addSecret("secret")).not.toThrow();
  expect(() =>
    session.host("diagnostic failure must be best effort"),
  ).not.toThrow();
  expect(() =>
    session.observeNativeRecord(codexCommand("bun test")),
  ).not.toThrow();

  const result = session.finish({ backend: "codex", status: "failure" });
  expect(result).toEqual({
    diagnosticDir: "",
    agentPath: "",
    summaryPath: "",
    artifacts: [],
  });
});

test("contains a post-creation write failure inside the diagnostic session", () => {
  const root = tempRoot();
  const session = createBestEffortDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
  });
  const directory = session.directory;
  rmSync(directory, { recursive: true, force: true });

  expect(() => session.host("write after deletion")).not.toThrow();
  expect(() =>
    session.observeNativeRecord(codexCommand("bun test")),
  ).not.toThrow();
  const result = session.finish({ backend: "codex", status: "failure" });
  expect(result.diagnosticDir).toBe(directory);
  expect(result.artifacts).toEqual([]);
});

test("redacts generic authorization values and known credential formats", () => {
  const token = "ghp_" + "a".repeat(36);
  const redacted = redactDiagnosticText(
    "Authorization: Bearer opaque-runtime-token\nAuthorization=Basic abcdefghijk\n" +
      token,
  );

  expect(redacted).not.toContain("opaque-runtime-token");
  expect(redacted).not.toContain("abcdefghijk");
  expect(redacted).not.toContain(token);
  expect(redacted).toContain("Authorization: Bearer [REDACTED]");
  expect(redacted).toContain("Authorization=Basic [REDACTED]");
  expect(redacted).toContain("[REDACTED_GITHUB_TOKEN]");
});

test("writes structured gateway observations and bounded summary counts", () => {
  const root = tempRoot();
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    redact: identity,
  });

  session.recordGatewayRequest({
    role: "main",
    provider: "allin-ai",
    model: "gpt-6.2-sol",
    host: "allincode.top",
    method: "POST",
    path: "/v1/responses",
    status: 200,
  });
  session.recordGatewayRequest({
    role: "subagent",
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    host: "opencode.ai",
    method: "POST",
    path: "/v1/responses",
    status: 502,
  });

  const result = session.finish({ backend: "codex", status: "success" });
  expect(result.artifacts).toContain("gateway.jsonl");
  const records = readFileSync(
    join(result.diagnosticDir, "gateway.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records).toEqual([
    {
      seq: 1,
      backend: "codex",
      role: "main",
      provider: "allin-ai",
      model: "gpt-6.2-sol",
      host: "allincode.top",
      method: "POST",
      path: "/v1/responses",
      status: 200,
      ok: true,
    },
    {
      seq: 2,
      backend: "codex",
      role: "subagent",
      provider: "opencode",
      model: "deepseek-v4.1-flash",
      host: "opencode.ai",
      method: "POST",
      path: "/v1/responses",
      status: 502,
      ok: false,
    },
  ]);
  const summary = readFileSync(
    join(result.diagnosticDir, "summary.md"),
    "utf8",
  );
  expect(summary).toContain("- Gateway requests: main=1/1, subagent=1/0");
});

test("persists complete retry and committed stream failure metadata", () => {
  const session = createDiagnosticSession({
    runnerTempRoot: tempRoot(),
    backend: "codex",
    redact: identity,
  });
  const route = {
    role: "main",
    provider: "allin-ai",
    model: "gpt-6.2-sol",
    host: "allincode.top",
    method: "POST",
    path: "/v1/responses",
    stageId: "review-tests",
    agentName: "reviewer",
    attemptIndex: 2,
    turnKind: "resume",
    maxAttempts: 3,
  } as const;
  const retry = {
    ...route,
    status: 429,
    attempt: 1,
    queueWaitMs: 250,
    cooldownWaitMs: 0,
    backoffMs: 5000,
    retryable: true,
    outcome: "retry",
  } as const;
  const streamError = {
    ...route,
    status: 200,
    attempt: 2,
    queueWaitMs: 625,
    cooldownWaitMs: 375,
    backoffMs: 0,
    retryable: false,
    outcome: "stream_error",
  } as const;
  session.recordGatewayRequest(retry);
  session.recordGatewayRequest(streamError);
  const result = session.finish({ backend: "codex", status: "failure" });
  const serialized = readFileSync(
    join(result.diagnosticDir, "gateway.jsonl"),
    "utf8",
  );
  expect(
    serialized
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    { ...retry, seq: 1, backend: "codex", ok: false },
    { ...streamError, seq: 2, backend: "codex", ok: false },
  ]);
});

test("caps gateway observations without affecting the Agent result", () => {
  const root = tempRoot();
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    redact: identity,
  });
  for (let index = 0; index <= GATEWAY_DIAGNOSTIC_RECORD_LIMIT; index += 1) {
    session.recordGatewayRequest({
      role: index % 2 === 0 ? "main" : "subagent",
      provider: index % 2 === 0 ? "allin-ai" : "opencode",
      model: index % 2 === 0 ? "main-model" : "sub-model",
      host: index % 2 === 0 ? "allincode.top" : "opencode.ai",
      method: "POST",
      path: "/v1/responses",
      status: 200,
    });
  }
  const result = session.finish({ backend: "codex", status: "success" });
  const lines = readFileSync(
    join(result.diagnosticDir, "gateway.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n");
  expect(lines).toHaveLength(GATEWAY_DIAGNOSTIC_RECORD_LIMIT);
  expect(
    readFileSync(join(result.diagnosticDir, "summary.md"), "utf8"),
  ).toContain("- Dropped gateway requests: 1");
});

test("writes Codex delegation evidence and summary counts", () => {
  const root = tempRoot();
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    redact: identity,
  });
  session.observeNativeRecord({
    type: "item.started",
    item: {
      call_id: "call-1",
      type: "collab_tool_call",
      tool: "spawn_agent",
      sender_thread_id: "thread-main",
      receiver_thread_ids: ["thread-child"],
      status: "in_progress",
    },
  });
  session.observeNativeRecord({
    type: "item.completed",
    item: {
      type: "collab_tool_call",
      tool: "wait_agent",
      receiver_thread_ids: ["thread-child"],
      agents_states: [{ thread_id: "thread-child", status: "completed" }],
    },
  });
  session.observeNativeRecord({
    type: "item.completed",
    item: {
      type: "agent_message",
      text: "CODEX_MAIN_PROBE_A CODEX_SUBAGENT_PROBE_B",
    },
  });

  const result = session.finish({ backend: "codex", status: "success" });
  expect(result.artifacts).toContain("delegation.json");
  expect(
    JSON.parse(
      readFileSync(join(result.diagnosticDir, "delegation.json"), "utf8"),
    ),
  ).toMatchObject({
    schemaVersion: 1,
    spawnCalls: [
      {
        callId: "call-1",
        senderThreadId: "thread-main",
        receiverThreadIds: ["thread-child"],
      },
    ],
    childCompletions: [{ threadId: "thread-child", status: "completed" }],
    markers: { parentMain: true, parentSubagent: true },
  });
  expect(
    readFileSync(join(result.diagnosticDir, "summary.md"), "utf8"),
  ).toContain("- Delegation: spawn_agent=1, completed_children=1");
});

test("writes bounded repository-context statistics without repository content", () => {
  const root = tempRoot();
  const session = createDiagnosticSession({
    runnerTempRoot: root,
    backend: "codex",
    redact: identity,
  });

  const result = session.finish({
    backend: "codex",
    status: "success",
    phase: "execute",
    repositoryContext: {
      contextMode: "repository",
      repository: "owner/repository",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      changedFiles: 12,
      snapshotEntries: 120,
      snapshotBytes: 4096,
      diffBytes: 1024,
      allowedTools: ["mcp__workspace__Read"],
      listCalls: 1,
      readCalls: 2,
      searchCalls: 3,
      filesRead: 2,
      bytesRead: 128,
      searchHits: 4,
      searchBytes: 256,
      truncated: true,
      errors: 1,
    },
  });

  expect(result.artifacts).toContain("repository-context.json");
  const data = JSON.parse(
    readFileSync(join(result.diagnosticDir, "repository-context.json"), "utf8"),
  );
  expect(data).toMatchObject({
    contextMode: "repository",
    repository: "owner/repository",
    changedFiles: 12,
    readCalls: 2,
    searchHits: 4,
    truncated: true,
  });
  const summary = readFileSync(
    join(result.diagnosticDir, "summary.md"),
    "utf8",
  );
  expect(summary).toContain("- PR context: repository");
  expect(summary).toContain("- Head SHA: " + "a".repeat(40));
  expect(summary).not.toContain("export const");
});
