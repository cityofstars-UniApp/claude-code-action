#!/usr/bin/env bun

import { afterEach, describe, expect, test } from "bun:test";
import {
  access,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  createCodeBuddyBackend,
  prepareCodeBuddyExecution,
} from "../src/backends/codebuddy/adapter";
import {
  CODEBUDDY_SDK_CAPABILITIES,
  assertCodeBuddyProductionCapabilities,
  assertCodeBuddyRequestSupported,
  buildCodeBuddyEnvironment,
  buildCodeBuddyOptions,
  createCodeBuddyReduction,
  executeCodeBuddy,
  finishCodeBuddyReduction,
  interruptCodeBuddyTurn,
  isCodeBuddyTerminalSuccess,
  reduceCodeBuddyMessage,
  type CodeBuddyQueryFn,
  type CodeBuddyQueryLike,
  type CodeBuddyReduction,
} from "../src/backends/codebuddy/execution";
import { BACKEND_CANDIDATES } from "../src/backends/registry";
import {
  createTrustedHostContext,
  parseBackendEvent,
  type AgentBackend,
  type AgentRunOutcome,
  type AgentRunRequest,
  type BackendContext,
  type BackendDescriptor,
  type BackendEvent,
  type McpServerDefinition,
} from "../src/contracts";
import { createAgentRunner } from "../src/run-agent";
import { createCleanupRegistry } from "../src/runtime/cleanup";
import {
  assistantMessage,
  createFakeCodeBuddySdk,
  resultMessage,
  systemInit,
  userMessage,
} from "./fixtures/codebuddy-adapter/fake-sdk";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

interface CleanupEntry {
  readonly cleanup: () => void | Promise<void>;
  readonly options: { readonly critical: boolean; readonly timeoutMs: number };
}

interface FixtureOptions {
  readonly hostRequiredControls?: readonly string[];
  readonly hostDenyRules?: Readonly<Record<string, readonly string[]>>;
  readonly hostServers?: readonly McpServerDefinition[];
}

async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "codebuddy-adapter-test-"));
  roots.push(root);
  const requestFile = join(root, "request.txt");
  await writeFile(requestFile, "request-body");
  const contextFile = join(root, "context.txt");
  await writeFile(contextFile, "context-body");
  const appendFile = join(root, "append.txt");
  await writeFile(appendFile, "appended instructions");

  const controller = new AbortController();
  const cleanups: CleanupEntry[] = [];
  const events: BackendEvent[] = [];
  const host = createTrustedHostContext(
    {
      target: "windows-local",
      approvedWorkspaceRoots: [root],
      approvedTempRoots: [root],
      requiredControls: [...(options.hostRequiredControls ?? [])],
      enforcedNativeDenyRules: { ...(options.hostDenyRules ?? {}) },
      protectedMcpServerIds: [],
      trustedConfigPaths: [],
      toolEnvGrants: [],
      verifiedExternalControls: [],
    },
    [...(options.hostServers ?? [])],
  );
  const context: BackendContext = {
    runId: "test-run",
    runDir: root,
    signal: controller.signal,
    host,
    registerCleanup(cleanup, settings) {
      cleanups.push({ cleanup, options: settings });
    },
  };
  const request: AgentRunRequest = {
    backend: "codebuddy",
    cwd: root,
    prompt: { requestFile },
    installation: {
      policy: "preinstalled",
      version: BACKEND_CANDIDATES.codebuddy.cliVersion,
      executablePath: process.execPath,
    },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "read-only", requiredControls: [] },
    backendOptions: {},
  };
  return {
    root,
    requestFile,
    contextFile,
    appendFile,
    controller,
    cleanups,
    events,
    host,
    context,
    request,
    emit: async (event: BackendEvent) => {
      events.push(parseBackendEvent(event));
    },
  };
}

function reduceAll(messages: readonly unknown[]): {
  state: CodeBuddyReduction;
  events: BackendEvent[];
} {
  let state = createCodeBuddyReduction();
  const events: BackendEvent[] = [];
  for (const message of messages) {
    const reduced = reduceCodeBuddyMessage(state, message);
    state = reduced.state;
    events.push(...reduced.events);
  }
  return { state, events };
}

