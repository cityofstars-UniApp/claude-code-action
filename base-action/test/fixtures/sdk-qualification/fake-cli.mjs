/**
 * Shared fake CLI used by `base-action/test/sdk-qualification.ts`.
 *
 * The real, installed SDKs launch these files as if they were the vendor CLI.
 * A fake CLI can only prove what the SDK put on argv, in the environment, in
 * the working directory, on stdin and on the control channel; it proves
 * nothing about model behaviour, real policy enforcement or a real runner.
 *
 * The fixture never imports an SDK, never reads project configuration and
 * never writes outside the capture files whose paths come from `SDKQ_CAPTURE`.
 * Only an allow list of environment keys is recorded, so tokens that the
 * parent process happens to carry are never copied to disk.
 *
 * Every scenario records its own PID (`<capture>.pid`): a cancellation case
 * must prove that PID is gone, because a stalled heartbeat can also mean a
 * suspended process. The 30s self-stop writes `<capture>.safety-exit` first,
 * so it can never be mistaken for the SDK having ended the child.
 */
import {
  appendFileSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";

/** Environment keys recorded verbatim: the SDK's own markers plus test sentinels. */
const VERBATIM_ENV_KEYS = [
  "SDKQ_SCENARIO",
  "SDKQ_ENV_SENTINEL",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "CODEBUDDY_CODE_ENTRYPOINT",
  "CODEBUDDY_CREDENTIALS_IN_MEMORY",
  "CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS",
  "DISABLE_AUTOUPDATER",
];

/**
 * Environment keys recorded as present/absent only. `SDKQ_PARENT_ONLY` is set
 * on the parent process and never on the child, so its presence tells a
 * merging environment apart from a replacing one.
 */
const PRESENCE_ONLY_ENV_KEYS = ["PATH", "SDKQ_PARENT_ONLY", "NODE_OPTIONS"];

/** Session id used by every fake backend answer. */
export const FAKE_SESSION_ID = "0f8f9a1c-0d1e-4a2b-8c3d-0000000000aa";

/** Thread id the fake Codex CLI reports. */
export const FAKE_THREAD_ID = "0199a0c0-0000-7000-8000-000000000001";

/** Text the fake CLIs answer with on the success path. */
export const FAKE_ANSWER_TEXT = "fake-cli answer";

/** Marker written to stderr when a scenario fails with a non-zero exit. */
export const FAKE_STDERR_MARKER = "fake-cli stderr marker";

/** Structured value every fake backend returns when a schema was requested. */
export const FAKE_STRUCTURED_OUTPUT = { ok: true, note: "fake-cli" };

/**
 * Request ids the fake CLI uses for the two simulated `can_use_tool` asks.
 * They are fixed so a test can match each control_response back to its own
 * request instead of accepting "some answer".
 */
export const FAKE_PERMISSION_REQUEST_IDS = [
  "sdkq-can-use-tool-1",
  "sdkq-can-use-tool-2",
];

/** Tool-use ids the two simulated permission asks carry. */
export const FAKE_PERMISSION_TOOL_USE_IDS = ["toolu_sdkq_1", "toolu_sdkq_2"];

/**
 * MCP server rows the fake CLI answers `mcp_status` with. This is the SDK's
 * control protocol being exercised, not an MCP connection: no server runs and
 * nothing here proves that a real MCP server would report the same readiness.
 */
const FAKE_MCP_STATUS = [
  {
    name: "fake-mcp",
    status: "connected",
    serverInfo: { name: "fake-mcp-server", version: "0.0.1" },
    tools: [{ name: "fake_tool" }],
  },
  {
    name: "fake-mcp-down",
    status: "failed",
    error: "fake-cli simulated connection failure",
  },
];

/** Interval in ms between heartbeat writes while a scenario hangs. */
const HEARTBEAT_INTERVAL_MS = 100;

/**
 * Interval in ms between `stream_event` messages in the `chatty` scenario.
 * That scenario exists because a transport that only notices an abort while
 * the stream delivers messages cannot be cancelled on a silent child.
 */
const CHATTY_INTERVAL_MS = 150;

/** Hard stop for a hanging scenario so a missed kill cannot leak the process. */
const HANG_SAFETY_TIMEOUT_MS = 30_000;

/**
 * How long the fake CLI waits for the SDK to answer a simulated
 * `can_use_tool` ask before it gives up and exits with a marker.
 */
const CONTROL_RESPONSE_TIMEOUT_MS = 10_000;

const TERMINATION_EXIT_CODE = 9;

function requireCapturePath(backend) {
  const capture = process.env.SDKQ_CAPTURE;
  if (!capture) {
    process.stderr.write(
      `sdk-qualification fake ${backend} CLI: SDKQ_CAPTURE is not set\n`,
    );
    process.exit(2);
  }
  return capture;
}

function readScenario() {
  const scenario = process.env.SDKQ_SCENARIO ?? "success";
  const known = [
    "success",
    "fail",
    "exit-error",
    "hang",
    "chatty",
    "permission",
  ];
  if (!known.includes(scenario)) {
    process.stderr.write(
      `sdk-qualification fake CLI: unknown scenario ${scenario}\n`,
    );
    process.exit(2);
  }
  return scenario;
}

function recordVerbatimEnv(env) {
  const recorded = {};
  for (const key of VERBATIM_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) {
      recorded[key] = value;
    }
  }
  return recorded;
}

