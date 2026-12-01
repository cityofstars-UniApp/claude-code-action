import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createAgentRunner } from "../src/run-agent";
import { BACKEND_CANDIDATES } from "../src/backends/registry";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  McpServerStatus,
  Options,
  Query,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  ClaudeQuery,
} from "../src/backends/claude/execution";
import { createClaudeBackend } from "../src/backends/claude/adapter";
import {
  buildClaudeEnvironment,
  claudeResultExceedsMaxTurns,
  isClaudeTerminalSuccess,
  createClaudeReduction,
  executeClaude,
  finishClaudeReduction,
  reduceClaudeMessage,
} from "../src/backends/claude/execution";
import {
  createTrustedHostContext,
  parseBackendEvent,
  type AgentBackend,
  type AgentRunRequest,
  type BackendContext,
  type BackendEvent,
  type CredentialGrant,
  type McpServerDefinition,
} from "../src/contracts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function fixture(
  hostServers: McpServerDefinition[] = [],
  credentialGrants: CredentialGrant[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), "claude-adapter-test-"));
  roots.push(root);
  const requestFile = join(root, "request.txt");
  await writeFile(requestFile, "/actual-request");
  const controller = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const events: BackendEvent[] = [];
  const host = createTrustedHostContext(
    {
      target: "windows-local",
      approvedWorkspaceRoots: [root],
      approvedTempRoots: [root],
      requiredControls: [],
      enforcedNativeDenyRules: {},
      protectedMcpServerIds: [],
      trustedConfigPaths: [],
      toolEnvGrants: ["MCP_TOKEN"],
      verifiedExternalControls: [],
    },
    hostServers,
    { credentialGrants },
  );
  const context: BackendContext = {
    runId: "test-run",
    runDir: root,
    signal: controller.signal,
    host,
    registerCleanup(cleanup) {
      cleanups.push(cleanup);
    },
  };
  const request: AgentRunRequest = {
    backend: "claude",
    cwd: root,
    prompt: { requestFile },
    installation: { policy: "preinstalled" },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "read-only", requiredControls: [] },
    backendOptions: {},
  };
  return {
    root,
    context,
    request,
    controller,
    cleanups,
    events,
    emit: async (event: BackendEvent) => {
      events.push(parseBackendEvent(event));
    },
  };
}

function terminal(overrides: Record<string, unknown> = {}): SDKResultMessage {
  // Native wire fixtures are intentionally minimal; transport itself uses SDK public types.
  return {
    type: "result",
    subtype: "success",
    session_id: "session-1",
    uuid: "result-1",
    is_error: false,
    num_turns: 1,
    result: "",
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: 0,
    },
    total_cost_usd: 0,
    modelUsage: {},
    ...overrides,
  } as unknown as SDKResultMessage;
}
function native(value: unknown): SDKMessage {
  return value as SDKMessage;
}

function fakeSdk(
  messages: SDKMessage[],
  hooks: {
    onPrompt?: (
      message: SDKUserMessage,
      options: Options,
    ) => void | Promise<void>;
    statuses?: McpServerStatus[];
    statusQuery?: () => Promise<McpServerStatus[]>;
    interrupt?: () => Promise<undefined>;
    close?: () => void | Promise<void>;
    afterMessage?: (index: number) => void;
    fail?: boolean;
  } = {},
) {
  const calls: string[] = [];
  let options: Options | undefined;
  let promptIterator: AsyncIterator<SDKUserMessage> | undefined;
  let promptEnd: Promise<IteratorResult<SDKUserMessage>> | undefined;
  const transport: ClaudeQuery = (input) => {
    calls.push("query");
    options = input.options!;
    if (typeof input.prompt === "string") throw new Error("stream required");
    promptIterator = input.prompt[Symbol.asyncIterator]();
    const generator = (async function* () {
      const first = await promptIterator!.next();
      if (!first.done) await hooks.onPrompt?.(first.value, options!);
      promptEnd = promptIterator!.next();
      for (const [index, message] of messages.entries()) {
        yield message;
        hooks.afterMessage?.(index);
      }
      if (hooks.fail) throw new Error("PRIVATE_RAW_ERROR sk-never-leak");
    })();
    return Object.assign(generator, {
      interrupt: () => {
        calls.push("interrupt");
        return hooks.interrupt?.() ?? Promise.resolve(undefined);
      },
      close: () => {
        calls.push("close");
        return hooks.close?.();
      },
      mcpServerStatus: async () => {
        calls.push("mcp-status");
        return hooks.statusQuery
          ? await hooks.statusQuery()
          : (hooks.statuses ?? []);
      },
    }) as Query;
  };
  return {
    transport,
    calls,
    get options() {
      return options;
    },
    get promptEnd() {
      return promptEnd;
    },
  };
}

