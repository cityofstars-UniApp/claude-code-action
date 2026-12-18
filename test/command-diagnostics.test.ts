import { expect, test } from "bun:test";

import {
  COMMAND_DIAGNOSTIC_TOTAL_BUDGET_BYTES,
  COMMAND_OUTPUT_TAIL_BYTES,
  MAX_COMMAND_DIAGNOSTIC_RECORDS,
  createCommandDiagnostics,
} from "../src/diagnostics/command-diagnostics";

const identity = (value: string) => value;

test("exports the required diagnosis limits", () => {
  expect(COMMAND_OUTPUT_TAIL_BYTES).toBe(16 * 1024);
  expect(COMMAND_DIAGNOSTIC_TOTAL_BUDGET_BYTES).toBe(5 * 1024 * 1024);
  expect(MAX_COMMAND_DIAGNOSTIC_RECORDS).toBe(1_000);
});

test("maps Codex command_execution fields", () => {
  const diagnostics = createCommandDiagnostics({
    backend: "codex",
    redact: identity,
  });

  diagnostics.observeLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "command-1",
        type: "command_execution",
        command: "bun test",
        cwd: "/workspace/project",
        aggregated_output: "tests passed\n",
        exit_code: 0,
        status: "completed",
      },
    }),
  );

  expect(diagnostics.finish().records).toEqual([
    {
      backend: "codex",
      id: "command-1",
      tool: "command_execution",
      command: "bun test",
      cwd: "/workspace/project",
      exitCode: 0,
      status: "success",
      completed: true,
      stdoutTail: "tests passed\n",
      stderrTail: "",
      stdoutBytes: 13,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
    },
  ]);
});

test("pairs CodeBuddy tool_use and tool_result by id", () => {
  const diagnostics = createCommandDiagnostics({
    backend: "codebuddy",
    redact: identity,
  });

  diagnostics.observeRecord({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tool-1",
          name: "Bash",
          input: { command: "bun test", cwd: "/workspace/project" },
        },
      ],
    },
  });
  diagnostics.observeRecord({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool-1",
          content: [{ type: "text", text: "Exit code: 7\nboom" }],
          is_error: true,
        },
      ],
    },
  });

  const snapshot = diagnostics.finish();
  expect(snapshot.records).toHaveLength(1);
  expect(snapshot.records[0]).toEqual(
    expect.objectContaining({
      backend: "codebuddy",
      id: "tool-1",
      tool: "Bash",
      command: "bun test",
      cwd: "/workspace/project",
      exitCode: 7,
      status: "failure",
      completed: true,
      stdoutTail: "Exit code: 7\nboom",
    }),
  );
});

test("pairs CodeBuddy stream blocks and keeps structured streams separate", () => {
  const diagnostics = createCommandDiagnostics({
    backend: "codebuddy",
    redact: identity,
  });

  diagnostics.observeRecord({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "buddy-1",
          name: "Bash",
          input: { command: "bun run check", working_directory: "/repo" },
        },
      ],
    },
  });
  diagnostics.observeRecord({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "buddy-1",
          content: {
            stdout: "checked\n",
            stderr: "warning\n",
            exit_code: 2,
          },
        },
      ],
    },
  });

  const record = diagnostics.finish().records[0];
  expect(record).toEqual(
    expect.objectContaining({
      backend: "codebuddy",
      command: "bun run check",
      cwd: "/repo",
      exitCode: 2,
      status: "failure",
      stdoutTail: "checked\n",
      stderrTail: "warning\n",
    }),
  );
});

test("redacts before bounding output tails", () => {
  const diagnostics = createCommandDiagnostics({
    backend: "codex",
    redact: (value) => value.replaceAll("SECRET", "[REDACTED]"),
  });

  diagnostics.observeRecord({
    type: "item.completed",
    item: {
      type: "command_execution",
      command: "echo SECRET",
      aggregated_output: `${"x".repeat(COMMAND_OUTPUT_TAIL_BYTES + 100)}SECRET`,
      exit_code: 0,
      status: "completed",
    },
  });

  const record = diagnostics.finish().records[0];
  expect(record?.command).toBe("echo [REDACTED]");
  expect(record?.stdoutTruncated).toBe(true);
  expect(record?.stdoutBytes).toBeGreaterThan(COMMAND_OUTPUT_TAIL_BYTES);
  expect(
    Buffer.byteLength(record?.stdoutTail ?? "", "utf8"),
  ).toBeLessThanOrEqual(COMMAND_OUTPUT_TAIL_BYTES);
  expect(record?.stdoutTail.endsWith("[REDACTED]")).toBe(true);
});

test("enforces record count and total serialized byte budgets", () => {
  const byCount = createCommandDiagnostics({
    backend: "codex",
    redact: identity,
    limits: { maxRecords: 1 },
  });
  for (const command of ["echo one", "echo two"]) {
    byCount.observeRecord({
      type: "item.completed",
      item: {
        type: "command_execution",
        command,
        exit_code: 0,
        status: "completed",
      },
    });
  }
  const countSnapshot = byCount.finish();
  expect(countSnapshot.records).toHaveLength(1);
  expect(countSnapshot.droppedRecords).toBe(1);

  const byBudget = createCommandDiagnostics({
    backend: "codex",
    redact: identity,
    limits: { totalBudgetBytes: 400 },
  });
  for (let index = 0; index < 20; index += 1) {
    byBudget.observeRecord({
      type: "item.completed",
      item: {
        type: "command_execution",
        command: `echo ${index}`,
        exit_code: 0,
        status: "completed",
      },
    });
  }
  const budgetSnapshot = byBudget.finish();
  expect(budgetSnapshot.usedBytes).toBeLessThanOrEqual(400);
  expect(budgetSnapshot.droppedRecords).toBeGreaterThan(0);
});

test("finishes unmatched commands as incomplete and counts malformed lines", () => {
  const diagnostics = createCommandDiagnostics({
    backend: "codebuddy",
    redact: identity,
  });

  diagnostics.observeLine("not json");
  diagnostics.observeRecord({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tool-2",
          name: "Bash",
          input: { command: "long-running-command" },
        },
      ],
    },
  });

  const snapshot = diagnostics.finish();
  expect(snapshot.malformedLines).toBe(1);
  expect(snapshot.records).toEqual([
    expect.objectContaining({
      id: "tool-2",
      command: "long-running-command",
      completed: false,
      status: "unknown",
      exitCode: null,
    }),
  ]);
  expect(diagnostics.finish()).toBe(snapshot);
});