function recordEnvPresence(env) {
  const presence = {};
  for (const key of [...VERBATIM_ENV_KEYS, ...PRESENCE_ONLY_ENV_KEYS]) {
    presence[key] = env[key] !== undefined;
  }
  return presence;
}

/**
 * Writes the launch snapshot the test asserts on. `sdkArgv` is what the SDK
 * asked the CLI to receive; a proxy entry point may have consumed one token.
 */
export function writeLaunchSnapshot(backend, options = {}) {
  const capture = process.env.SDKQ_CAPTURE;
  if (!capture) {
    return;
  }

  writeFileSync(
    `${capture}.json`,
    JSON.stringify(
      {
        backend,
        sdkArgv: options.sdkArgv ?? process.argv.slice(2),
        processArgv: process.argv.slice(),
        execPath: process.execPath,
        isBun: Boolean(process.versions.bun),
        runtimeVersions: {
          bun: process.versions.bun ?? null,
          node: process.versions.node ?? null,
        },
        cwd: process.cwd(),
        env: recordVerbatimEnv(process.env),
        envPresent: recordEnvPresence(process.env),
      },
      null,
      2,
    ),
  );
}

/** Emits one JSONL message on stdout, the transport every backend uses. */
export function emit(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * Records this process's PID so a cancellation case can probe the real child
 * with `process.kill(pid, 0)` instead of inferring exit from a heartbeat.
 */
function recordChildPid(capture) {
  writeFileSync(
    `${capture}.pid`,
    JSON.stringify({ pid: process.pid, at: Date.now() }),
  );
}

/**
 * Arms the hard stop for a scenario that never finishes on its own. The marker
 * is written first: the qualification must never read this self-stop as proof
 * that the SDK ended the child.
 */
function armSafetyExit(capture) {
  setTimeout(() => {
    writeFileSync(
      `${capture}.safety-exit`,
      JSON.stringify({ pid: process.pid, at: Date.now() }),
    );
    process.exit(TERMINATION_EXIT_CODE);
  }, HANG_SAFETY_TIMEOUT_MS);
}

/** Answers a control request with the envelope both SDKs parse. */
function emitControlResponse(requestId, response) {
  emit({
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  });
}

/** Appends one received stdin message so the test can assert its payload. */
export function recordStdinMessage(capture, message) {
  appendFileSync(`${capture}.stdin.jsonl`, `${JSON.stringify(message)}\n`);
}

/** Copies a file the SDK passed by path, so the test can read what was sent. */
export function recordFileArgument(capture, suffix, filePath) {
  try {
    writeFileSync(`${capture}.${suffix}`, readFileSync(filePath, "utf8"));
  } catch (error) {
    writeFileSync(
      `${capture}.${suffix}.error`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Returns the value of `--flag value` or `--flag=value`, or undefined. */
export function findArgument(argv, flag) {
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === flag) {
      return argv[index + 1];
    }
    if (value.startsWith(`${flag}=`)) {
      return value.slice(flag.length + 1);
    }
  }
  return undefined;
}

function appendStderr(capture, text) {
  writeFileSync(`${capture}.stderr.txt`, text);
  // Also write it to the real stderr so the SDK's own stderr handling is
  // exercised. `writeSync` keeps it synchronous, which a later `exit` needs.
  writeSync(2, `${text}\n`);
}

/**
 * Starts the heartbeat that lets the test observe whether this process is
 * still alive after the SDK is asked to cancel the run.
 */
function startHeartbeat(capture) {
  let ticks = 0;
  writeFileSync(
    `${capture}.heartbeat`,
    JSON.stringify({ ticks, at: Date.now() }),
  );
  const timer = setInterval(() => {
    ticks += 1;
    writeFileSync(
      `${capture}.heartbeat`,
      JSON.stringify({ ticks, at: Date.now() }),
    );
  }, HEARTBEAT_INTERVAL_MS);
  // Keep the interval from being the only reason the process stays alive when
  // a scenario finishes on its own.
  timer.unref();
}

/**
 * Flushes stdout before exiting. The SDK reads stdout through a pipe, so the
 * exit has to happen after the last message was handed to the kernel.
 */
function exitAfterFlush(code) {
  process.stdout.write("", () => process.exit(code));
}

function readStdinMessages(capture, onMessage) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          message = undefined;
        }
        if (message !== undefined) {
          recordStdinMessage(capture, message);
          onMessage(message);
        }
      }
      index = buffer.indexOf("\n");
    }
  });
}

