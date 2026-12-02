import { afterEach, describe, expect, test } from "bun:test";
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKEND_CANDIDATES } from "../src/backends/registry";
import {
  createCodexBackend,
  prepareCodexExecution,
} from "../src/backends/codex/adapter";
import {
  buildCodexEnvironment,
  executeCodex,
  resolveCodexControls,
  type CodexInput,
  type CodexSdkModule,
  type CodexSdkOptionsLike,
  type CodexThreadLike,
  type CodexThreadOptionsLike,
  type CodexTurnOptionsLike,
} from "../src/backends/codex/execution";
import {
  createTrustedHostContext,
  parseBackendEvent,
  type AgentRunRequest,
  type BackendContext,
  type BackendEvent,
  type CredentialGrant,
  type McpServerDefinition,
  type TrustedHostPolicy,
} from "../src/contracts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const CODEX_CLI_VERSION = BACKEND_CANDIDATES.codex.cliVersion;

interface FixtureOptions {
  readonly servers?: McpServerDefinition[];
  readonly grants?: CredentialGrant[];
  readonly policy?: Partial<TrustedHostPolicy>;
}

async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "codex-adapter-test-"));
  roots.push(root);
  const requestFile = join(root, "request.txt");
  await writeFile(requestFile, "actual-request");
  const executablePath = join(
    root,
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  await writeFile(executablePath, "MZoffline-codex-binary");
  if (process.platform !== "win32") await chmod(executablePath, 0o755);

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
      toolEnvGrants: ["CODEX_API_KEY"],
      verifiedExternalControls: [],
      ...options.policy,
    },
    options.servers ?? [],
    { credentialGrants: options.grants ?? [] },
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
    backend: "codex",
    cwd: root,
    prompt: { requestFile },
    installation: {
      policy: "preinstalled",
      version: CODEX_CLI_VERSION,
      executablePath,
    },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "read-only", requiredControls: [] },
    backendOptions: {},
  };
  return {
    root,
    executablePath,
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

async function drain(cleanups: readonly (() => void | Promise<void>)[]) {
  for (const cleanup of [...cleanups].reverse()) await cleanup();
}

interface FakeCalls {
  constructed: number;
  readonly constructorOptions: CodexSdkOptionsLike[];
  readonly threadOptions: CodexThreadOptionsLike[];
  readonly runs: {
    input: CodexInput;
    turnOptions: CodexTurnOptionsLike | undefined;
  }[];
}

interface FakeSdk {
  readonly module: CodexSdkModule;
  readonly calls: FakeCalls;
}

function fakeSdk(
  script: (signal: AbortSignal | undefined) => AsyncIterable<unknown>,
  hooks: { threadId?: string | null } = {},
): FakeSdk {
  const calls: FakeCalls = {
    constructed: 0,
    constructorOptions: [],
    threadOptions: [],
    runs: [],
  };
  const module: CodexSdkModule = {
    Codex: class {
      constructor(options?: CodexSdkOptionsLike) {
        calls.constructed += 1;
        calls.constructorOptions.push(options ?? {});
      }
      startThread(options?: CodexThreadOptionsLike): CodexThreadLike {
        calls.threadOptions.push(options ?? {});
        return {
          get id(): string | null {
            return hooks.threadId === undefined ? null : hooks.threadId;
          },
          async runStreamed(
            input: CodexInput,
            turnOptions?: CodexTurnOptionsLike,
          ) {
            calls.runs.push({ input, turnOptions });
            return { events: script(turnOptions?.signal) };
          },
        };
      }
    },
  };
  return { module, calls };
}

async function* eventsFrom(events: readonly unknown[]): AsyncIterable<unknown> {
  for (const event of events) yield event;
}

function usage(overrides: Record<string, unknown> = {}) {
  return {
    input_tokens: 10,
    cached_input_tokens: 2,
    cache_write_input_tokens: 3,
    output_tokens: 4,
    reasoning_output_tokens: 1,
    ...overrides,
  };
}

function started(id = "thread-1") {
  return { type: "thread.started", thread_id: id };
}
function turnStarted() {
  return { type: "turn.started" };
}
function turnCompleted(value: unknown = usage()) {
  return { type: "turn.completed", usage: value };
}
function item(phase: "started" | "updated" | "completed", value: unknown) {
  return { type: `item.${phase}`, item: value };
}
function agentMessage(text: string, id = "msg-1") {
  return { id, type: "agent_message", text };
}

function requestWith(
  request: AgentRunRequest,
  overrides: Partial<AgentRunRequest>,
): AgentRunRequest {
  return { ...request, ...overrides };
}

describe("Codex production fail-closed gate", () => {
  test("all candidate profiles reject before the injected SDK is constructed", async () => {
    const f = await fixture();
    const fake = fakeSdk(() => eventsFrom([]));
    for (const profile of [
      "read-only",
      "workspace-write",
      "external-sandbox",
    ] as const) {
      await expect(
        createCodexBackend({ sdk: fake.module }).prepare(
          requestWith(f.request, {
            policy: { profile, requiredControls: [] },
          }),
          f.context,
        ),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
    }
    expect(fake.calls.constructed).toBe(0);
  });

  test("installation, argv, MCP and native controls reject before SDK use", async () => {
    const f = await fixture();
    const fake = fakeSdk(() => eventsFrom([]));
    const contextFile = join(f.root, "context.txt");
    await writeFile(contextFile, "context");
    const jsEntry = join(f.root, "codex-cli.mjs");
    await writeFile(jsEntry, "process.exit(0);\n");

    const cases: [AgentRunRequest, string][] = [
      [
        requestWith(f.request, {
          installation: { policy: "auto" },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, {
          installation: {
            ...f.request.installation,
            version: "0.0.1",
          },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, {
          installation: {
            ...f.request.installation,
            executablePath: jsEntry,
          },
        }),
        "INVALID_INPUT",
      ],
      [
        requestWith(f.request, { argv: ["model=gpt-5"] }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, {
          prompt: { ...f.request.prompt, appendSystemPromptFile: contextFile },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, {
          resume: { backend: "codex", id: "thread-prior" },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, { captureNativeOutput: true }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, {
          policy: { profile: "read-only", requiredControls: ["egress"] },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, {
          policy: { profile: "external-sandbox", requiredControls: [] },
        }),
        // validateRunRequest rejects missing external-control evidence first.
        "UNSUPPORTED_POLICY",
      ],
      [
        requestWith(f.request, {
          policy: { profile: "workspace-write", requiredControls: [] },
          backendOptions: { sandbox: "danger-full-access" },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
    ];

    for (const [request, code] of cases) {
      await expect(
        prepareCodexExecution(request, f.context, { sdk: fake.module }),
      ).rejects.toMatchObject({ code });
    }
    expect(fake.calls.constructed).toBe(0);
  });

  test("host MCP, host required controls and native deny rules reject", async () => {
    const fake = fakeSdk(() => eventsFrom([]));
    const hostServer: McpServerDefinition = {
      id: "docs",
      required: false,
      transport: { type: "http", url: "https://mcp.invalid" },
      envRefs: {},
      toolGrants: ["lookup"],
    };
    const withServer = await fixture({ servers: [hostServer] });
    await expect(
      prepareCodexExecution(withServer.request, withServer.context, {
        sdk: fake.module,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });

    const withControls = await fixture({
      policy: { requiredControls: ["egress"] },
    });
    await expect(
      prepareCodexExecution(withControls.request, withControls.context, {
        sdk: fake.module,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });

    const withDeny = await fixture({
      policy: { enforcedNativeDenyRules: { codex: ["rm -rf /"] } },
    });
    await expect(
      prepareCodexExecution(withDeny.request, withDeny.context, {
        sdk: fake.module,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });

    expect(fake.calls.constructed).toBe(0);
  });

  test("request MCP servers reject at execution too", async () => {
    const f = await fixture();
    const fake = fakeSdk(() => eventsFrom([]));
    const result = await executeCodex({
      ...f,
      request: requestWith(f.request, {
        mcpServers: [
          {
            id: "user-mcp",
            required: false,
            transport: { type: "http", url: "https://mcp.invalid" },
            envRefs: {},
            toolGrants: ["lookup"],
          },
        ],
      }),
      sdk: fake.module,
    });
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect(fake.calls.constructed).toBe(0);
    await drain(f.cleanups);
  });
});

describe("Codex argv/backendOptions control mapping", () => {
  test("maps only sandbox and approval, and revalidates duplicates/conflicts", async () => {
    const f = await fixture();
    const workspace = requestWith(f.request, {
      policy: { profile: "workspace-write", requiredControls: [] },
    });

    expect(resolveCodexControls(f.request)).toEqual({
      sandboxMode: "read-only",
    });
    expect(resolveCodexControls(workspace)).toEqual({
      sandboxMode: "workspace-write",
    });
    expect(
      resolveCodexControls(
        requestWith(workspace, {
          argv: ["sandbox=workspace-write", "approval=never"],
        }),
      ),
    ).toEqual({
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
    });
    expect(
      resolveCodexControls(
        requestWith(workspace, {
          backendOptions: { sandbox: "read-only", approval: "on-request" },
        }),
      ),
    ).toEqual({
      sandboxMode: "read-only",
      approvalPolicy: "on-request",
    });

    const rejects: [AgentRunRequest, string][] = [
      [
        requestWith(workspace, {
          argv: ["sandbox=read-only", "sandbox=workspace-write"],
        }),
        "INVALID_INPUT",
      ],
      [
        requestWith(workspace, {
          argv: ["sandbox=workspace-write"],
          backendOptions: { sandbox: "workspace-write" },
        }),
        "INVALID_INPUT",
      ],
      [
        requestWith(workspace, { argv: ["model=gpt"] }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(workspace, { argv: ["sandbox=danger"] }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(workspace, {
          backendOptions: { sandbox: "danger-full-access" },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, {
          backendOptions: { sandbox: "workspace-write" },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
      [
        requestWith(f.request, {
          policy: { profile: "external-sandbox", requiredControls: [] },
        }),
        "UNSUPPORTED_CAPABILITY",
      ],
    ];
    for (const [request, code] of rejects) {
      let failure: unknown;
      try {
        resolveCodexControls(request);
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ code });
    }
  });
});

describe("Codex offline execution and pure reduction", () => {
  test("text, session, usage, filtered environment and thread options", async () => {
    const f = await fixture();
    process.env.CODEX_PARENT_ONLY = "must-not-leak";
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        turnStarted(),
        item("completed", agentMessage("hello")),
        turnCompleted(),
      ]),
    );
    try {
      const result = await executeCodex({
        ...f,
        request: requestWith(f.request, {
          backendOptions: { approval: "never" },
        }),
        sdk: fake.module,
      });
      expect(result).toMatchObject({
        status: "success",
        finalText: "hello",
        session: { backend: "codex", id: "thread-1" },
      });
      expect(result.exitCode).toBeUndefined();
      expect(Object.hasOwn(result, "structuredOutput")).toBe(false);
      expect(f.events.map((event) => event.kind)).toEqual([
        "session.started",
        "message",
        "usage.updated",
      ]);

      const options = fake.calls.constructorOptions[0]!;
      expect(options.codexPathOverride).toBe(realpathSync(f.executablePath));
      expect(options.apiKey).toBeUndefined();
      expect(options.configOverrides).toBeUndefined();
      expect(options.config).toEqual({});
      expect(options.env?.PATH).toBe("");
      expect(options.env?.CODEX_PARENT_ONLY).toBeUndefined();
      const configDir = options.env?.HOME;
      expect(configDir).toBeDefined();
      expect(configDir!.startsWith(join(f.root, "codex-isolated-"))).toBe(true);
      expect(options.env?.CODEX_HOME).toBe(configDir);
      expect(options.env?.TMPDIR).toBe(configDir);
      expect(options.env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();

      expect(fake.calls.threadOptions[0]).toEqual({
        workingDirectory: realpathSync(f.root),
        sandboxMode: "read-only",
        approvalPolicy: "never",
      });
      expect(fake.calls.runs[0]?.input).toBe("actual-request");
      expect(fake.calls.runs[0]?.turnOptions?.outputSchema).toBeUndefined();
      expect(fake.calls.runs[0]?.turnOptions?.signal).toBeDefined();

      expect(
        f.events.find((event) => event.kind === "usage.updated")?.data,
      ).toMatchObject({
        scope: "turn",
        mode: "snapshot",
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: 2,
        cacheWriteTokens: 3,
      });

      await drain(f.cleanups);
      await expect(access(configDir!)).rejects.toThrow();
    } finally {
      delete process.env.CODEX_PARENT_ONLY;
    }
  });

  test("context file precedes the request file as text inputs", async () => {
    const f = await fixture();
    const contextFile = join(f.root, "context.txt");
    await writeFile(contextFile, "context-first");
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        item("completed", agentMessage("ok")),
        turnCompleted(),
      ]),
    );
    const result = await executeCodex({
      ...f,
      request: requestWith(f.request, {
        prompt: { ...f.request.prompt, contextFile },
      }),
      sdk: fake.module,
    });
    expect(result.status).toBe("success");
    expect(fake.calls.runs[0]?.input).toEqual([
      { type: "text", text: "context-first" },
      { type: "text", text: "actual-request" },
    ]);
    await drain(f.cleanups);
  });

  test("object schema parses the whole final text and preserves false/0/null", async () => {
    const f = await fixture();
    const schemaFile = join(f.root, "schema.json");
    const schema = { type: "boolean" };
    await writeFile(schemaFile, JSON.stringify(schema));

    for (const value of [false, 0, null] as const) {
      const fake = fakeSdk(() =>
        eventsFrom([
          started(),
          item("completed", agentMessage(JSON.stringify(value))),
          turnCompleted(),
        ]),
      );
      const result = await executeCodex({
        ...f,
        request: requestWith(f.request, { outputSchemaFile: schemaFile }),
        sdk: fake.module,
      });
      expect(result.status).toBe("success");
      expect(Object.hasOwn(result, "structuredOutput")).toBe(true);
      expect(result.structuredOutput).toBe(value);
      expect(fake.calls.runs[0]?.turnOptions?.outputSchema).toEqual(schema);
      await drain(f.cleanups);
    }
  });

  test("a schema final text that is not complete JSON fails with a protocol error", async () => {
    const f = await fixture();
    const schemaFile = join(f.root, "schema.json");
    await writeFile(schemaFile, JSON.stringify({ type: "boolean" }));
    for (const text of ["true trailing", "not json", ""]) {
      const fake = fakeSdk(() =>
        eventsFrom([
          started(),
          item("completed", agentMessage(text)),
          turnCompleted(),
        ]),
      );
      const result = await executeCodex({
        ...f,
        request: requestWith(f.request, { outputSchemaFile: schemaFile }),
        sdk: fake.module,
      });
      expect(result.status).toBe("failure");
      expect(result.error?.code).toBe("PROTOCOL_ERROR");
      expect(Object.hasOwn(result, "structuredOutput")).toBe(false);
      await drain(f.cleanups);
    }
  });

  test("tools, files and usage map; reasoning and unknown payloads do not leak", async () => {
    const f = await fixture();
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        turnStarted(),
        item("started", {
          id: "cmd-1",
          type: "command_execution",
          command: "echo PRIVATE_COMMAND",
          aggregated_output: "PRIVATE_OUTPUT",
          status: "in_progress",
        }),
        item("completed", {
          id: "cmd-1",
          type: "command_execution",
          command: "echo PRIVATE_COMMAND",
          aggregated_output: "PRIVATE_OUTPUT",
          exit_code: 0,
          status: "completed",
        }),
        item("completed", {
          id: "patch-1",
          type: "file_change",
          changes: [
            { path: "src/a.ts", kind: "update" },
            { path: "src/b.ts", kind: "add" },
            { path: "src/c.ts", kind: "delete" },
          ],
          status: "completed",
        }),
        item("completed", {
          id: "reason-1",
          type: "reasoning",
          text: "PRIVATE_REASONING",
        }),
        item("completed", {
          id: "future-1",
          type: "future_item",
          text: "PRIVATE_UNKNOWN_PAYLOAD",
        }),
        turnCompleted(),
      ]),
    );
    const result = await executeCodex({ ...f, sdk: fake.module });
    expect(result.status).toBe("success");
    expect(f.events.some((event) => event.kind === "session.started")).toBe(
      true,
    );
    expect(
      f.events.filter((event) => event.kind === "tool.started"),
    ).toHaveLength(1);
    const finished = f.events.filter((event) => event.kind === "tool.finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.data).toMatchObject({
      tool: "command_execution",
      status: "success",
      exitCode: 0,
    });
    expect(
      f.events
        .filter((event) => event.kind === "file.changed")
        .map((event) => event.data),
    ).toEqual([
      { path: "src/a.ts", change: "modified" },
      { path: "src/b.ts", change: "created" },
      { path: "src/c.ts", change: "deleted" },
    ]);
    expect(
      f.events.some(
        (event) =>
          event.kind === "diagnostic" &&
          event.data.code === "CODEX_NATIVE_UNMAPPED",
      ),
    ).toBe(true);
    expect(
      f.events.some(
        (event) =>
          event.kind === "diagnostic" &&
          event.data.code === "CODEX_REASONING_REDACTED",
      ),
    ).toBe(true);
    const serialized = JSON.stringify({ events: f.events, result });
    for (const secret of [
      "PRIVATE_COMMAND",
      "PRIVATE_OUTPUT",
      "PRIVATE_REASONING",
      "PRIVATE_UNKNOWN_PAYLOAD",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    await drain(f.cleanups);
  });

  test("non-fatal item errors and failed file changes stay warnings", async () => {
    const f = await fixture();
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        item("completed", {
          id: "err-1",
          type: "error",
          message: "PRIVATE_ITEM_ERROR",
        }),
        item("completed", {
          id: "patch-1",
          type: "file_change",
          changes: [{ path: "src/a.ts", kind: "update" }],
          status: "failed",
        }),
        item("completed", agentMessage("done")),
        turnCompleted(),
      ]),
    );
    const result = await executeCodex({ ...f, sdk: fake.module });
    expect(result.status).toBe("success");
    expect(result.finalText).toBe("done");
    const diagnostics = f.events.filter((event) => event.kind === "diagnostic");
    expect(diagnostics.map((event) => event.data.code).sort()).toEqual([
      "CODEX_FILE_CHANGE_FAILED",
      "CODEX_ITEM_ERROR",
    ]);
    expect(f.events.some((event) => event.kind === "file.changed")).toBe(false);
    expect(JSON.stringify(f.events)).not.toContain("PRIVATE_ITEM_ERROR");
    await drain(f.cleanups);
  });

  test("turn.failed on zero exit is an irreversible failure with the session kept", async () => {
    const f = await fixture();
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        turnStarted(),
        {
          type: "turn.failed",
          error: { message: "PRIVATE_TURN_FAILURE" },
        },
      ]),
    );
    const result = await executeCodex({ ...f, sdk: fake.module });
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("BACKEND_ERROR");
    expect(result.session).toEqual({ backend: "codex", id: "thread-1" });
    expect(result.exitCode).toBeUndefined();
    expect(JSON.stringify({ result, events: f.events })).not.toContain(
      "PRIVATE_TURN_FAILURE",
    );
    await drain(f.cleanups);
  });

  test("a top-level stream error is an irreversible failure without the raw message", async () => {
    const f = await fixture();
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        { type: "error", message: "PRIVATE_STREAM_ERROR" },
      ]),
    );
    const result = await executeCodex({ ...f, sdk: fake.module });
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("BACKEND_ERROR");
    expect(result.session).toEqual({ backend: "codex", id: "thread-1" });
    expect(JSON.stringify({ result, events: f.events })).not.toContain(
      "PRIVATE_STREAM_ERROR",
    );
    await drain(f.cleanups);
  });

  test("unknown top-level events become a fixed diagnostic without the raw payload", async () => {
    const f = await fixture();
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        { type: "future.event", payload: "PRIVATE_UNKNOWN_EVENT" },
        item("completed", agentMessage("ok")),
        turnCompleted(),
      ]),
    );
    const result = await executeCodex({ ...f, sdk: fake.module });
    expect(result.status).toBe("success");
    const unmapped = f.events.filter(
      (event) =>
        event.kind === "diagnostic" &&
        event.data.code === "CODEX_NATIVE_UNMAPPED",
    );
    expect(unmapped).toHaveLength(1);
    expect(JSON.stringify({ result, events: f.events })).not.toContain(
      "PRIVATE_UNKNOWN_EVENT",
    );
    expect(JSON.stringify(f.events)).not.toContain("future.event");
    await drain(f.cleanups);
  });

  test("a throw after turn.completed fails but keeps emitted session/text events", async () => {
    const f = await fixture();
    const fake = fakeSdk(async function* () {
      yield started();
      yield item("completed", agentMessage("answer"));
      yield turnCompleted();
      throw new Error("PRIVATE_LATE_EXIT");
    });
    const result = await executeCodex({ ...f, sdk: fake.module });
    expect(result.status).toBe("failure");
    expect(result.session).toEqual({ backend: "codex", id: "thread-1" });
    expect(
      f.events.some(
        (event) => event.kind === "message" && event.data.text === "answer",
      ),
    ).toBe(true);
    expect(JSON.stringify({ result, events: f.events })).not.toContain(
      "PRIVATE_LATE_EXIT",
    );
    await drain(f.cleanups);
  });

  test("a partial stream that throws before the terminal keeps the session and events", async () => {
    const f = await fixture();
    const fake = fakeSdk(async function* () {
      yield started();
      yield item("completed", agentMessage("partial answer"));
      throw new Error("PRIVATE_PARTIAL_FAILURE");
    });
    const result = await executeCodex({ ...f, sdk: fake.module });
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("ADAPTER_ERROR");
    expect(result.session).toEqual({ backend: "codex", id: "thread-1" });
    expect(
      f.events.some(
        (event) =>
          event.kind === "message" && event.data.text === "partial answer",
      ),
    ).toBe(true);
    expect(JSON.stringify({ result, events: f.events })).not.toContain(
      "PRIVATE_PARTIAL_FAILURE",
    );
    await drain(f.cleanups);
  });

  test("malformed known events and a missing terminal are protocol errors", async () => {
    const f = await fixture();
    const cases: unknown[][] = [
      [{ type: "thread.started" }],
      [started(), { type: "turn.completed" }],
      [started(), { type: "turn.completed", usage: { input_tokens: -1 } }],
      [
        started(),
        item("completed", { id: "m", type: "agent_message", text: 4 }),
      ],
      [started(), "not-an-object"],
      [started()],
    ];
    for (const events of cases) {
      const fake = fakeSdk(() => eventsFrom(events));
      const result = await executeCodex({ ...f, sdk: fake.module });
      expect(result.status).toBe("failure");
      expect(result.error?.code).toBe("PROTOCOL_ERROR");
      await drain(f.cleanups);
    }
  });

  test("data after turn.completed is a protocol error", async () => {
    const f = await fixture();
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        item("completed", agentMessage("first")),
        turnCompleted(),
        item("completed", agentMessage("second")),
      ]),
    );
    const result = await executeCodex({ ...f, sdk: fake.module });
    expect(result.status).toBe("failure");
    expect(result.error?.code).toBe("PROTOCOL_ERROR");
    expect(
      f.events.filter(
        (event) => event.kind === "message" && event.data.text === "second",
      ),
    ).toHaveLength(0);
    await drain(f.cleanups);
  });

  test("cancellation aborts the turn signal and reports no exit code", async () => {
    const f = await fixture();
    let notifyStarted = () => {};
    const startedEvent = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const fake = fakeSdk(async function* (signal) {
      yield started();
      notifyStarted();
      await new Promise<never>((_, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    });
    const run = executeCodex({ ...f, sdk: fake.module });
    await startedEvent;
    f.controller.abort();
    const result = await run;
    expect(result.status).toBe("cancelled");
    expect(result.error?.code).toBe("CANCELLED");
    expect(result.exitCode).toBeUndefined();
    expect(result.session).toEqual({ backend: "codex", id: "thread-1" });
    const configDir = fake.calls.constructorOptions[0]?.env?.HOME;
    await drain(f.cleanups);
    if (configDir !== undefined)
      await expect(access(configDir)).rejects.toThrow();
  });

  test("prepared execution is one-shot and reports an honest descriptor", async () => {
    const f = await fixture();
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        item("completed", agentMessage("ok")),
        turnCompleted(),
      ]),
    );
    const prepared = await prepareCodexExecution(f.request, f.context, {
      sdk: fake.module,
    });
    expect(prepared.descriptor).toMatchObject({
      id: "codex",
      version: CODEX_CLI_VERSION,
      sdkPackage: "@openai/codex-sdk",
      sdkVersion: "0.172.0",
    });
    expect(prepared.descriptor.capabilities).toEqual(
      new Set(["sdk-managed-process", "no-public-close"]),
    );
    const result = await prepared.execute(f.emit);
    expect(result.status).toBe("success");
    expect(() => prepared.execute(f.emit)).toThrow("one-shot");
    await drain(f.cleanups);
  });
});

