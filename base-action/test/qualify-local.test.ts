import { describe, expect, test } from "bun:test";

import {
  assessClaudeResult,
  assessCodexEvents,
  classifyExecutionFailure,
  drainEvents,
  reduceCodexEvents,
} from "../scripts/qualify-local";

type Event = Record<string, unknown>;

describe("reduceCodexEvents", () => {
  test("records a successful terminal and agent text without a tool event", () => {
    const reduction = reduceCodexEvents([
      { type: "thread.started" },
      {
        type: "item.completed",
        item: { type: "agent_message", text: "QUALIFY-LOCAL-OK" },
      },
      { type: "turn.completed" },
    ]);

    expect(reduction.completed).toBe(true);
    expect(reduction.failed).toBe(false);
    expect(reduction.toolEventObserved).toBe(false);
    expect(reduction.agentText).toContain("QUALIFY-LOCAL-OK");
  });

  test("records a failed turn", () => {
    const reduction = reduceCodexEvents([{ type: "turn.failed" }]);

    expect(reduction.failed).toBe(true);
    expect(reduction.completed).toBe(false);
  });

  test("flags any non-message item as a tool violation", () => {
    const reduction = reduceCodexEvents([
      { type: "item.started", item: { type: "command_execution" } },
      { type: "item.completed", item: { type: "mcp_tool_call" } },
      { type: "turn.completed" },
    ]);

    expect(reduction.toolEventObserved).toBe(true);
  });

  test("does not treat reasoning as a tool", () => {
    const reduction = reduceCodexEvents([
      { type: "item.completed", item: { type: "reasoning", text: "thinking" } },
      { type: "turn.completed" },
    ]);

    expect(reduction.toolEventObserved).toBe(false);
  });

  test("requires a terminal event", () => {
    const reduction = reduceCodexEvents([{ type: "thread.started" }]);

    expect(reduction.completed).toBe(false);
    expect(reduction.failed).toBe(false);
  });
});

describe("assessCodexEvents", () => {
  test("passes only a successful terminal with the token", () => {
    const assessment = assessCodexEvents(
      reduceCodexEvents([
        {
          type: "item.completed",
          item: { type: "agent_message", text: "QUALIFY-LOCAL-OK" },
        },
        { type: "turn.completed" },
      ]),
    );

    expect(assessment.status).toBe("passed");
    expect(assessment.errorCode).toBeNull();
    expect(assessment.responseMatched).toBe(true);
    expect(assessment.toolEventObserved).toBe(false);
  });

  test("fails a tool event even when the token is present", () => {
    const assessment = assessCodexEvents(
      reduceCodexEvents([
        {
          type: "item.completed",
          item: { type: "agent_message", text: "QUALIFY-LOCAL-OK" },
        },
        { type: "item.completed", item: { type: "command_execution" } },
        { type: "turn.completed" },
      ]),
    );

    expect(assessment.status).toBe("failed");
    expect(assessment.errorCode).toBe("TOOL_EVENT_OBSERVED");
    expect(assessment.toolEventObserved).toBe(true);
  });

  test("fails a reported failed turn", () => {
    const assessment = assessCodexEvents(
      reduceCodexEvents([{ type: "turn.failed" }]),
    );

    expect(assessment.status).toBe("failed");
    expect(assessment.errorCode).toBe("TURN_FAILED");
  });

  test("fails when no terminal event arrives", () => {
    const assessment = assessCodexEvents(
      reduceCodexEvents([{ type: "thread.started" }]),
    );

    expect(assessment.errorCode).toBe("NO_TERMINAL_EVENT");
  });

  test("fails a successful terminal without the token", () => {
    const assessment = assessCodexEvents(
      reduceCodexEvents([
        { type: "item.completed", item: { type: "agent_message", text: "no" } },
        { type: "turn.completed" },
      ]),
    );

    expect(assessment.errorCode).toBe("TOKEN_MISMATCH");
  });
});

