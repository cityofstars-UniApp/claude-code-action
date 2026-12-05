import { expect, test } from "bun:test";

import {
  CODEX_MAIN_MARKER,
  CODEX_SUBAGENT_MARKER,
  MAX_DELEGATION_CHILD_COMPLETIONS,
  MAX_DELEGATION_SPAWN_CALLS,
  createDelegationCollector,
} from "../src/diagnostics/delegation";

test("merges spawn_agent started and completed items by call id", () => {
  const collector = createDelegationCollector();

  collector.observe({
    type: "item.started",
    item: {
      call_id: "call-1",
      type: "collab_tool_call",
      tool: "spawn_agent",
      sender_thread_id: "thread-main",
      receiver_thread_ids: ["thread-child"],
      receiver_agents: ["child"],
      status: "in_progress",
    },
  });
  collector.observe({
    type: "item.completed",
    item: {
      call_id: "call-1",
      type: "collab_tool_call",
      tool: "collab.spawn_agent",
      receiver_thread_ids: ["thread-child", "thread-child-2"],
      receiver_agents: ["child", "child-2"],
      task_name: "probe",
      status: "completed",
    },
  });

  expect(collector.finish().spawnCalls).toEqual([
    {
      seq: 1,
      callId: "call-1",
      senderThreadId: "thread-main",
      receiverThreadIds: ["thread-child", "thread-child-2"],
      receiverAgents: ["child", "child-2"],
      taskName: "probe",
      status: "completed",
    },
  ]);
});

test("extracts receiver ids and child terminal states from wait_agent", () => {
  const collector = createDelegationCollector();

  collector.observe({
    type: "item.completed",
    item: {
      type: "collab_tool_call",
      tool: "wait_agent",
      receiver_thread_ids: ["thread-child-1", "thread-child-2"],
      agents_states: [
        { thread_id: "thread-child-1", status: "completed" },
        { thread_id: "thread-child-2", state: "failed" },
        { thread_id: "thread-child-3", status: "running" },
      ],
    },
  });

  collector.observe({
    type: "item.completed",
    item: {
      type: "collab_tool_call",
      tool: "wait_agent",
      agents_states: {
        "agent-child-4": {
          thread_id: "thread-child-4",
          status: "completed",
        },
      },
    },
  });

  expect(collector.finish().childCompletions).toEqual([
    { threadId: "thread-child-1", status: "completed" },
    { threadId: "thread-child-2", status: "failed" },
    { threadId: "thread-child-4", status: "completed" },
  ]);
});

test("recognizes top-level wait, activity and follow-up variants", () => {
  const collector = createDelegationCollector();

  collector.observe({
    type: "agent_activity",
    thread_id: "thread-activity",
    status: "completed",
  });
  collector.observe({
    type: "collab_tool_call.completed",
    tool: "wait_agent",
    receiver_thread_ids: ["thread-wait"],
  });
  collector.observe({
    type: "agent_activity",
    tool: "followup_task",
    thread_id: "thread-followup",
    outcome: "failed",
  });
  collector.observe({
    type: "agent_activity",
    tool: "send_message",
    thread_id: "thread-message",
    status: "completed",
  });

  expect(collector.finish().childCompletions).toEqual([
    { threadId: "thread-activity", status: "completed" },
    { threadId: "thread-wait", status: "completed" },
    { threadId: "thread-followup", status: "failed" },
  ]);
});

test("extracts fixed markers only from assistant and agent text fields", () => {
  const collector = createDelegationCollector();

  collector.observe({
    type: "item.completed",
    item: {
      type: "agent_message",
      text: `${"x".repeat(600)} final ${CODEX_MAIN_MARKER}`,
      metadata: { text: CODEX_SUBAGENT_MARKER },
    },
  });
  collector.observe({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text: `delegated ${CODEX_SUBAGENT_MARKER}` }],
    },
  });
  collector.observe({
    type: "reasoning",
    text: `must not count ${CODEX_MAIN_MARKER} ${CODEX_SUBAGENT_MARKER}`,
  });
  collector.observe({ arbitrary: { text: CODEX_SUBAGENT_MARKER } });

  expect(collector.finish().markers).toEqual({
    parentMain: true,
    parentSubagent: true,
  });
});

test("ignores malformed and unknown records without throwing", () => {
  const collector = createDelegationCollector();
  const throwingRecord = {};
  Object.defineProperty(throwingRecord, "type", {
    get() {
      throw new Error("malformed record");
    },
  });

  for (const value of [
    undefined,
    null,
    7,
    "collab_tool_call",
    [],
    throwingRecord,
    {
      type: "item.completed",
      item: {
        type: "unknown_tool",
        text: `${CODEX_MAIN_MARKER} ${CODEX_SUBAGENT_MARKER}`,
      },
    },
    {
      type: "unknown_event",
      note: `${CODEX_MAIN_MARKER} ${CODEX_SUBAGENT_MARKER}`,
    },
    { type: "collab_tool_call", tool: Symbol("spawn_agent") },
  ]) {
    expect(() => collector.observe(value)).not.toThrow();
  }

  const evidence = collector.finish();
  expect(evidence.spawnCalls).toEqual([]);
  expect(evidence.childCompletions).toEqual([]);
  expect(evidence.markers).toEqual({
    parentMain: false,
    parentSubagent: false,
  });
});

test("bounds retained spawn calls and child completions", () => {
  const collector = createDelegationCollector();

  for (let index = 0; index < MAX_DELEGATION_SPAWN_CALLS + 25; index += 1) {
    collector.observe({
      type: "item.completed",
      item: {
        id: `call-${index}`,
        type: "collab_tool_call",
        tool: "spawn_agent",
        receiver_thread_ids: [`thread-${index}`],
        status: "completed",
      },
    });
    collector.observe({
      type: "agent_activity",
      thread_id: `child-${index}`,
      status: "completed",
    });
  }

  const evidence = collector.finish();
  expect(evidence.spawnCalls).toHaveLength(MAX_DELEGATION_SPAWN_CALLS);
  expect(evidence.childCompletions).toHaveLength(
    MAX_DELEGATION_CHILD_COMPLETIONS,
  );
  expect(evidence.spawnCalls[0]?.seq).toBe(1);
  expect(evidence.spawnCalls.at(-1)?.seq).toBe(MAX_DELEGATION_SPAWN_CALLS);
  expect(evidence.spawnCalls[0]?.callId).toBe("call-0");
  expect(evidence.childCompletions[0]?.threadId).toBe("child-0");
});

test("finish is idempotent, frozen and ignores later observations", () => {
  const collector = createDelegationCollector();
  collector.observe({
    type: "item.completed",
    item: {
      id: "call-1",
      type: "collab_tool_call",
      tool: "spawn_agent",
      status: "completed",
    },
  });

  const first = collector.finish();
  collector.observe({
    type: "agent_activity",
    thread_id: "late-child",
    status: "completed",
  });

  expect(collector.finish()).toBe(first);
  expect(first.spawnCalls).toHaveLength(1);
  expect(first.childCompletions).toEqual([]);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first.spawnCalls)).toBe(true);
  expect(Object.isFrozen(first.spawnCalls[0])).toBe(true);
  expect(Object.isFrozen(first.childCompletions)).toBe(true);
  expect(Object.isFrozen(first.markers)).toBe(true);
});