describe("Codex SDK layout anchor", () => {
  /**
   * Writes a fake pinned Codex SDK into a distribution root. The adapter must
   * import exactly this file, so the test can tell the layout anchor from any
   * other lookup.
   */
  function writeCodexSdk(root: string, manifest: Record<string, unknown>) {
    const packageRoot = join(root, "node_modules", "@openai", "codex-sdk");
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(packageRoot, "index.mjs"), "export class Codex {}\n");
    return join(packageRoot, "index.mjs");
  }

  test("resolves the pinned SDK from the distribution root the engine passes", async () => {
    const f = await fixture();
    writeCodexSdk(f.root, {
      name: "@openai/codex-sdk",
      version: BACKEND_CANDIDATES.codex.sdkVersion,
      main: "index.mjs",
    });

    const prepared = await prepareCodexExecution(f.request, f.context, {
      sdkRoot: f.root,
    });
    expect(prepared.descriptor).toMatchObject({
      id: "codex",
      sdkPackage: "@openai/codex-sdk",
      sdkVersion: BACKEND_CANDIDATES.codex.sdkVersion,
    });
    await drain(f.cleanups);
  });

  test("a root with another SDK version is refused", async () => {
    const f = await fixture();
    writeCodexSdk(f.root, {
      name: "@openai/codex-sdk",
      version: "0.172.1",
      main: "index.mjs",
    });

    await expect(
      prepareCodexExecution(f.request, f.context, { sdkRoot: f.root }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
      message: "The pinned Codex SDK is not installed at the dependency layout",
    });
    await drain(f.cleanups);
  });

  test("a root without the dependency, and a relative root, are refused", async () => {
    const f = await fixture();
    mkdirSync(join(f.root, "node_modules"), { recursive: true });

    await expect(
      prepareCodexExecution(f.request, f.context, { sdkRoot: f.root }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    await expect(
      prepareCodexExecution(f.request, f.context, { sdkRoot: "relative/root" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    await drain(f.cleanups);
  });
});

describe("Codex explicit credential and environment isolation", () => {
  test("host-granted CODEX_API_KEY is the only credential channel", async () => {
    const f = await fixture({
      grants: [{ ref: "codex-auth", envNames: ["CODEX_API_KEY"] }],
    });
    const fake = fakeSdk(() =>
      eventsFrom([
        started(),
        item("completed", agentMessage("ok")),
        turnCompleted(),
      ]),
    );
    const result = await executeCodex({
      ...f,
      credentialRefs: { CODEX_API_KEY: "codex-auth" },
      resolveCredential: () => "explicit-api-key",
      sdk: fake.module,
    });
    expect(result.status).toBe("success");
    expect(fake.calls.constructorOptions[0]?.env?.CODEX_API_KEY).toBe(
      "explicit-api-key",
    );

    const otherName = fakeSdk(() => eventsFrom([]));
    await expect(
      prepareCodexExecution(f.request, f.context, {
        sdk: otherName.module,
        credentialRefs: { GITHUB_TOKEN: "codex-auth" },
        resolveCredential: () => "gh",
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
    expect(otherName.calls.constructed).toBe(0);

    await expect(
      prepareCodexExecution(f.request, f.context, {
        sdk: fake.module,
        credentialRefs: { CODEX_API_KEY: "codex-auth" },
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });

    const ungranted = await executeCodex({
      ...f,
      credentialRefs: { CODEX_API_KEY: "not-granted" },
      resolveCredential: () => "secret",
      sdk: fake.module,
    });
    expect(ungranted.status).toBe("failure");
    expect(ungranted.error?.code).toBe("UNSUPPORTED_POLICY");
    expect(JSON.stringify(ungranted)).not.toContain("secret");
    await drain(f.cleanups);
  });

  test("buildCodexEnvironment refuses unpacked ambient values", async () => {
    const f = await fixture();
    const env = buildCodexEnvironment({
      host: f.context.host,
      configDir: f.root,
    });
    expect(env.PATH).toBe("");
    expect(env.HOME).toBe(f.root);
    expect(env.CODEX_HOME).toBe(f.root);
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });
});
