/**
 * Dedicated fake for the CodeBuddy offline adapter test.
 *
 * It implements only the structural `CodeBuddySdkModule` surface the adapter
 * uses. It never spawns a process, opens a socket or touches the network. A
 * fake query can prove the reducer and option mapping; it cannot prove that a
 * real CLI transmits, enforces or exits.
 */
import type {
  CodeBuddyOptionsLike,
  CodeBuddyQueryFn,
  CodeBuddySdkModule,
} from "../../../src/backends/codebuddy/execution";

export interface FakeQueryCall {
  readonly prompt: string | undefined;
  readonly options: CodeBuddyOptionsLike | undefined;
}

export interface FakeCodeBuddySdk extends CodeBuddySdkModule {
  readonly calls: readonly FakeQueryCall[];
  /** `interrupt()` was called; an ACK only, never a process exit. */
  readonly interruptCalls: number;
}

export interface FakeCodeBuddyScript {
  readonly messages?: readonly unknown[];
  /** Throw a raw error after the scripted messages. */
  readonly throwAfterMessages?: boolean;
  /** Never settle the next read, simulating a silent CLI after abort. */
  readonly hangAfterMessages?: boolean;
  /**
   * Hang after the scripted messages but reject when the mapped
   * `abortController` aborts: a transport that does observe cancellation.
   */
  readonly hangUntilAbort?: boolean;
}

export function createFakeCodeBuddySdk(
  script: FakeCodeBuddyScript = {},
): FakeCodeBuddySdk {
  const messages = script.messages ?? [];
  const calls: FakeQueryCall[] = [];
  let interruptCalls = 0;

  const query: CodeBuddyQueryFn = (params) => {
    calls.push({ prompt: params.prompt, options: params.options });
    const iterator = (async function* () {
      for (const message of messages) {
        yield message;
      }
      if (script.throwAfterMessages) {
        throw new Error("PRIVATE_RAW_ERROR sk-never-leak");
      }
      if (script.hangAfterMessages) {
        await new Promise<never>(() => {});
      }
      if (script.hangUntilAbort) {
        const signal = params.options?.abortController?.signal;
        await new Promise<never>((_, reject) => {
          if (signal === undefined) return;
          if (signal.aborted) {
            reject(new Error("PRIVATE_ABORT"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => reject(new Error("PRIVATE_ABORT")),
            { once: true },
          );
        });
      }
    })();
    return Object.assign(iterator, {
      interrupt: async () => {
        interruptCalls += 1;
      },
    });
  };

  return {
    query,
    get calls() {
      return calls;
    },
    get interruptCalls() {
      return interruptCalls;
    },
  };
}

export function systemInit(
  sessionId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "system",
    subtype: "init",
    uuid: "init-1",
    session_id: sessionId,
    model: "codebuddy-fake-model",
    permissionMode: "default",
    tools: [],
    ...extra,
  };
}

export function assistantMessage(
  sessionId: string,
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "assistant",
    uuid: "assistant-1",
    session_id: sessionId,
    message: {
      id: "message-1",
      type: "message",
      role: "assistant",
      model: "codebuddy-fake-model",
      content,
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    parent_tool_use_id: null,
    ...extra,
  };
}

export function userMessage(
  sessionId: string,
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "user",
    uuid: "user-1",
    session_id: sessionId,
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...extra,
  };
}

export function resultMessage(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    uuid: "result-1",
    session_id: "session-1",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: "fake answer",
    total_cost_usd: 0,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
    },
    permission_denials: [],
    ...overrides,
  };
}