function expectUnsupported(run: () => void): void {
  let failure: unknown;
  try {
    run();
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("condition was not met before the deadline");
}

async function settlesWithin(
  operation: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const HTTP_MCP: McpServerDefinition = {
  id: "docs",
  required: true,
  transport: { type: "http", url: "https://mcp.invalid" },
  envRefs: {},
  toolGrants: ["lookup"],
};

interface PersistedEventLine {
  readonly seq: number;
  readonly kind: string;
  readonly data: unknown;
}

async function readPersistedEvents(
  outcome: AgentRunOutcome,
): Promise<PersistedEventLine[]> {
  const file = outcome.artifacts.eventsFile;
  if (file === undefined) throw new Error("run did not persist events");
  const text = await readFile(file, "utf8");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as PersistedEventLine);
}

async function readIsolatedDirs(outcome: AgentRunOutcome): Promise<string[]> {
  const file = outcome.artifacts.resultFile;
  if (file === undefined) throw new Error("run did not persist a result");
  return (await readdir(dirname(file))).filter((name) =>
    name.startsWith("codebuddy-isolated-"),
  );
}

/**
 * Test-only backend that delegates straight to `executeCodeBuddy` with an
 * injected fake transport. It bypasses the production composition on purpose so
 * a real `createAgentRunner` can exercise the adapter; it is never wired into
 * `createCodeBuddyBackend()` / `prepareCodeBuddyExecution()`.
 */
function codeBuddyTestBackend(
  fake: ReturnType<typeof createFakeCodeBuddySdk>,
): AgentBackend {
  const descriptor: BackendDescriptor = {
    id: "codebuddy",
    version: BACKEND_CANDIDATES.codebuddy.cliVersion,
    sdkPackage: BACKEND_CANDIDATES.codebuddy.sdkPackage,
    sdkVersion: BACKEND_CANDIDATES.codebuddy.sdkVersion,
    platform: process.platform === "win32" ? "win32" : "linux",
    architecture: process.arch,
    capabilities: new Set(["no-public-close", "ambient-env-merge"]),
  };
  return {
    id: "codebuddy",
    async prepare(request, context) {
      let started = false;
      return {
        descriptor,
        execute: (emit) => {
          if (started) throw new Error("CodeBuddy test execution is one-shot");
          started = true;
          return executeCodeBuddy({
            request,
            context,
            query: fake.query,
            emit,
          });
        },
      };
    },
  };
}

function runThroughRunner(
  f: Awaited<ReturnType<typeof fixture>>,
  fake: ReturnType<typeof createFakeCodeBuddySdk>,
  requestOverrides: Partial<AgentRunRequest> = {},
) {
  const runner = createAgentRunner({
    backend: codeBuddyTestBackend(fake),
    abortGraceMs: 5,
    cleanupTimeoutMs: 2_000,
  });
  return runner({ ...f.request, ...requestOverrides }, { host: f.host });
}

async function isolatedDirs(root: string): Promise<string[]> {
  return (await readdir(root)).filter((name) =>
    name.startsWith("codebuddy-isolated-"),
  );
}

function deferredNext() {
  let resolveDone!: () => void;
  let rejectNext!: (error: unknown) => void;
  const promise = new Promise<IteratorResult<unknown>>((resolve, reject) => {
    resolveDone = () => resolve({ value: undefined, done: true });
    rejectNext = reject;
  });
  return { promise, resolveDone, rejectNext };
}

/**
 * Stream whose first read yields `initial` and whose second read returns a
 * test-held promise. `reads` lets a test wait until that pending read is really
 * registered before aborting.
 */
function gatedQuery(
  initial: unknown,
  gate: ReturnType<typeof deferredNext>,
  counters: { interrupts: number; reads: number },
): CodeBuddyQueryFn {
  return () => {
    let delivered = false;
    const iterator = {
      next: (): Promise<IteratorResult<unknown>> => {
        counters.reads += 1;
        if (!delivered) {
          delivered = true;
          return Promise.resolve({ value: initial, done: false });
        }
        return gate.promise;
      },
      [Symbol.asyncIterator]() {
        return iterator;
      },
      interrupt: async () => {
        counters.interrupts += 1;
      },
    };
    return iterator;
  };
}

describe("CodeBuddy production gate", () => {
  test("the factory takes no options and rejects every candidate profile before setup", async () => {
    const backend = createCodeBuddyBackend();
    expect(backend.id).toBe("codebuddy");
    expect(createCodeBuddyBackend.length).toBe(0);

    for (const profile of [
      "read-only",
      "workspace-write",
      "external-sandbox",
    ] as const) {
      const f = await fixture();
      const missing = join(f.root, "missing-request.txt");
      await expect(
        backend.prepare(
          {
            ...f.request,
            // A missing prompt file and a missing executable would fail a
            // different stage if the registry gate had not run first.
            prompt: { requestFile: missing },
            installation: {
              ...f.request.installation,
              executablePath: join(f.root, "missing-cli"),
            },
            policy: { profile, requiredControls: [] },
          },
          f.context,
        ),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
      expect(f.cleanups).toHaveLength(0);
    }
  });

  test("a future registry-verified profile still rejects at the capability gate", async () => {
    expect(CODEBUDDY_SDK_CAPABILITIES).toEqual({
      environmentIsolation: false,
      boundedCancellation: false,
      processSupervision: false,
    });
    expect(() => assertCodeBuddyProductionCapabilities()).toThrow(
      /environment isolation/,
    );

    const f = await fixture();
    const request: AgentRunRequest = {
      ...f.request,
      // Neither path exists; the capability gate must reject before probing.
      prompt: { requestFile: join(f.root, "missing-request.txt") },
      installation: {
        ...f.request.installation,
        executablePath: join(f.root, "missing-cli"),
      },
    };

    let failure: unknown;
    try {
      await prepareCodeBuddyExecution(request, f.context);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(String((failure as Error).message)).toContain(
      "environment isolation",
    );
    expect(f.cleanups).toHaveLength(0);
  });

  test("an injected query cannot bypass the production composition", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk();
    const prepareWithExtra = prepareCodeBuddyExecution as unknown as (
      request: AgentRunRequest,
      context: BackendContext,
      injected?: unknown,
    ) => Promise<unknown>;

    await expect(
      prepareWithExtra(f.request, f.context, fake.query),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(fake.calls).toHaveLength(0);
  });
});

describe("CodeBuddy offline option mapping", () => {
  test("maps only public parameters and never outputFormat or extraArgs", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [
        systemInit("s1"),
        assistantMessage("s1", [
          { type: "text", text: "hello" },
          {
            type: "tool_use",
            id: "t1",
            name: "Read",
            input: { file: "a" },
          },
        ]),
        userMessage("s1", [
          { type: "tool_result", tool_use_id: "t1", is_error: false },
        ]),
        resultMessage({ session_id: "s1", structured_output: false }),
      ],
    });
    const request: AgentRunRequest = {
      ...f.request,
      prompt: {
        requestFile: f.requestFile,
        contextFile: f.contextFile,
        appendSystemPromptFile: f.appendFile,
      },
      model: "test-model",
    };

    const result = await executeCodeBuddy({
      request,
      context: f.context,
      query: fake.query,
      system: { PATH: "/host/bin" },
      emit: f.emit,
    });

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.prompt).toBe("context-body\n\nrequest-body");
    const options = call.options!;
    const optionsRecord = options as unknown as Record<string, unknown>;

    expect(options.pathToCodebuddyCode).toBe(realpathSync(process.execPath));
    expect(options.cwd).toBe(realpathSync(f.root));
    expect(options.model).toBe("test-model");
    expect(options.systemPrompt).toEqual({ append: "appended instructions" });
    expect(options.strictMcpConfig).toBe(true);
    expect(options.settingSources).toEqual([]);
    expect(options.persistSession).toBe(false);
    expect(options.permissionMode).toBe("default");
    expect(options.tools).toEqual([]);
    expect(options.allowedTools).toEqual([]);
    expect(options.abortController).toBeInstanceOf(AbortController);
    // Cleanup aborted the mapped controller; it is not a process-exit claim.
    expect(options.abortController?.signal.aborted).toBe(true);

    expect(optionsRecord.outputFormat).toBeUndefined();
    expect(optionsRecord.extraArgs).toBeUndefined();

    expect(options.env?.PATH).toBe("/host/bin");
    expect(options.env?.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(options.env?.HOME).toContain("codebuddy-isolated-");
    const configDir = options.env?.HOME;

    expect(f.events.some((event) => event.kind === "session.started")).toBe(
      true,
    );
    expect(f.events).toContainEqual({
      kind: "message",
      data: { role: "assistant", text: "hello" },
    });
    expect(f.events).toContainEqual({
      kind: "tool.started",
      data: { tool: "Read", nativeId: "t1", input: { file: "a" } },
    });
    expect(f.events).toContainEqual({
      kind: "tool.finished",
      data: { tool: "Read", nativeId: "t1", status: "success" },
    });
    expect(
      f.events.filter((event) => event.kind === "usage.updated"),
    ).toHaveLength(2);

    expect(result).toMatchObject({
      status: "success",
      session: { backend: "codebuddy", id: "s1" },
      finalText: "fake answer",
      structuredOutput: false,
    });
    expect(Object.hasOwn(result, "structuredOutput")).toBe(true);
    expect(result.exitCode).toBeUndefined();

    expect(f.cleanups).toHaveLength(1);
    expect(f.cleanups[0]?.options).toMatchObject({
      critical: true,
      timeoutMs: 2500,
    });
    if (configDir !== undefined) {
      await expect(access(configDir)).rejects.toThrow();
    }
  });

  test("builds a host-authorized environment with background tasks forced off", async () => {
    const f = await fixture();
    const before = process.env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS;
    const env = buildCodeBuddyEnvironment({
      host: f.host,
      configDir: f.root,
      system: {
        PATH: "/host/bin",
        // A host allowlist entry cannot override the background control, and
        // unknown names are stripped rather than inherited.
        CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: "0",
        CODEBUDDY_TEST_PARENT_ONLY: "secret",
      },
    });

    expect(env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(env.PATH).toBe("/host/bin");
    expect(env.CODEBUDDY_TEST_PARENT_ONLY).toBeUndefined();
    expect(env.HOME).toBe(f.root);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    // The adapter never mutates the ambient process environment.
    expect(process.env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS).toBe(before);
  });

  test("the pure option helper maps resume, but execution refuses it", async () => {
    // The helper is a pure mapping and still renders `resume`; the executor
    // rejects it because `persistSession: false` means it cannot be honored.
    const f = await fixture();
    const options = buildCodeBuddyOptions({
      request: {
        ...f.request,
        resume: { backend: "codebuddy", id: "prior" },
      },
      executablePath: f.request.installation.executablePath!,
      cwd: f.root,
      env: { PATH: "/host/bin" },
      abortController: new AbortController(),
    });
    expect(options.resume).toBe("prior");
    expect(options.persistSession).toBe(false);
  });

  test("interrupt is an acknowledgement, not a process exit", async () => {
    let interrupts = 0;
    const iterator = (async function* () {
      await new Promise<never>(() => {});
    })();
    const query = Object.assign(iterator, {
      interrupt: async () => {
        interrupts += 1;
      },
    }) as CodeBuddyQueryLike;

    expect(await interruptCodeBuddyTurn(query, 25)).toBe(true);
    expect(interrupts).toBe(1);
    // The iterator is still pending: nothing claims the process exited.
    expect(typeof query.interrupt).toBe("function");
  });
});

describe("CodeBuddy pure reduction", () => {
  test("reduces text, tools, session, usage and success terminal", () => {
    const { state, events } = reduceAll([
      systemInit("s1"),
      assistantMessage("s1", [
        { type: "text", text: "hello" },
        { type: "tool_use", id: "t1", name: "Read", input: { file: "a" } },
        { type: "thinking", thinking: "PRIVATE_REASONING", signature: "sig" },
      ]),
      userMessage("s1", [
        { type: "tool_result", tool_use_id: "t1", is_error: true },
      ]),
      resultMessage({ session_id: "s1", structured_output: 0 }),
    ]);

    expect(isCodeBuddyTerminalSuccess(state.terminal!)).toBe(true);
    expect(finishCodeBuddyReduction(state)).toMatchObject({
      status: "success",
      session: { backend: "codebuddy", id: "s1" },
      finalText: "fake answer",
      structuredOutput: 0,
    });
    expect(events).toContainEqual({
      kind: "tool.started",
      data: { tool: "Read", nativeId: "t1", input: { file: "a" } },
    });
    expect(events).toContainEqual({
      kind: "tool.finished",
      data: { tool: "Read", nativeId: "t1", status: "failure" },
    });
    expect(
      events.filter((event) => event.kind === "usage.updated"),
    ).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain("PRIVATE_REASONING");
  });

  test("a session first carried by a content message is not dropped", () => {
    // Regression: the assistant branch used to return a fresh event list and
    // discard the `session.started` event collected on the same message.
    const { state, events } = reduceCodeBuddyMessage(
      createCodeBuddyReduction(),
      assistantMessage("s1", [{ type: "text", text: "hello" }]),
    );

    expect(state.sessionId).toBe("s1");
    expect(events).toContainEqual({
      kind: "session.started",
      data: { session: { backend: "codebuddy", id: "s1" } },
    });
    expect(events).toContainEqual({
      kind: "message",
      data: { role: "assistant", text: "hello" },
    });
    const kinds = events.map((event) => event.kind);
    expect(kinds.indexOf("session.started")).toBeLessThan(
      kinds.indexOf("message"),
    );
  });

  test("a first assistant without a session emits content and no session event", () => {
    const first = assistantMessage("unused", [{ type: "text", text: "hello" }]);
    delete first.session_id;

    const { state, events } = reduceAll([
      first,
      resultMessage({ session_id: "s1" }),
    ]);

    expect(events).toContainEqual({
      kind: "message",
      data: { role: "assistant", text: "hello" },
    });
    // Only the terminal message establishes the session; the assistant did not.
    expect(
      events.filter((event) => event.kind === "session.started"),
    ).toHaveLength(1);
    expect(finishCodeBuddyReduction(state)).toMatchObject({
      status: "success",
      session: { backend: "codebuddy", id: "s1" },
    });
  });

  test("keeps false, zero and null structured output by presence on failure", () => {
    for (const value of [false, 0, null]) {
      const initial = createCodeBuddyReduction();
      const { state } = reduceCodeBuddyMessage(
        initial,
        resultMessage({ is_error: true, structured_output: value }),
      );
      expect(initial.terminal).toBeUndefined();

      const result = finishCodeBuddyReduction(state);
      expect(result.status).toBe("failure");
      expect(result.error?.code).toBe("BACKEND_ERROR");
      expect(Object.hasOwn(result, "structuredOutput")).toBe(true);
      expect(result.structuredOutput).toBe(value);
    }
  });

  test("missing terminal is a protocol failure", () => {
    expect(finishCodeBuddyReduction(createCodeBuddyReduction())).toMatchObject({
      status: "failure",
      error: { code: "PROTOCOL_ERROR" },
    });
  });

  test("is_error, max turns, assistant errors and stream errors fail the run", () => {
    const cases: Array<{
      readonly label: string;
      readonly messages: readonly unknown[];
    }> = [
      {
        label: "is_error",
        messages: [resultMessage({ is_error: true })],
      },
      {
        label: "max turns",
        messages: [
          resultMessage({ subtype: "error_max_turns", is_error: true }),
        ],
      },
      {
        label: "max budget",
        messages: [
          resultMessage({ subtype: "error_max_budget_usd", is_error: true }),
        ],
      },
      {
        label: "assistant error",
        messages: [
          assistantMessage("session-1", [], { error: "boom" }),
          resultMessage(),
        ],
      },
      {
        label: "stream error message",
        messages: [{ type: "error", error: "boom" }, resultMessage()],
      },
    ];

    for (const entry of cases) {
      const { state } = reduceAll(entry.messages);
      const result = finishCodeBuddyReduction(state);
      expect(result.status).toBe("failure");
      expect(result.error?.code).toBe("BACKEND_ERROR");
    }
  });

  test("unknown native messages are diagnostics and never become failures", () => {
    const { state, events } = reduceAll([
      { type: "future-native", secret: "PRIVATE_UNKNOWN" },
      resultMessage(),
    ]);

    expect(events).toContainEqual({
      kind: "diagnostic",
      data: {
        severity: "info",
        code: "CODEBUDDY_NATIVE_UNMAPPED",
        message: "Unmapped CodeBuddy native message",
      },
    });
    expect(finishCodeBuddyReduction(state).status).toBe("success");
    expect(JSON.stringify(events)).not.toContain("PRIVATE_UNKNOWN");
  });

  test("malformed messages, sessions and terminals fail closed", () => {
    const malformed: ReadonlyArray<readonly unknown[]> = [
      [null],
      [42],
      [{}],
      [{ type: "result" }],
      [{ type: "system", subtype: "init" }],
      [systemInit("a"), resultMessage({ session_id: "b" })],
      [resultMessage(), assistantMessage("session-1", [])],
      [resultMessage({ session_id: "s1", num_turns: NaN })],
      [resultMessage({ session_id: "s1", num_turns: Infinity })],
      [resultMessage({ session_id: "s1", num_turns: -1 })],
      [resultMessage({ session_id: "s1", num_turns: 1.5 })],
      [resultMessage({ session_id: "s1", num_turns: "1" })],
      [resultMessage({ session_id: "s1", subtype: "future_success" })],
      [resultMessage({ session_id: "s1", is_error: undefined })],
      [resultMessage({ session_id: "s1", usage: null })],
      [resultMessage({ session_id: "s1", total_cost_usd: -1 })],
      [resultMessage({ session_id: "s1", result: undefined })],
      [assistantMessage("s1", [{ type: "tool_use", id: "", name: "Read" }])],
      [assistantMessage("s1", [{ type: "text", text: 42 }])],
    ];

    for (const messages of malformed) {
      const { state } = reduceAll(messages);
      const result = finishCodeBuddyReduction(state);
      expect(result.status).toBe("failure");
      expect(result.error?.code).toBe("PROTOCOL_ERROR");
    }
  });

  test("invalid or conflicting sessions are protocol failures", () => {
    for (const messages of [
      [resultMessage({ session_id: 123 })],
      [systemInit("earlier"), resultMessage({ session_id: "s1" })],
    ]) {
      const { state } = reduceAll(messages);
      expect(finishCodeBuddyReduction(state)).toMatchObject({
        status: "failure",
        error: { code: "PROTOCOL_ERROR" },
      });
    }
  });
});

describe("CodeBuddy offline execution", () => {
  test("rejects unsupported schema, MCP, argv and policy controls before query", async () => {
    const variants: Array<{
      readonly label: string;
      readonly options?: FixtureOptions;
      readonly mutate: (
        f: Awaited<ReturnType<typeof fixture>>,
      ) => Partial<AgentRunRequest>;
    }> = [
      {
        label: "schema",
        mutate: (f) => ({
          outputSchemaFile: join(f.root, "missing-schema.json"),
        }),
      },
      {
        label: "mcp",
        mutate: () => ({ mcpServers: [HTTP_MCP] }),
      },
      {
        label: "resume",
        mutate: () => ({
          resume: { backend: "codebuddy" as const, id: "prior" },
        }),
      },
      {
        label: "argv",
        mutate: () => ({ argv: ["--dangerously-skip-permissions"] }),
      },
      {
        label: "native capture",
        mutate: () => ({ captureNativeOutput: true }),
      },
      {
        label: "request required controls",
        mutate: () => ({
          policy: {
            profile: "read-only" as const,
            requiredControls: ["native-sandbox"],
          },
        }),
      },
      {
        label: "host required controls",
        options: { hostRequiredControls: ["native-sandbox"] },
        mutate: () => ({}),
      },
      {
        label: "host native deny rules",
        options: { hostDenyRules: { codebuddy: ["Bash(rm:*)"] } },
        mutate: () => ({}),
      },
      {
        label: "host MCP servers",
        options: { hostServers: [HTTP_MCP] },
        mutate: () => ({}),
      },
    ];

    for (const variant of variants) {
      const f = await fixture(variant.options);
      const fake = createFakeCodeBuddySdk();
      const result = await executeCodeBuddy({
        request: { ...f.request, ...variant.mutate(f) },
        context: f.context,
        query: fake.query,
        emit: f.emit,
      });

      expect(result.status).toBe("failure");
      expect(result.error?.code).toBe("UNSUPPORTED_CAPABILITY");
      expect(fake.calls).toHaveLength(0);
    }
  });

  test("rejects a non-allow backend option before query", async () => {
    const f = await fixture();
    const withOptions = {
      ...f.request,
      backendOptions: { schema: "extra" },
    } as unknown as AgentRunRequest;
    expectUnsupported(() =>
      assertCodeBuddyRequestSupported(withOptions, f.context),
    );
  });

  test("cancellation of an unresponsive stream neither claims an exit nor deletes in-use credentials", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({ hangAfterMessages: true });
    const running = executeCodeBuddy({
      request: f.request,
      context: f.context,
      query: fake.query,
      emit: f.emit,
    });

    await waitFor(() => fake.calls.length === 1);
    f.controller.abort();
    const result = await running;

    expect(result.status).toBe("cancelled");
    expect(result.error?.code).toBe("CANCELLED");
    expect(result.error?.message).toContain("process exit is unverified");
    expect(result.exitCode).toBeUndefined();
    // The bounded interrupt ACK was attempted; it is not a close.
    expect(fake.interruptCalls).toBe(1);

    // The stream never observed abort, so cleanup must not succeed: removing the
    // isolated HOME would destroy credentials a possibly-live CLI still uses.
    const configDir = fake.calls[0]?.options?.env?.HOME;
    expect(configDir).toBeDefined();
    expect(f.cleanups).toHaveLength(1);
    const cleanupSettled = await settlesWithin(
      Promise.resolve(f.cleanups[0]!.cleanup()),
      100,
    );
    expect(cleanupSettled).toBe(false);
    // The directory still exists because cleanup never claimed a verified stop.
    await expect(access(configDir!)).resolves.toBeDefined();
  });

  test("an in-flight config dir allocation joined after cancellation is removed, not leaked", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [systemInit("s1"), resultMessage({ session_id: "s1" })],
    });
    const registry = createCleanupRegistry({ timeoutMs: 2_000 });
    const context: BackendContext = {
      ...f.context,
      registerCleanup: registry.register,
    };

    // Hold the real allocation open: mkdtemp has created the directory, but the
    // promise has not been delivered to the adapter when cancellation arrives.
    let allocationCreated!: (dir: string) => void;
    const allocationCreatedPromise = new Promise<string>((resolveDir) => {
      allocationCreated = resolveDir;
    });
    let releaseAllocation!: () => void;
    const allocationReleased = new Promise<void>((resolveRelease) => {
      releaseAllocation = resolveRelease;
    });

    const run = executeCodeBuddy({
      request: f.request,
      context,
      query: fake.query,
      emit: f.emit,
      configDirAllocator: async (runDir) => {
        const dir = await mkdtemp(join(runDir, "codebuddy-isolated-"));
        allocationCreated(dir);
        await allocationReleased;
        return dir;
      },
    });

    const inFlightDir = await allocationCreatedPromise;
    // The transport was never reached: cancellation won during allocation.
    expect(fake.calls).toHaveLength(0);
    await access(inFlightDir);

    f.controller.abort();
    const drain = registry.drain();
    releaseAllocation();

    const result = await run;
    const cleanupErrors = await drain;

    expect(result.status).toBe("cancelled");
    expect(result.error?.code).toBe("CANCELLED");
    expect(fake.calls).toHaveLength(0);
    // Joining the in-flight allocation removed it rather than leaking it.
    await expect(access(inFlightDir)).rejects.toThrow();
    expect(await isolatedDirs(f.root)).toEqual([]);
    expect(cleanupErrors).toEqual([]);
  });

  test("a pending read that finishes as done after abort releases cleanup", async () => {
    const f = await fixture();
    const gate = deferredNext();
    const counters = { interrupts: 0, reads: 0 };
    const running = executeCodeBuddy({
      request: f.request,
      context: f.context,
      query: gatedQuery(systemInit("s1"), gate, counters),
      emit: f.emit,
    });

    await waitFor(() => counters.reads === 2);
    f.controller.abort();

    // The abort race lets the seam return, but the underlying read is still
    // pending: nothing may claim a stop or delete the directory yet.
    const cleanup = f.cleanups[0]!.cleanup;
    expect(await settlesWithin(Promise.resolve(cleanup()), 50)).toBe(false);
    expect(await isolatedDirs(f.root)).toHaveLength(1);

    gate.resolveDone();
    const result = await running;

    expect(result.status).toBe("cancelled");
    expect(result.error?.code).toBe("CANCELLED");
    expect(counters.interrupts).toBe(1);
    // The late `done` was observed, so the directory is released.
    expect(await isolatedDirs(f.root)).toEqual([]);
  });

  test("a pending read that fails after abort settles cleanup without leaking the error", async () => {
    const f = await fixture();
    const gate = deferredNext();
    const counters = { interrupts: 0, reads: 0 };
    const running = executeCodeBuddy({
      request: f.request,
      context: f.context,
      query: gatedQuery(systemInit("s1"), gate, counters),
      emit: f.emit,
    });

    await waitFor(() => counters.reads === 2);
    f.controller.abort();
    expect(
      await settlesWithin(Promise.resolve(f.cleanups[0]!.cleanup()), 50),
    ).toBe(false);

    gate.rejectNext(new Error("PRIVATE_LATE_READ"));
    const result = await running;

    expect(result.status).toBe("cancelled");
    expect(result.error?.code).toBe("CANCELLED");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    // A late rejection is a settled stop, so the directory is released.
    expect(await isolatedDirs(f.root)).toEqual([]);
  });

  test("a late raw stream error after the terminal keeps the session, never leaks", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [systemInit("s1"), resultMessage({ session_id: "s1" })],
      throwAfterMessages: true,
    });
    const result = await executeCodeBuddy({
      request: f.request,
      context: f.context,
      query: fake.query,
      emit: f.emit,
    });

    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("BACKEND_ERROR");
    expect(result.session).toEqual({ backend: "codebuddy", id: "s1" });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });

  test("a raw stream error before the terminal is an adapter failure, never leaks", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [systemInit("s1")],
      throwAfterMessages: true,
    });
    const result = await executeCodeBuddy({
      request: f.request,
      context: f.context,
      query: fake.query,
      emit: f.emit,
    });

    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("ADAPTER_ERROR");
    expect(result.session).toEqual({ backend: "codebuddy", id: "s1" });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });

  test("event sink failures retain the session and never expose raw errors", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [systemInit("s1"), resultMessage({ session_id: "s1" })],
    });
    const result = await executeCodeBuddy({
      request: f.request,
      context: f.context,
      query: fake.query,
      emit: async () => {
        throw new Error("PRIVATE_SINK_ERROR");
      },
    });

    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("ADAPTER_ERROR");
    expect(result.session).toEqual({ backend: "codebuddy", id: "s1" });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });

  test("a late sink failure after earlier events keeps the session and never exposes raw errors", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [systemInit("s1"), resultMessage({ session_id: "s1" })],
    });
    let emitted = 0;
    const result = await executeCodeBuddy({
      request: f.request,
      context: f.context,
      query: fake.query,
      emit: async () => {
        emitted += 1;
        // Succeed on the session event, fail on the terminal usage snapshot.
        if (emitted > 1) throw new Error("PRIVATE_LATE_SINK_ERROR");
      },
    });

    expect(emitted).toBeGreaterThan(1);
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("ADAPTER_ERROR");
    expect(result.session).toEqual({ backend: "codebuddy", id: "s1" });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
});