function mcp(id: string, required = false): McpServerDefinition {
  return {
    id,
    required,
    transport: { type: "http", url: "https://mcp.invalid" },
    envRefs: {},
    toolGrants: ["lookup"],
  };
}

describe("Claude adapter fail-closed preparation", () => {
  test("all candidate profiles reject before SDK, even with injected transport", async () => {
    const f = await fixture();
    const sdk = fakeSdk([]);
    for (const profile of [
      "read-only",
      "workspace-write",
      "external-sandbox",
    ] as const) {
      await expect(
        createClaudeBackend({ query: sdk.transport }).prepare(
          { ...f.request, policy: { profile, requiredControls: [] } },
          f.context,
        ),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
    }
    expect(sdk.calls).toEqual([]);
  });
  test("environment is a complete explicit allowlist, never inherited", () => {
    const env = buildClaudeEnvironment("isolated");
    expect(env.HOME).toBe("isolated");
    expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(env.PATH).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(Object.keys(env).length).toBe(10);
  });
});

describe("Claude offline execution and pure reduction", () => {
  test("explicit context/request order, no adjacent discovery, public append/model/resume/schema", async () => {
    const f = await fixture();
    const contextFile = join(f.root, "context.txt");
    const systemFile = join(f.root, "system.txt");
    const schemaFile = join(f.root, "schema.json");
    await writeFile(contextFile, "context-first");
    await writeFile(systemFile, "append-system");
    await writeFile(schemaFile, '{"type":"boolean"}');
    await writeFile(
      join(f.root, "claude-user-request.txt"),
      "must-not-discover",
    );
    let received: unknown;
    let endSettled = false;
    const sdk = fakeSdk([terminal({ structured_output: false })], {
      onPrompt(message) {
        received = message.message.content;
      },
    });
    const result = await executeClaude({
      ...f,
      request: {
        ...f.request,
        prompt: {
          ...f.request.prompt,
          contextFile,
          appendSystemPromptFile: systemFile,
        },
        model: "test-model",
        resume: { backend: "claude", id: "prior" },
        outputSchemaFile: schemaFile,
      },
      query: sdk.transport,
      sdkOptions: { maxTurns: 2 },
      emit: async (event) => {
        if (sdk.promptEnd)
          void sdk.promptEnd.then(() => {
            endSettled = true;
          });
        expect(endSettled).toBe(false);
        await f.emit(event);
      },
    });
    expect(received).toEqual([
      { type: "text", text: "context-first" },
      { type: "text", text: "/actual-request" },
    ]);
    expect(sdk.options).toMatchObject({
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      model: "test-model",
      resume: "prior",
      maxTurns: 2,
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: "append-system",
      },
      outputFormat: { type: "json_schema", schema: { type: "boolean" } },
    });
    expect(result).toMatchObject({
      status: "success",
      finalText: "",
      structuredOutput: false,
    });
    expect(result.exitCode).toBeUndefined();
    expect((await sdk.promptEnd)?.done).toBe(true);
    expect(
      f.events.find((event) => event.kind === "usage.updated")?.data,
    ).toMatchObject({ inputTokens: 0, cacheReadTokens: null });
    expect(f.cleanups.length).toBe(2);
    for (const cleanup of f.cleanups.reverse()) await cleanup();
  });

  test("structured false/zero/null presence and is_error failure; reducer leaves previous state unchanged", () => {
    for (const value of [false, 0, null]) {
      const initial = createClaudeReduction();
      const { state } = reduceClaudeMessage(
        initial,
        terminal({ structured_output: value, is_error: true }),
      );
      expect(initial.terminal).toBeUndefined();
      const result = finishClaudeReduction(state);
      expect(result.status).toBe("failure");
      expect(Object.hasOwn(result, "structuredOutput")).toBe(true);
      expect(result.structuredOutput).toBe(value);
    }
  });

  test("message/tool/usage normalized, unknown native opt-in, emissions awaited", async () => {
    const f = await fixture();
    const nativeMessages = [
      native({
        type: "assistant",
        session_id: "session-1",
        message: {
          content: [
            { type: "text", text: "hello" },
            {
              type: "tool_use",
              id: "tool-1",
              name: "mcp__docs__lookup",
              input: false,
            },
          ],
        },
      }),
      native({
        type: "user",
        session_id: "session-1",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-1",
              is_error: true,
              content: "PRIVATE_TOOL_ERROR",
            },
          ],
        },
      }),
      native({ type: "future-native", secret: "PRIVATE_UNKNOWN" }),
      terminal(),
    ];
    const sdk = fakeSdk(nativeMessages);
    let pending = false;
    const captured: SDKMessage[] = [];
    const result = await executeClaude({
      ...f,
      request: { ...f.request, captureNativeOutput: true },
      query: sdk.transport,
      appendNative: async (message) => {
        captured.push(message);
      },
      emit: async (event) => {
        expect(pending).toBe(false);
        pending = true;
        await Promise.resolve();
        await f.emit(event);
        pending = false;
      },
    });
    expect(result.status).toBe("success");
    expect(f.events).toContainEqual({
      kind: "tool.started",
      data: { tool: "mcp__docs__lookup", nativeId: "tool-1", input: false },
    });
    expect(f.events).toContainEqual({
      kind: "tool.finished",
      data: {
        tool: "mcp__docs__lookup",
        nativeId: "tool-1",
        status: "failure",
      },
    });
    expect(captured).toEqual(nativeMessages);
    expect(JSON.stringify(f.events)).not.toContain("PRIVATE");
  });

  test("missing terminal and raw exception retain partial session without leaking", async () => {
    const f = await fixture();
    for (const fail of [false, true]) {
      const sdk = fakeSdk(
        [native({ type: "system", subtype: "init", session_id: "partial" })],
        { fail },
      );
      const result = await executeClaude({ ...f, query: sdk.transport });
      expect(result).toMatchObject({
        status: "failure",
        session: { backend: "claude", id: "partial" },
        error: { code: fail ? "ADAPTER_ERROR" : "PROTOCOL_ERROR" },
      });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_RAW_ERROR");
      expect(result.exitCode).toBeUndefined();
    }
  });

  test("rejects invalid internal maxTurns and unknown raw SDK options before transport", async () => {
    const f = await fixture();
    const sdk = fakeSdk([]);
    for (const maxTurns of [0, -1, 1.5, Infinity, NaN]) {
      const result = await executeClaude({
        ...f,
        query: sdk.transport,
        sdkOptions: { maxTurns },
      });
      expect(result.error?.code).toBe("INVALID_INPUT");
    }
    const result = await executeClaude({
      ...f,
      query: sdk.transport,
      sdkOptions: { permissionMode: "bypassPermissions" } as unknown as Pick<
        Options,
        "maxTurns"
      >,
    });
    expect(result.error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect(sdk.calls).toEqual([]);
  });

  test("no implicit real transport; raw argv and undeclared policy controls reject", async () => {
    const f = await fixture();
    expect((await executeClaude(f)).error?.code).toBe("UNSUPPORTED_CAPABILITY");
    const sdk = fakeSdk([]);
    for (const request of [
      { ...f.request, argv: ["--dangerously-skip-permissions"] },
      {
        ...f.request,
        policy: { ...f.request.policy, requiredControls: ["unverified"] },
      },
    ]) {
      expect(
        (await executeClaude({ ...f, request, query: sdk.transport })).error
          ?.code,
      ).toBe("UNSUPPORTED_CAPABILITY");
    }
    expect(sdk.calls).toEqual([]);
  });
});