function claudeLikeInitMessage(backend) {
  if (backend === "claude") {
    return {
      type: "system",
      subtype: "init",
      session_id: FAKE_SESSION_ID,
      model: "fake-model",
      cwd: process.cwd(),
      tools: [],
      mcp_servers: [],
      permissionMode: "default",
      slash_commands: [],
      api_key_source: "none",
      apiKeySource: "none",
      claude_code_version: "2.1.333",
      output_style: "default",
      skills: [],
      plugins: [],
      uuid: "1f8f9a1c-0d1e-4a2b-8c3d-000000000001",
    };
  }

  return {
    type: "system",
    subtype: "init",
    session_id: FAKE_SESSION_ID,
    model: "fake-model",
    cwd: process.cwd(),
    tools: [],
    mcp_servers: [],
    permissionMode: "default",
    slash_commands: [],
    apiKeySource: "none",
    cli_version: "2.188.0",
    output_style: "default",
    skills: [],
    plugins: [],
    uuid: "2f8f9a1c-0d1e-4a2b-8c3d-000000000001",
  };
}

function assistantMessage(backend) {
  return {
    type: "assistant",
    message: {
      id: "msg_fake_1",
      type: "message",
      role: "assistant",
      model: "fake-model",
      content: [{ type: "text", text: FAKE_ANSWER_TEXT }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 5 },
    },
    parent_tool_use_id: null,
    session_id: FAKE_SESSION_ID,
    uuid:
      backend === "claude"
        ? "3f8f9a1c-0d1e-4a2b-8c3d-000000000001"
        : "4f8f9a1c-0d1e-4a2b-8c3d-000000000001",
  };
}

function successResult(backend) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 7,
    duration_api_ms: 6,
    num_turns: 1,
    result: FAKE_ANSWER_TEXT,
    session_id: FAKE_SESSION_ID,
    total_cost_usd: 0,
    usage: { input_tokens: 3, output_tokens: 5 },
    permission_denials: [],
    structured_output: FAKE_STRUCTURED_OUTPUT,
    uuid:
      backend === "claude"
        ? "5f8f9a1c-0d1e-4a2b-8c3d-000000000001"
        : "6f8f9a1c-0d1e-4a2b-8c3d-000000000001",
  };
}

