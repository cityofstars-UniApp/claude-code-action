import { describe, expect, test } from "bun:test";

import type { BackendEvent } from "../../../src/contracts";
import {
  FakeCliCancelledError,
  executeFakePrompt,
  sleepWithSignal,
} from "../../../src/backends/fake/cli";
import type {
  FakeToolCallResult,
  FakeToolClients,
} from "../../../src/backends/fake/mcp";
import type {
  FakeResultTool,
  FakeWorkspaceTool,
} from "../../../src/backends/fake/types";

const wrap = (payload: string) =>
  `<local-fake-backend version="1">\n${payload}\n</local-fake-backend>`;

class MockClients implements FakeToolClients {
  readonly workspaceCalls: Array<{
    tool: FakeWorkspaceTool;
    args: Record<string, unknown>;
  }> = [];
  readonly resultCalls: Array<{
    tool: FakeResultTool;
    args: Record<string, unknown>;
  }> = [];
  readonly failures = new Set<string>();

  async callWorkspace(
    tool: FakeWorkspaceTool,
    args: Readonly<Record<string, unknown>>,
  ) {
    this.workspaceCalls.push({ tool, args: { ...args } });
    return this.result(tool);
  }

  async callResult(
    tool: FakeResultTool,
    args: Readonly<Record<string, unknown>>,
  ) {
    this.resultCalls.push({ tool, args: { ...args } });
    return this.result(tool);
  }

  async close(): Promise<void> {}

  private result(tool: string): FakeToolCallResult {
    return this.failures.has(tool)
      ? { isError: true, content: [] }
      : { isError: false, content: [{ type: "text", text: "ok" }] };
  }
}

describe("fake CLI directive execution", () => {
  test("runs workspace, sleep and result steps through injected clients", async () => {
    const clients = new MockClients();
    const events: BackendEvent[] = [];
    const finishedStatuses: string[] = [];
    const sleeps: number[] = [];
    await executeFakePrompt({
      prompt: wrap(`
node: review-correctness
steps:
  - kind: workspace
    tool: Read
    arguments:
      file_path: /agent/review/changes.diff
  - kind: sleep
    durationMs: 25
  - kind: result
    tool: submit_result
    arguments:
      items: []
`),
      nodeId: "review-correctness",
      clients,
      emit: async (event) => {
        events.push(event);
        if (event.kind === "tool.finished") {
          finishedStatuses.push(event.data.status);
        }
      },
      signal: new AbortController().signal,
      sleep: async (durationMs) => {
        sleeps.push(durationMs);
      },
    });
    expect(clients.workspaceCalls.map((call) => call.tool)).toEqual(["Read"]);
    expect(clients.resultCalls.map((call) => call.tool)).toEqual([
      "submit_result",
    ]);
    expect(sleeps).toEqual([25]);
    expect(
      events.filter((event) => event.kind === "tool.started"),
    ).toHaveLength(3);
    expect(finishedStatuses).toEqual(["success", "success", "success"]);
  });

  test("records tool failure events and continues later steps", async () => {
    const clients = new MockClients();
    clients.failures.add("Read");
    const finished: string[] = [];
    await executeFakePrompt({
      prompt: wrap(`
node: review-correctness
steps:
  - kind: workspace
    tool: Read
    arguments:
      file_path: /agent/review/changes.diff
  - kind: result
    tool: submit_result
    arguments:
      items: []
`),
      nodeId: "review-correctness",
      clients,
      emit: async (event) => {
        if (event.kind === "tool.finished") {
          finished.push(`${event.data.tool}:${event.data.status}`);
        }
      },
      signal: new AbortController().signal,
    });
    expect(finished).toEqual(["Read:failure", "submit_result:success"]);
    expect(clients.resultCalls).toHaveLength(1);
  });

  test("sleep is abortable", async () => {
    const controller = new AbortController();
    const pending = sleepWithSignal(60_000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(FakeCliCancelledError);
  });
});