describe("Claude terminal and cleanup regressions", () => {
  test("first terminal returns and cleans up without requesting EOF", async () => {
    const f = await fixture();
    let nextCalls = 0;
    let closed = false;
    const transport: ClaudeQuery = () =>
      ({
        next: async () => {
          if (++nextCalls === 1) return { done: false, value: terminal() };
          return await new Promise(() => {});
        },
        interrupt: async () => undefined,
        close: () => {
          closed = true;
        },
      }) as unknown as Query;
    const result = await executeClaude({ ...f, query: transport });
    expect(result.status).toBe("success");
    expect(nextCalls).toBe(1);
    expect(closed).toBe(true);
    expect(result.exitCode).toBeUndefined();
  });

  test("pure terminal helpers and execution enforce maxTurns boundary", async () => {
    expect(isClaudeTerminalSuccess(terminal())).toBe(true);
    for (const flag of [undefined, null, 0, ""]) {
      expect(isClaudeTerminalSuccess(terminal({ is_error: flag }))).toBe(true);
    }
    expect(isClaudeTerminalSuccess(terminal({ is_error: true }))).toBe(false);
    expect(
      isClaudeTerminalSuccess(terminal({ subtype: "error_max_turns" })),
    ).toBe(false);
    for (const turns of [0, 1, 2, 3]) {
      const message = terminal({ num_turns: turns });
      expect(claudeResultExceedsMaxTurns(message, 2)).toBe(turns > 2);
      expect(claudeResultExceedsMaxTurns(message, undefined)).toBe(false);
      const f = await fixture();
      const result = await executeClaude({
        ...f,
        query: fakeSdk([message]).transport,
        sdkOptions: { maxTurns: 2 },
      });
      expect(result.status).toBe(turns > 2 ? "failure" : "success");
    }
  });

  test("malformed runtime terminals fail closed despite SDK static types", async () => {
    for (const overrides of [
      { num_turns: NaN },
      { num_turns: Infinity },
      { num_turns: -1 },
      { num_turns: 1.5 },
      { num_turns: Number.MAX_SAFE_INTEGER + 1 },
      { num_turns: undefined },
      { num_turns: "1" },
      { subtype: "future_success" },
      { subtype: undefined },
      { is_error: undefined },
      { usage: null },
    ]) {
      const f = await fixture();
      const result = await executeClaude({
        ...f,
        query: fakeSdk([terminal(overrides)]).transport,
      });
      expect(result.status).toBe("failure");
      expect(result.error?.code).toBe("PROTOCOL_ERROR");
    }
  });

  test.each([123, "", undefined])(
    "invalid terminal/init session identity %p cannot become success",
    async (sessionId) => {
      const f = await fixture();
      for (const messages of [
        [terminal({ session_id: sessionId })],
        [
          native({ type: "system", subtype: "init", session_id: sessionId }),
          terminal(),
        ],
        [
          native({ type: "system", subtype: "init", session_id: "earlier" }),
          terminal(),
        ],
      ]) {
        const result = await executeClaude({
          ...f,
          query: fakeSdk(messages).transport,
        });
        expect(result.status).toBe("failure");
        expect(result.error?.code).toBe("PROTOCOL_ERROR");
      }
    },
  );

  test("abort inside query still closes the allocated stream", async () => {
    const f = await fixture();
    const calls: string[] = [];
    const transport: ClaudeQuery = () => {
      f.controller.abort();
      return {
        next: async () => {
          throw new Error("must not read");
        },
        interrupt: async () => {
          calls.push("interrupt");
          return undefined;
        },
        close: () => {
          calls.push("close");
        },
      } as unknown as Query;
    };
    const result = await executeClaude({ ...f, query: transport });
    expect(result.status).toBe("cancelled");
    expect(calls).toEqual(["interrupt", "close"]);
  });

  test("abort removes the listener even when transport next never settles", async () => {
    const f = await fixture();
    const removed = spyOn(f.context.signal, "removeEventListener");
    let abortedListener:
      | Parameters<AbortSignal["addEventListener"]>[1]
      | undefined;
    const added = spyOn(f.context.signal, "addEventListener");
    const transport: ClaudeQuery = () =>
      ({
        next: () => {
          abortedListener = added.mock.calls
            .filter(([name]) => name === "abort")
            .at(-1)?.[1];
          f.controller.abort();
          return new Promise(() => {});
        },
        interrupt: async () => undefined,
        close: () => {},
      }) as unknown as Query;
    try {
      expect((await executeClaude({ ...f, query: transport })).status).toBe(
        "cancelled",
      );
      expect(abortedListener).toBeDefined();
      expect(
        removed.mock.calls.some(
          ([name, listener]) =>
            name === "abort" && listener === abortedListener,
        ),
      ).toBe(true);
    } finally {
      added.mockRestore();
      removed.mockRestore();
    }
  });

  test("offline schema compiler rejects invalid schemas before transport", async () => {
    const f = await fixture();
    const schemaFile = join(f.root, "invalid-schema.json");
    const sdk = fakeSdk([]);
    for (const schema of [
      "{",
      '{"type":"not-a-type"}',
      '{"$ref":"https://schema.invalid/private"}',
      '{"$async":true,"type":"object"}',
    ]) {
      await writeFile(schemaFile, schema);
      const result = await executeClaude({
        ...f,
        request: { ...f.request, outputSchemaFile: schemaFile },
        query: sdk.transport,
      });
      expect(result.status).toBe("failure");
      expect(["INVALID_INPUT", "UNSUPPORTED_CAPABILITY"]).toContain(
        result.error?.code ?? "",
      );
    }
    expect(sdk.calls).toEqual([]);
  });

  test("LIFO cleanup closes the stream while config still exists, then removes config", async () => {
    const f = await fixture();
    let configDir = "";
    let closeSawConfig = false;
    const sdk = fakeSdk([terminal()], {
      onPrompt(_message, options) {
        configDir = options.env!.CLAUDE_CONFIG_DIR!;
      },
      close: async () => {
        await access(configDir);
        closeSawConfig = true;
      },
    });
    const result = await executeClaude({ ...f, query: sdk.transport });
    expect(result.status).toBe("success");
    expect(closeSawConfig).toBe(true);
    await access(configDir);
    for (const cleanup of [...f.cleanups].reverse()) await cleanup();
    await expect(access(configDir)).rejects.toThrow();
    expect(sdk.calls.filter((call) => call === "close")).toHaveLength(1);
  });

  test("critical close failures and timeouts are retained without overwriting cancellation", async () => {
    for (const timeout of [false, true]) {
      const f = await fixture();
      const sdk = fakeSdk([terminal()], {
        onPrompt() {
          f.controller.abort();
        },
        close: () =>
          timeout
            ? new Promise<void>(() => {})
            : Promise.reject(new Error("PRIVATE_CLOSE")),
      });
      const result = await executeClaude({ ...f, query: sdk.transport });
      expect(result.status).toBe("cancelled");
      expect(result.exitCode).toBeUndefined();
      for (const cleanup of [...f.cleanups].reverse()) {
        const failure = await Promise.resolve()
          .then(cleanup)
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(failure).toMatchObject({
          code: "CLEANUP_ERROR",
          failedControls: ["close"],
        });
        expect(String(failure)).not.toContain("PRIVATE_CLOSE");
      }
      await expect(
        access(sdk.options!.env!.CLAUDE_CONFIG_DIR!),
      ).rejects.toThrow();
    }
  });
});