function failureResult() {
  return {
    type: "result",
    subtype: "error_max_turns",
    is_error: true,
    duration_ms: 7,
    duration_api_ms: 6,
    num_turns: 3,
    session_id: FAKE_SESSION_ID,
    total_cost_usd: 0,
    usage: { input_tokens: 3, output_tokens: 5 },
    permission_denials: [],
    errors: ["fake-cli reported max turns"],
    uuid: "7f8f9a1c-0d1e-4a2b-8c3d-000000000001",
  };
}

function initializeResponse(backend, request) {
  if (backend === "claude") {
    return {
      mcp_servers_applied: request.mcpServers !== undefined,
      claude_code_version: "2.1.333",
      commands: [],
      agents: [],
      models: [],
      output_style: "default",
      available_output_styles: ["default"],
    };
  }

  return {
    commands: [],
    models: [],
    currentModelId: "fake-model",
    account: { apiKeySource: "none" },
    mcp_servers: [],
  };
}

function buildCodexEvents(scenario) {
  const events = [
    { type: "thread.started", thread_id: FAKE_THREAD_ID },
    { type: "turn.started" },
  ];
  if (scenario === "success") {
    events.push({
      type: "item.completed",
      item: { id: "item_1", type: "agent_message", text: FAKE_ANSWER_TEXT },
    });
    events.push({
      type: "turn.completed",
      usage: {
        input_tokens: 3,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: 5,
        reasoning_output_tokens: 0,
      },
    });
  } else {
    events.push({
      type: "turn.failed",
      error: { message: "fake-cli reported a failed turn" },
    });
  }
  return events;
}

/**
 * Runs a fake Claude or CodeBuddy CLI. Both transports use the same
 * stream-json shape: an optional `initialize` control request, a `user`
 * message on stdin and `system`/`assistant`/`result` messages on stdout.
 */