describe("CodeBuddy through the real runner composition", () => {
  test("the production composition still rejects the same request the test backend runs", async () => {
    const f = await fixture();
    // The test backend above is host-internal and proves the offline seam only.
    // The real production composition must stay gated: no ambient-env anchor
    // was relaxed to run the fake transport.
    await expect(
      createCodeBuddyBackend().prepare(f.request, f.context),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
    await expect(
      prepareCodeBuddyExecution(f.request, f.context),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(CODEBUDDY_SDK_CAPABILITIES).toEqual({
      environmentIsolation: false,
      boundedCancellation: false,
      processSupervision: false,
    });
  });

  test("success reaches the runner with current result, events and one terminal event", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [
        systemInit("s1"),
        assistantMessage("s1", [{ type: "text", text: "hello" }]),
        resultMessage({ session_id: "s1" }),
      ],
    });

    const outcome = await runThroughRunner(f, fake);

    expect(outcome.status).toBe("success");
    expect(outcome.conclusion).toBe("success");
    expect(outcome.session).toEqual({ backend: "codebuddy", id: "s1" });
    expect(outcome.finalText).toBe("fake answer");
    expect(outcome.cleanupErrors ?? []).toEqual([]);

    const events = await readPersistedEvents(outcome);
    expect(
      events.filter((event) => event.kind === "session.started"),
    ).toHaveLength(1);
    expect(
      events.some(
        (event) =>
          event.kind === "message" &&
          (event.data as { text?: unknown }).text === "hello",
      ),
    ).toBe(true);
    // Single terminal event, always last.
    expect(
      events.filter((event) => event.kind === "run.finished"),
    ).toHaveLength(1);
    expect(events.at(-1)?.kind).toBe("run.finished");
    expect(await readIsolatedDirs(outcome)).toEqual([]);
  });

  test("a backend failure is normalized by the runner with current result, events and cleanup", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [
        systemInit("s1"),
        resultMessage({ session_id: "s1", is_error: true }),
      ],
    });

    const outcome = await runThroughRunner(f, fake);

    expect(outcome.status).toBe("failure");
    expect(outcome.conclusion).toBe("failure");
    expect(outcome.error?.code).toBe("BACKEND_ERROR");
    expect(outcome.session).toEqual({ backend: "codebuddy", id: "s1" });
    expect(outcome.cleanupErrors ?? []).toEqual([]);

    const events = await readPersistedEvents(outcome);
    expect(
      events.filter((event) => event.kind === "run.finished"),
    ).toHaveLength(1);
    expect(events.at(-1)?.kind).toBe("run.finished");
    const finished = events.at(-1)!.data as { status?: unknown };
    expect(finished.status).toBe("failure");
    expect(await readIsolatedDirs(outcome)).toEqual([]);
  });

  test("a timeout is reported without a leaked directory when the transport observes abort", async () => {
    const f = await fixture();
    const fake = createFakeCodeBuddySdk({
      messages: [systemInit("s1")],
      hangUntilAbort: true,
    });

    const outcome = await runThroughRunner(f, fake, { timeoutSeconds: 1 });

    expect(outcome.status).toBe("timed_out");
    expect(outcome.conclusion).toBe("failure");
    expect(outcome.cleanupErrors ?? []).toEqual([]);
    expect(await readIsolatedDirs(outcome)).toEqual([]);

    const events = await readPersistedEvents(outcome);
    expect(
      events.filter((event) => event.kind === "run.finished"),
    ).toHaveLength(1);
    expect(events.at(-1)?.kind).toBe("run.finished");
  });
});

describe("CodeBuddy source invariants", () => {
  const baseActionRoot = resolve(import.meta.dir, "..");

  test("no static optional-SDK import and no ambient environment mutation", async () => {
    for (const file of ["execution.ts", "adapter.ts"]) {
      const source = await readFile(
        join(baseActionRoot, "src", "backends", "codebuddy", file),
        "utf8",
      );
      expect(source).not.toMatch(
        /(?:from|require\()\s*["']@tencent-ai\/agent-sdk["']/,
      );
      expect(source).not.toMatch(/process\.env(?:\.|\[)/);
      expect(source).not.toMatch(/outputFormat\s*:/);
      expect(source).not.toMatch(/extraArgs\s*:/);
    }
  });
});