describe("real runner/writer with fake Claude transport", () => {
  test.each([
    "success",
    "cancelled",
    "cleanup-failure",
    "schema-false",
  ] as const)("persists %s lifecycle end to end", async (scenario) => {
    const f = await fixture();
    let configDir = "";
    const partial = native({
      type: "assistant",
      session_id: "session-1",
      message: { content: [{ type: "text", text: "partial answer" }] },
    });
    const sdk = fakeSdk([partial, terminal({ structured_output: false })], {
      onPrompt(_message, options) {
        configDir = options.env!.CLAUDE_CONFIG_DIR!;
      },
      afterMessage(index) {
        if (scenario === "cancelled" && index === 0) f.controller.abort();
      },
      close() {
        if (scenario === "cleanup-failure")
          throw new Error("PRIVATE_CLOSE_FAILURE");
      },
    });
    // Internal harness only: production createClaudeBackend stays fail-closed.
    const backend: AgentBackend = {
      id: "claude",
      prepare: async (request, context) => ({
        descriptor: {
          id: "claude",
          version: "offline-test",
          platform: "win32",
          architecture: "x64",
          capabilities: new Set(["structured-output"]),
        },
        execute: (emit) =>
          executeClaude({ request, context, query: sdk.transport, emit }),
      }),
    };
    let request = f.request;
    if (scenario === "schema-false") {
      const schemaFile = join(f.root, "boolean-schema.json");
      await writeFile(schemaFile, '{"type":"boolean"}');
      request = { ...request, outputSchemaFile: schemaFile };
    }
    const runner = createAgentRunner({
      backend,
      abortGraceMs: 500,
      cleanupTimeoutMs: 1000,
    });
    const outcome = await runner(request, {
      host: f.context.host,
      signal: f.controller.signal,
    });
    const expectedStatus =
      scenario === "cleanup-failure"
        ? "failure"
        : scenario === "cancelled"
          ? "cancelled"
          : "success";
    expect(outcome.status).toBe(expectedStatus);
    expect(outcome.session?.id).toBe("session-1");
    expect(outcome.exitCode).toBeUndefined();
    const persisted = JSON.parse(
      await readFile(outcome.artifacts.resultFile!, "utf8"),
    );
    expect(persisted.status).toBe(expectedStatus);
    const events = (await readFile(outcome.artifacts.eventsFile!, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events[0].kind).toBe("run.started");
    expect(events.at(-1).kind).toBe("run.finished");
    expect(
      events.filter((event) => event.kind === "run.finished"),
    ).toHaveLength(1);
    expect(events.some((event) => event.kind === "session.started")).toBe(true);
    expect(
      events.some(
        (event) =>
          event.kind === "message" && event.data.text === "partial answer",
      ),
    ).toBe(true);
    if (scenario === "schema-false") {
      expect(Object.hasOwn(persisted, "structuredOutput")).toBe(true);
      expect(persisted.structuredOutput).toBe(false);
    }
    if (scenario === "cancelled") expect(outcome.error?.code).toBe("CANCELLED");
    if (scenario === "cleanup-failure") {
      expect(outcome.error?.code).toBe("CLEANUP_ERROR");
      expect(outcome.cleanupErrors?.some((error) => error.critical)).toBe(true);
      expect(JSON.stringify(persisted)).not.toContain("PRIVATE_CLOSE_FAILURE");
    }
    expect(sdk.calls.filter((call) => call === "close")).toHaveLength(1);
    await expect(access(configDir)).rejects.toThrow();
  });
});

const NODE_PATH =
  process.platform === "win32"
    ? "C:/Program Files/nodejs/node.exe"
    : "/usr/bin/node";

type ClaudeSpawnRequest = Parameters<
  NonNullable<Options["spawnClaudeCodeProcess"]>
>[0];

/** Real node .mjs entry plus an explicit host Node; the entry only runs a
 * marker write, so a marker would prove a real child had been spawned. */
async function runtimeFixture() {
  const f = await fixture(
    [],
    [{ ref: "claude-auth", envNames: ["ANTHROPIC_API_KEY"] }],
  );
  const entry = join(f.root, "offline-claude-cli.mjs");
  const marker = join(f.root, "offline-claude-cli.spawned");
  await writeFile(
    entry,
    'import { writeFileSync } from "node:fs";\n' +
      `writeFileSync(${JSON.stringify(marker)}, "spawned");\n`,
  );
  const installation = {
    policy: "preinstalled" as const,
    version: BACKEND_CANDIDATES.claude.cliVersion,
    executablePath: entry,
  };
  return { ...f, entry, marker, installation };
}

function hostRuntime(initialization?: {
  credentialRefs?: Record<string, string>;
  resolveCredential?: (ref: string) => string;
}) {
  return {
    entry: { kind: "node-script" as const },
    hostNode: { path: NODE_PATH, confirmed: true as const },
    initialization: initialization ?? {
      credentialRefs: { ANTHROPIC_API_KEY: "claude-auth" },
      resolveCredential: () => "explicit-api-key",
    },
  };
}

describe("Claude host-only runtime spawn authority", () => {
  test.each(["success", "cancelled"] as const)(
    "captured runtime spawn hook rejects after %s cleanup and never spawns",
    async (scenario) => {
      const f = await runtimeFixture();
      await access(f.entry);
      const sdk = fakeSdk([terminal()]);
      let options: Options | undefined;
      const transport: ClaudeQuery = (input) => {
        options = input.options;
        if (scenario === "cancelled") f.controller.abort();
        return sdk.transport(input);
      };
      const result = await executeClaude({
        ...f,
        request: { ...f.request, installation: f.installation },
        query: transport,
        runtime: hostRuntime(),
      });
      expect(result.status).toBe(scenario);
      expect(result.exitCode).toBeUndefined();
      const hook = options!.spawnClaudeCodeProcess;
      expect(hook).toBeDefined();
      // The runner drains the same LIFO registry after the adapter returned.
      for (const cleanup of [...f.cleanups].reverse()) await cleanup();
      // Structurally valid for the pinned spawn hook, so a missing guard would
      // really launch the fake entry (and leave its marker behind).
      const spawnRequest: ClaudeSpawnRequest = {
        command: "node",
        args: [realpathSync(f.entry)],
        cwd: realpathSync(options!.cwd!),
        env: options!.env!,
        signal: new AbortController().signal,
      };
      let failure: unknown;
      try {
        hook!(spawnRequest);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeDefined();
      if (scenario === "cancelled") {
        // Host cancellation is observed before any process acquisition.
        expect((failure as Error).name).toBe("AbortError");
      } else {
        expect(failure).toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
      }
      await expect(access(f.marker)).rejects.toThrow();
    },
  );

  test.each([".cjs", ".MJS"] as const)(
    "unsupported %s runtime entry rejects before query or initialization side effects",
    async (extension) => {
      const f = await runtimeFixture();
      const entry = join(f.root, `offline-claude-cli${extension}`);
      await writeFile(entry, "process.exit(0);\n");
      let queried = false;
      let initialized = 0;
      const result = await executeClaude({
        ...f,
        request: {
          ...f.request,
          installation: { ...f.installation, executablePath: entry },
        },
        query: (input) => {
          queried = true;
          return fakeSdk([]).transport(input);
        },
        runtime: hostRuntime({
          credentialRefs: { ANTHROPIC_API_KEY: "claude-auth" },
          resolveCredential: () => {
            initialized++;
            return "explicit-api-key";
          },
        }),
      });
      expect(result.status).toBe("failure");
      expect(result.error?.code).toBe("UNSUPPORTED_CAPABILITY");
      expect(result.exitCode).toBeUndefined();
      expect(queried).toBe(false);
      expect(initialized).toBe(0);
      expect(f.cleanups).toEqual([]);
    },
  );

  test("runtime and initialize are mutually exclusive before any initialization", async () => {
    const f = await runtimeFixture();
    let initialized = 0;
    let queried = false;
    const result = await executeClaude({
      ...f,
      request: { ...f.request, installation: f.installation },
      initialize: async () => {
        initialized++;
      },
      query: (input) => {
        queried = true;
        return fakeSdk([]).transport(input);
      },
      runtime: hostRuntime({
        credentialRefs: { ANTHROPIC_API_KEY: "claude-auth" },
        resolveCredential: () => {
          initialized++;
          return "explicit-api-key";
        },
      }),
    });
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect(initialized).toBe(0);
    expect(queried).toBe(false);
    expect(f.cleanups).toEqual([]);
  });
});

describe("Claude MCP and lifecycle", () => {
  test("required MCP retries missing and pending until connected before yielding prompt", async () => {
    const f = await fixture([mcp("required", true)]);
    let checks = 0;
    let yielded = false;
    const sdk = fakeSdk([terminal()], {
      statusQuery: async () => {
        expect(yielded).toBe(false);
        checks++;
        return checks === 1
          ? []
          : [
              {
                name: "required",
                status: checks === 2 ? "pending" : "connected",
              },
            ];
      },
      onPrompt() {
        expect(checks).toBe(3);
        yielded = true;
      },
    });
    const result = await executeClaude({
      ...f,
      query: sdk.transport,
      mcpReadiness: { timeoutMs: 100, pollMs: 2 },
    });
    expect(result.status).toBe("success");
    expect(yielded).toBe(true);
  });

  test("permanently pending or hanging status is bounded without yielding prompt", async () => {
    for (const hanging of [false, true]) {
      const f = await fixture([mcp("required", true)]);
      let yielded = false;
      const sdk = fakeSdk([terminal()], {
        statusQuery: () =>
          hanging
            ? new Promise(() => {})
            : Promise.resolve([{ name: "required", status: "pending" }]),
        onPrompt() {
          yielded = true;
        },
      });
      const result = await executeClaude({
        ...f,
        query: sdk.transport,
        mcpReadiness: { timeoutMs: 20, pollMs: 2 },
      });
      expect(result.error?.code).toBe("UNSUPPORTED_CAPABILITY");
      expect(yielded).toBe(false);
      expect(sdk.calls).toContain("close");
    }
  });

  test("host signal cancels readiness polling delay and never yields prompt", async () => {
    const f = await fixture([mcp("required", true)]);
    let yielded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sdk = fakeSdk([terminal()], {
      statusQuery: async () => {
        timer = setTimeout(() => f.controller.abort(), 5);
        return [{ name: "required", status: "pending" }];
      },
      onPrompt() {
        yielded = true;
      },
    });
    try {
      const result = await executeClaude({
        ...f,
        query: sdk.transport,
        mcpReadiness: { timeoutMs: 100, pollMs: 50 },
      });
      expect(result.status).toBe("cancelled");
      expect(yielded).toBe(false);
      expect(sdk.calls.filter((call) => call === "mcp-status")).toHaveLength(1);
      expect(sdk.calls).toContain("close");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  });

  test("merge host/user MCP; authorize header refs; required readiness before prompt", async () => {
    const hostServer = {
      ...mcp("host", true),
      headerRefs: { Authorization: "DOCS_TOKEN" },
    };
    const f = await fixture(
      [hostServer],
      [{ ref: "DOCS_TOKEN", headerNames: ["Authorization"] }],
    );
    let promptSeen = false;
    const sdk = fakeSdk([terminal()], {
      statuses: [{ name: "host", status: "connected" }],
      onPrompt() {
        expect(sdk.calls).toContain("mcp-status");
        promptSeen = true;
      },
    });
    const result = await executeClaude({
      ...f,
      request: { ...f.request, mcpServers: [mcp("user")] },
      query: sdk.transport,
      resolveCredential: async () => "resolved-secret",
    });
    expect(result.status).toBe("success");
    expect(promptSeen).toBe(true);
    expect(sdk.options?.mcpServers).toMatchObject({
      host: { headers: { Authorization: "resolved-secret" } },
      user: { type: "http" },
    });
    const canUse = sdk.options?.canUseTool;
    expect(canUse).toBeDefined();
    const permissionContext: Parameters<NonNullable<Options["canUseTool"]>>[2] =
      {
        signal: new AbortController().signal,
        toolUseID: "test-tool",
        requestId: "test-request",
      };
    expect(
      (await canUse!("mcp__host__lookup", {}, permissionContext))?.behavior,
    ).toBe("allow");
    expect(
      (await canUse!("mcp__host__delete", {}, permissionContext))?.behavior,
    ).toBe("deny");
    expect((await canUse!("Bash", {}, permissionContext))?.behavior).toBe(
      "deny",
    );
    expect(JSON.stringify(f.events)).not.toContain("resolved-secret");
  });

  test.each(["needs-auth", "failed"] as const)(
    "required MCP %s fails immediately without a prompt",
    async (status) => {
      const f = await fixture([mcp("required", true)]);
      let promptSeen = false;
      const sdk = fakeSdk([terminal()], {
        statuses: [{ name: "required", status }],
        onPrompt() {
          promptSeen = true;
        },
      });
      const result = await executeClaude({ ...f, query: sdk.transport });
      expect(result.error?.code).toBe("UNSUPPORTED_CAPABILITY");
      expect(promptSeen).toBe(false);
      expect(sdk.calls).toEqual(["query", "mcp-status", "interrupt", "close"]);
    },
  );

  test("MCP collision, ungranted refs and unsupported cwd never reach SDK", async () => {
    const f = await fixture([mcp("host")]);
    const sdk = fakeSdk([]);
    let resolutions = 0;
    const variants = [
      mcp("host"),
      { ...mcp("user"), headerRefs: { Authorization: "NOT_GRANTED" } },
      {
        ...mcp("stdio"),
        transport: {
          type: "stdio" as const,
          command: "fake",
          argv: [],
          cwd: f.root,
        },
      },
    ];
    for (const server of variants) {
      const result = await executeClaude({
        ...f,
        request: { ...f.request, mcpServers: [server] },
        query: sdk.transport,
        resolveCredential: () => {
          resolutions++;
          return "secret";
        },
      });
      expect(result.status).toBe("failure");
    }
    expect(resolutions).toBe(0);
    expect(sdk.calls).toEqual([]);
  });

  test("pre-abort covers file reads; midstream cancellation is bounded interrupt -> abort -> close with no exit assertion", async () => {
    const f = await fixture();
    const before = fakeSdk([]);
    f.controller.abort();
    expect(
      (await executeClaude({ ...f, query: before.transport })).status,
    ).toBe("cancelled");
    expect(before.calls).toEqual([]);

    const live = await fixture();
    const calls: string[] = [];
    const transport: ClaudeQuery = ({ options }) => {
      expect(live.cleanups.length).toBe(2);
      options!.abortController!.signal.addEventListener("abort", () =>
        calls.push("abort"),
      );
      let count = 0;
      return {
        next: async () => {
          if (count++ === 0)
            return {
              done: false,
              value: native({
                type: "system",
                subtype: "init",
                session_id: "partial",
              }),
            };
          live.controller.abort();
          return await new Promise(() => {});
        },
        interrupt: () => {
          calls.push("interrupt");
          return new Promise(() => {});
        },
        close: () => {
          calls.push("close");
        },
      } as unknown as Query;
    };
    const result = await executeClaude({ ...live, query: transport });
    expect(result).toMatchObject({
      status: "cancelled",
      session: { id: "partial" },
    });
    expect(result.exitCode).toBeUndefined();
    expect(calls).toEqual(["interrupt", "abort", "close"]);
    for (const cleanup of [...live.cleanups].reverse()) {
      await expect(Promise.resolve().then(cleanup)).rejects.toMatchObject({
        code: "CLEANUP_ERROR",
        failedControls: ["interrupt"],
      });
    }
    expect(calls).toEqual(["interrupt", "abort", "close"]);
  });

  test("runner signal owns cancellation; large request timeout creates no local timer", async () => {
    const f = await fixture();
    const calls: string[] = [];
    const transport: ClaudeQuery = () =>
      ({
        next: () => {
          f.controller.abort();
          return new Promise(() => {});
        },
        interrupt: async () => {
          calls.push("interrupt");
          return undefined;
        },
        close: () => {
          calls.push("close");
        },
      }) as unknown as Query;
    const result = await executeClaude({
      ...f,
      request: { ...f.request, timeoutSeconds: Number.MAX_SAFE_INTEGER },
      query: transport,
    });
    expect(result.status).toBe("cancelled");
    expect(result.error?.code).toBe("CANCELLED");
    expect(result.exitCode).toBeUndefined();
    expect(calls).toEqual(["interrupt", "close"]);
  });

  test("event sink failures retain the session and never expose raw errors", async () => {
    const f = await fixture();
    const sdk = fakeSdk([terminal()]);
    const result = await executeClaude({
      ...f,
      query: sdk.transport,
      emit: async () => {
        throw new Error("PRIVATE_SINK_ERROR");
      },
    });
    expect(result.status).toBe("failure");
    expect(result.session?.id).toBe("session-1");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });

  test("cancelled credential resolution cannot start query", async () => {
    const f = await fixture(
      [],
      [{ ref: "DOCS_TOKEN", headerNames: ["Authorization"] }],
    );
    const sdk = fakeSdk([]);
    const result = await executeClaude({
      ...f,
      request: {
        ...f.request,
        mcpServers: [
          { ...mcp("docs"), headerRefs: { Authorization: "DOCS_TOKEN" } },
        ],
      },
      query: sdk.transport,
      resolveCredential: async () => {
        f.controller.abort();
        return "do-not-use";
      },
    });
    expect(result.status).toBe("cancelled");
    expect(sdk.calls).toEqual([]);
  });
});