export function runClaudeLikeCli(backend) {
  const capture = requireCapturePath(backend);
  const scenario = readScenario();
  startHeartbeat(capture);
  recordChildPid(capture);
  writeLaunchSnapshot(backend);

  let sentInit = false;
  const emitInitOnce = () => {
    if (!sentInit) {
      sentInit = true;
      emit(claudeLikeInitMessage(backend));
    }
  };

  // These scenarios only end when the SDK stops the process (or the safety
  // stop fires), which is exactly what a cancellation case observes.
  const runsUntilKilled =
    scenario === "hang" || scenario === "chatty" || scenario === "permission";

  process.stdin.on("end", () => {
    if (!runsUntilKilled) {
      exitAfterFlush(0);
    }
  });

  // Ids of the simulated permission asks that have not been answered yet.
  let pendingPermissionIds = new Set();

  const emitPermissionRequests = () => {
    pendingPermissionIds = new Set(FAKE_PERMISSION_REQUEST_IDS);
    FAKE_PERMISSION_REQUEST_IDS.forEach((requestId, index) => {
      emit({
        type: "control_request",
        request_id: requestId,
        request: {
          subtype: "can_use_tool",
          tool_name: index === 0 ? "Bash" : "Write",
          input:
            index === 0
              ? { command: "echo first" }
              : { file_path: "/tmp/sdkq-denied" },
          tool_use_id: FAKE_PERMISSION_TOOL_USE_IDS[index],
          permission_suggestions: [],
        },
      });
    });

    // An unanswered ask must fail the run loudly instead of hanging the test.
    const timeout = setTimeout(() => {
      writeFileSync(
        `${capture}.permissions.timeout`,
        JSON.stringify({ pending: [...pendingPermissionIds] }),
      );
      exitAfterFlush(6);
    }, CONTROL_RESPONSE_TIMEOUT_MS);
    timeout.unref();
  };

  const finishPermissionScenario = () => {
    emit(assistantMessage(backend));
    emit(successResult(backend));
    exitAfterFlush(0);
  };

  readStdinMessages(capture, (message) => {
    if (message.type === "control_request") {
      const request = message.request ?? {};
      const requestId = message.request_id;

      if (request.subtype === "initialize") {
        writeFileSync(`${capture}.initialize.json`, JSON.stringify(message));
        emitControlResponse(requestId, initializeResponse(backend, request));
        emitInitOnce();
        return;
      }
      if (request.subtype === "mcp_status") {
        writeFileSync(`${capture}.mcp-status.json`, JSON.stringify(message));
        emitControlResponse(requestId, { mcpServers: FAKE_MCP_STATUS });
        return;
      }
      if (request.subtype === "interrupt") {
        // Acknowledge like a real CLI, then keep running: an interrupt ends
        // the turn, it does not end the process.
        writeFileSync(`${capture}.interrupt.json`, JSON.stringify(message));
        emitControlResponse(requestId, { still_queued: [] });
        return;
      }

      emit({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `sdk-qualification fake CLI: unsupported control request ${request.subtype}`,
        },
      });
      return;
    }

    if (message.type === "control_response") {
      const requestId = message.response?.request_id;
      if (
        typeof requestId === "string" &&
        pendingPermissionIds.delete(requestId)
      ) {
        appendFileSync(
          `${capture}.permissions.jsonl`,
          `${JSON.stringify(message)}\n`,
        );
        if (pendingPermissionIds.size === 0) {
          finishPermissionScenario();
        }
      }
      return;
    }

    if (message.type !== "user") {
      return;
    }

    emitInitOnce();
    if (scenario === "success") {
      emit(assistantMessage(backend));
      emit(successResult(backend));
      exitAfterFlush(0);
      return;
    }
    if (scenario === "fail") {
      emit(assistantMessage(backend));
      emit(failureResult());
      exitAfterFlush(0);
      return;
    }
    if (scenario === "exit-error") {
      appendStderr(capture, FAKE_STDERR_MARKER);
      exitAfterFlush(4);
      return;
    }
    if (scenario === "permission") {
      emitPermissionRequests();
      return;
    }
    if (scenario === "chatty") {
      // `stream_event` is dropped by the CodeBuddy transport unless partial
      // messages are requested, but it still wakes the iterator.
      const timer = setInterval(() => {
        emit({
          type: "stream_event",
          event: { type: "ping" },
          session_id: FAKE_SESSION_ID,
          parent_tool_use_id: null,
          uuid: "8f8f9a1c-0d1e-4a2b-8c3d-000000000001",
        });
      }, CHATTY_INTERVAL_MS);
      timer.unref();
    }
  });

  if (runsUntilKilled) {
    armSafetyExit(capture);
  }
}

/**
 * Runs a fake Codex CLI. `codex exec` reads the prompt from stdin and writes
 * one JSONL event stream on stdout; the SDK never uses a control channel.
 */
export function runCodexCli() {
  const capture = requireCapturePath("codex");
  const scenario = readScenario();
  startHeartbeat(capture);
  recordChildPid(capture);

  // The proxy entry point consumes the `exec` token as the script path, so the
  // snapshot records it separately.
  writeLaunchSnapshot("codex", {
    sdkArgv: ["exec", ...process.argv.slice(2)],
  });

  const schemaPath = findArgument(process.argv.slice(2), "--output-schema");
  if (schemaPath !== undefined) {
    recordFileArgument(capture, "output-schema.json", schemaPath);
  }

  let prompt = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    prompt += chunk;
  });
  process.stdin.on("end", () => {
    writeFileSync(`${capture}.prompt.txt`, prompt);
    if (scenario === "hang") {
      return;
    }
    for (const event of buildCodexEvents(
      scenario === "fail" ? "fail" : scenario,
    )) {
      emit(event);
    }
    if (scenario === "exit-error") {
      appendStderr(capture, FAKE_STDERR_MARKER);
      exitAfterFlush(3);
      return;
    }
    exitAfterFlush(0);
  });

  if (scenario === "hang") {
    armSafetyExit(capture);
  }
}