describe("drainEvents", () => {
  test("retains partial events when the stream throws at the end", async () => {
    const collected: Event[] = [];
    async function* stream(): AsyncGenerator<Event> {
      yield { type: "item.completed", item: { type: "command_execution" } };
      yield { type: "turn.failed" };
      throw new Error("Codex Exec exited with code 3");
    }

    await expect(drainEvents(stream(), collected)).rejects.toThrow(
      /exited with code 3/,
    );

    expect(collected).toHaveLength(2);
    const reduction = reduceCodexEvents(collected);
    // The already-yielded violation must survive the end-of-stream exit and
    // win over the exit classification.
    expect(reduction.toolEventObserved).toBe(true);
    expect(reduction.failed).toBe(true);
    expect(assessCodexEvents(reduction).errorCode).toBe("TOOL_EVENT_OBSERVED");
  });

  test("retains a failed turn yielded before an exit error", async () => {
    const collected: Event[] = [];
    async function* stream(): AsyncGenerator<Event> {
      yield { type: "turn.failed" };
      throw new Error("exited with code 5");
    }

    await expect(drainEvents(stream(), collected)).rejects.toThrow(
      /exited with code 5/,
    );

    expect(collected).toHaveLength(1);
    expect(assessCodexEvents(reduceCodexEvents(collected)).errorCode).toBe(
      "TURN_FAILED",
    );
  });

  test("returns every event on a clean stream", async () => {
    async function* stream(): AsyncGenerator<Event> {
      yield { type: "a" };
      yield { type: "b" };
    }

    await expect(drainEvents(stream())).resolves.toEqual([
      { type: "a" },
      { type: "b" },
    ]);
  });
});

describe("assessClaudeResult", () => {
  test("maps a not-logged-in result to AUTH_UNAVAILABLE without leaking text", () => {
    const assessment = assessClaudeResult(
      false,
      "Not logged in · Please run /login",
    );

    expect(assessment.errorCode).toBe("AUTH_UNAVAILABLE");
    expect(JSON.stringify(assessment)).not.toContain("Please run /login");
  });

  test("fails a result that has no token", () => {
    const assessment = assessClaudeResult(true, "some other reply");

    expect(assessment.errorCode).toBe("TOKEN_MISMATCH");
    expect(assessment.responseMatched).toBe(false);
  });

  test("passes a successful token match", () => {
    const assessment = assessClaudeResult(true, "QUALIFY-LOCAL-OK");

    expect(assessment.status).toBe("passed");
    expect(assessment.errorCode).toBeNull();
    expect(assessment.responseMatched).toBe(true);
  });
});

describe("classifyExecutionFailure", () => {
  test("maps an abort to TIMEOUT", () => {
    const failure = classifyExecutionFailure(new Error("aborted"), true);

    expect(failure.errorCode).toBe("TIMEOUT");
    expect(failure.timedOut).toBe(true);
    expect(failure.status).toBe("failed");
  });

  test("maps a permission error to BLOCKED", () => {
    const failure = classifyExecutionFailure(new Error("spawn EACCES"), false);

    expect(failure.errorCode).toBe("BLOCKED");
    expect(failure.status).toBe("blocked");
  });

  test("maps a non-zero exit to SDK_EXIT_NONZERO", () => {
    const failure = classifyExecutionFailure(
      new Error("Codex Exec exited with code 3"),
      false,
    );

    expect(failure.errorCode).toBe("SDK_EXIT_NONZERO");
  });

  test("never echoes raw error text or a fake secret", () => {
    const failure = classifyExecutionFailure(
      new Error("Not logged in · Please run /login sk-ant-SECRET-123"),
      false,
    );

    const serialized = JSON.stringify(failure);
    expect(failure.errorCode).toBe("AUTH_UNAVAILABLE");
    expect(serialized).not.toContain("Please run /login");
    expect(serialized).not.toContain("SECRET");
  });
});
