import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  agentCliArguments,
  claudeCliPermissionMode,
  codeBuddyControlResponse,
  executeAgentCli,
  type AgentFlowCliOptions,
  type CliBackendId,
} from "../src/backends/cli-stream";
import type { BackendEvent } from "../src/contracts";
import {
  RESULT_MCP_SERVER_ID,
  RESULT_TOOL_NAMES,
  SUBMIT_RESULT_TOOL_NAME,
  UPDATE_RESULT_TOOL_NAME,
  qualifiedResultToolNames,
} from "../../src/mcp/result-broker";
import { RESULT_SOCKET_TARGET } from "../src/runtime/result-ipc-contract";
import { createCommandDiagnostics } from "../../src/diagnostics/command-diagnostics";

const usage = {
  input_tokens: 1,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: 1,
};

const codex = [
  { type: "thread.started", thread_id: "test-thread" },
  {
    type: "item.completed",
    item: { id: "item", type: "agent_message", text: "fixture-key" },
  },
  { type: "turn.completed", usage },
];

const codebuddy = [
  { type: "system", subtype: "init", session_id: "test-session" },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "test-session",
    result: "fixture-key",
    num_turns: 1,
    total_cost_usd: 0,
    usage,
  },
];

async function run(backend: CliBackendId, output: string, code: number) {
  const proc = spawn(process.execPath, [
    "-e",
    [
      "let input = '';",
      ...(backend === "codebuddy"
        ? [
            "process.stdin.on('data', chunk => { input += chunk;",
            "if (!input.includes('\\n')) return;",
            "if (JSON.parse(input).message.content[0].text !== 'fixture prompt') process.exit(99);",
            "process.stdout.write(" + JSON.stringify(output) + ");",
            "process.stdin.destroy(); process.exitCode = " + code + "; });",
          ]
        : [
            "process.stdin.on('data', chunk => input += chunk);",
            "process.stdin.on('end', () => {",
            backend === "codex"
              ? "if (input !== 'fixture prompt') process.exit(99);"
              : "if (JSON.parse(input).message.content[0].text !== 'fixture prompt') process.exit(99);",
            "process.stdout.write(" + JSON.stringify(output) + ");",
            "process.exitCode = " + code + "; });",
          ]),
    ].join("\n"),
  ]);
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    proc.on("close", (code, signal) => resolve({ code, signal }));
  });
  const events: BackendEvent[] = [];
  const result = await executeAgentCli(
    backend,
    {
      process: proc,
      exited,
      terminate: async () => {
        proc.kill();
        await exited;
      },
    },
    "fixture prompt",
    async (event) => {
      events.push(event);
    },
    new AbortController().signal,
    "fixture-key",
  );
  return { result, events };
}

for (const [backend, records] of [
  ["codex", codex],
  ["codebuddy", codebuddy],
] as const) {
  test(backend + " normalizes results and redacts credentials", async () => {
    const output = records.map((record) => JSON.stringify(record)).join("\r\n");
    const { result, events } = await run(backend, output, 0);
    expect(result.status).toBe("success");
    expect(result.finalText).toBe("[REDACTED]");
    expect(JSON.stringify(events)).not.toContain("fixture-key");
    expect((await run(backend, output, 1)).result.status).toBe("failure");
  });
}

test("rejects an invalid or unterminated event stream", async () => {
  for (const text of ["{broken", JSON.stringify(codex[0])]) {
    const { result } = await run("codex", text, 0);
    expect(result.error?.code).toBe("PROTOCOL_ERROR");
  }
});

test("allows only host-approved CodeBuddy tool requests", () => {
  const request = {
    type: "control_request",
    request_id: "permission-1",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command: "pwd" },
      tool_use_id: "tool-1",
    },
  };

  expect(codeBuddyControlResponse(request, new Set(["Bash"]))).toEqual({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "permission-1",
      response: {
        allowed: true,
        updatedInput: { command: "pwd" },
        tool_use_id: "tool-1",
      },
    },
  });

  const denied = codeBuddyControlResponse(request, new Set(["Read"]));
  expect(denied).toMatchObject({
    response: {
      response: {
        allowed: false,
        reason: "Tool is not allowed by the managed host",
      },
    },
  });

  const deferred = {
    type: "control_request",
    request_id: "permission-2",
    request: {
      subtype: "can_use_tool",
      tool_name: "DeferExecuteTool",
      input: { toolName: "mcp__workspace__Read" },
      tool_use_id: "tool-2",
    },
  };
  const deferredAllowed = codeBuddyControlResponse(
    deferred,
    new Set(["DeferExecuteTool", "mcp__workspace__Read"]),
  );
  expect(deferredAllowed).toMatchObject({
    response: { response: { allowed: true } },
  });
  const deferredDenied = codeBuddyControlResponse(
    {
      ...deferred,
      request: { ...deferred.request, input: { toolName: "Bash" } },
    },
    new Set(["DeferExecuteTool", "mcp__workspace__Read"]),
  );
  expect(deferredDenied).toMatchObject({
    response: { response: { allowed: false } },
  });
});

test("workspace context restricts every backend to the fixed MCP tools", () => {
  const context = {
    mcpConfig: JSON.stringify({
      mcpServers: {
        workspace: {
          type: "stdio",
          command: "/runtime/bin/bun",
          args: ["/runtime/server.ts"],
          env: {},
        },
      },
    }),
    mcpServerId: "workspace",
    mcpCommand: "/runtime/bin/bun",
    mcpArgs: ["/runtime/server.ts"],
    approvedTools: [
      "mcp__workspace__Read",
      "mcp__workspace__Glob",
      "mcp__workspace__Grep",
    ],
  } as const;

  const codex = agentCliArguments("codex", {
    model: "gpt-6.2-sol",
    readOnly: true,
    workspaceTools: context,
    codexConfigOverrides: ["-c", "agents.enabled=true"],
  });
  expect(codex).toContain("features.shell_tool=false");
  expect(codex).toContain("features.unified_exec=false");
  expect(codex).toContain("features.multi_agent_v2=false");
  expect(codex).toContain(
    'mcp_servers.workspace.enabled_tools=["Read","Glob","Grep"]',
  );
  expect(codex).toContain(
    'mcp_servers.workspace.default_tools_approval_mode="approve"',
  );
  expect(codex).not.toContain("danger-full-access");
  const finalAgentsEnabled = codex
    .map((value, index) => ({ value, index }))
    .filter(({ value }) => value.startsWith("agents.enabled="))
    .at(-1)?.value;
  expect(finalAgentsEnabled).toBe("agents.enabled=false");

  const claude = agentCliArguments("claude", {
    model: "claude-test",
    readOnly: true,
    workspaceTools: context,
  });
  expect(claude[claude.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  expect(claude[claude.indexOf("--tools") + 1]).toBe("");
  expect(claude[claude.indexOf("--mcp-config") + 1]).toBe(context.mcpConfig);
  expect(claude[claude.indexOf("--allowedTools") + 1]).toContain(
    "mcp__workspace__Read",
  );
  expect(claude).toContain("Agent,Task,EndConversation,ToolSearch");

  const codebuddy = agentCliArguments("codebuddy", {
    model: "deepseek-v4.1-flash",
    readOnly: true,
    workspaceTools: context,
  });
  expect(codebuddy[codebuddy.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  expect(codebuddy[codebuddy.indexOf("--tools") + 1]).toBe(
    "ToolSearch,DeferExecuteTool",
  );
  expect(codebuddy[codebuddy.indexOf("--mcp-config") + 1]).toBe(
    context.mcpConfig,
  );
  const expectedCodeBuddyTools = [
    ...context.approvedTools,
    "ToolSearch",
    "DeferExecuteTool",
  ];
  expect(codebuddy[codebuddy.indexOf("--allowedTools") + 1]).toBe(
    expectedCodeBuddyTools.join(","),
  );
  expect(codebuddy[codebuddy.indexOf("--disallowedTools") + 1]).toBe(
    "Agent,Task",
  );
  const settings = JSON.parse(
    codebuddy[codebuddy.indexOf("--settings") + 1]!,
  ) as { permissions: { allow: string[] } };
  expect(settings.permissions.allow).toEqual(expectedCodeBuddyTools);
  for (const tool of [
    "Agent",
    "Task",
    "Read",
    "Glob",
    "Grep",
    "Edit",
    "Write",
    "Bash",
    "WebFetch",
    "WebSearch",
  ]) {
    expect(settings.permissions.allow).not.toContain(tool);
  }
});

test("CodeBuddy uses the host isolation instead of a nested sandbox", () => {
  const args = agentCliArguments("codebuddy", {
    model: "deepseek-v4.1-flash",
    readOnly: false,
  });
  expect(args[args.indexOf("--settings") + 1]).toBe(
    '{"sandbox":{"enabled":false}}',
  );
});

test("answers a CodeBuddy tool request while stdin remains open", async () => {
  const init = codebuddy[0];
  const result = codebuddy[1];
  const script = [
    "let buffer = '';",
    "let sentRequest = false;",
    "process.stdin.on('data', chunk => {",
    "  buffer += chunk;",
    "  let newline;",
    "  while ((newline = buffer.indexOf('\\n')) >= 0) {",
    "    const message = JSON.parse(buffer.slice(0, newline));",
    "    buffer = buffer.slice(newline + 1);",
    "    if (!sentRequest) {",
    "      if (message.type !== 'user') process.exit(90);",
    "      sentRequest = true;",
    "      process.stdout.write(JSON.stringify(" +
      JSON.stringify(init) +
      ") + '\\n');",
    "      process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pwd' }, tool_use_id: 'tool-1' } }) + '\\n');",
    "    } else if (message.type === 'control_response') {",
    "      if (message.response?.response?.allowed !== true) process.exit(91);",
    "      process.stdout.write(JSON.stringify(" +
      JSON.stringify(result) +
      ") + '\\n', () => {",
    "        process.stdin.destroy();",
    "      });",
    "    }",
    "  }",
    "});",
  ].join("\n");
  const proc = spawn(process.execPath, ["-e", script]);
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) =>
    proc.on("close", (code, signal) => resolve({ code, signal })),
  );
  const events: BackendEvent[] = [];
  const outcome = await executeAgentCli(
    "codebuddy",
    {
      process: proc,
      exited,
      terminate: async () => {
        proc.kill();
        await exited;
      },
    },
    "fixture prompt",
    async (event) => {
      events.push(event);
    },
    new AbortController().signal,
    undefined,
    undefined,
    ["Bash"],
  );

  expect(outcome.status).toBe("success");
  expect(JSON.stringify(events)).toContain("CODEBUDDY_TOOL_ALLOWED");
});
test.each([
  { readOnly: false, sandboxMode: "workspace-write" },
  { readOnly: true, sandboxMode: "read-only" },
])(
  "Codex uses $sandboxMode for flow launch and resume",
  ({ readOnly, sandboxMode }) => {
    const gitDirectory = "/agent/workspace/.git";
    const flow = {
      tools: [],
      enableSubagents: false,
      enableSkills: false,
      codexWritableGitDirectory: gitDirectory,
    };
    const initial = agentCliArguments("codex", { readOnly, flow });
    expect(
      initial.slice(
        initial.indexOf("--sandbox"),
        initial.indexOf("--sandbox") + 2,
      ),
    ).toEqual(["--sandbox", sandboxMode]);

    const resume = agentCliArguments("codex", {
      readOnly,
      flow: { ...flow, resumeSessionId: "session-1" },
    });
    expect(resume).not.toContain("--sandbox");
    expect(
      resume.some(
        (value, index) =>
          value === "-c" &&
          resume[index + 1] === `sandbox_mode="${sandboxMode}"`,
      ),
    ).toBe(true);
    for (const args of [initial, resume]) {
      if (readOnly) {
        expect(args).not.toContain("--add-dir");
        expect(args).not.toContain(
          "sandbox_workspace_write.network_access=false",
        );
      } else {
        expect(args.slice(2, 5)).toEqual(["--add-dir", gitDirectory, "exec"]);
        expect(
          args.some(
            (value, index) =>
              value === "-c" &&
              args[index + 1] ===
                "sandbox_workspace_write.network_access=false",
          ),
        ).toBe(true);
      }
    }
  },
);

test.each([
  { readOnly: false, sandboxMode: "workspace-write" },
  { readOnly: true, sandboxMode: "read-only" },
])("Codex uses $sandboxMode for non-flow runs", ({ readOnly, sandboxMode }) => {
  const args = agentCliArguments("codex", { readOnly });
  expect(args).not.toContain("--add-dir");
  expect(
    args.slice(args.indexOf("--sandbox"), args.indexOf("--sandbox") + 2),
  ).toEqual(["--sandbox", sandboxMode]);
});

test("flow mode enables native tools, result MCP, and explicit resume", () => {
  expect(claudeCliPermissionMode(true, false)).toBe("dontAsk");
  expect(claudeCliPermissionMode(false, false)).toBe("auto");
  const flow = {
    tools: ["Read", "Glob", "Grep"],
    enableSubagents: true,
    enableSkills: true,
    shell: false,
    workspaceMcp: {
      serverId: "workspace",
      command: "/runtime/bin/bun",
      args: ["/runtime/workspace-tools-server.ts"],
      approvedTools: [
        "mcp__workspace__Read",
        "mcp__workspace__Glob",
        "mcp__workspace__Grep",
      ],
    },
    resultMcp: {
      serverId: RESULT_MCP_SERVER_ID,
      command: "/runtime/bin/bun",
      args: [
        "--config=/runtime/result.toml",
        "/runtime/result-main.ts",
        RESULT_SOCKET_TARGET,
      ],
      approvedTools: qualifiedResultToolNames(RESULT_MCP_SERVER_ID),
    },
    resumeSessionId: "session-1",
  } as const;

  const codex = agentCliArguments("codex", {
    model: "gpt-test",
    readOnly: true,
    flow,
  });
  expect(codex).not.toContain("--ephemeral");
  expect(codex).not.toContain("project_doc_max_bytes=0");
  const repositoryCodex = agentCliArguments("codex", {
    model: "gpt-test",
    readOnly: true,
    workspaceTools: {
      mcpConfig: '{"mcpServers":{}}',
      mcpServerId: "workspace",
      mcpCommand: "/runtime/bin/bun",
      mcpArgs: [],
      approvedTools: ["mcp__workspace__Read"],
    },
  });
  expect(repositoryCodex).not.toContain("project_doc_max_bytes=0");
  expect(codex.slice(codex.indexOf("exec"), codex.indexOf("exec") + 4)).toEqual(
    ["exec", "resume", "session-1", "--json"],
  );
  expect(codex).toContain("features.shell_tool=false");
  expect(codex).toContain("features.unified_exec=false");
  expect(codex).toContain("features.collab=true");
  expect(codex).toContain("agents.enabled=true");
  expect(codex).toContain(
    'mcp_servers.workspace.enabled_tools=["Read","Glob","Grep"]',
  );
  expect(codex).toContain(
    `mcp_servers.${RESULT_MCP_SERVER_ID}.enabled_tools=${JSON.stringify([...RESULT_TOOL_NAMES])}`,
  );
  expect(codex).not.toContain("exec_command");

  const claude = agentCliArguments("claude", {
    model: "claude-test",
    readOnly: true,
    flow,
  });
  expect(claude).not.toContain("--no-session-persistence");
  expect(claude[claude.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  expect(claude[claude.indexOf("--resume") + 1]).toBe("session-1");
  expect(claude[claude.indexOf("--tools") + 1]).toContain("Agent");
  expect(claude[claude.indexOf("--tools") + 1]).toContain("Skill");
  expect(claude[claude.indexOf("--allowedTools") + 1]).toContain(
    qualifiedResultToolNames(RESULT_MCP_SERVER_ID)[0]!,
  );
  expect(claude[claude.indexOf("--allowedTools") + 1]).toContain(
    "mcp__workspace__Read",
  );

  const codebuddy = agentCliArguments("codebuddy", {
    model: "buddy-test",
    readOnly: true,
    flow,
  });
  expect(codebuddy).not.toContain("--no-session-persistence");
  expect(codebuddy[codebuddy.indexOf("--resume") + 1]).toBe("session-1");
  expect(codebuddy[codebuddy.indexOf("--tools") + 1]).toContain(
    "DeferExecuteTool",
  );
  expect(codebuddy[codebuddy.indexOf("--allowedTools") + 1]).toContain(
    qualifiedResultToolNames(RESULT_MCP_SERVER_ID)[1]!,
  );
  expect(codebuddy[codebuddy.indexOf("--allowedTools") + 1]).toContain(
    "mcp__workspace__Grep",
  );
});

test("minimal flow does not advertise disabled native features or Result MCP", () => {
  const flow: AgentFlowCliOptions = {
    tools: [],
    enableSubagents: false,
    enableSkills: false,
    shell: false,
    workspaceMcp: {
      serverId: "workspace",
      command: "/runtime/bin/bun",
      args: ["/runtime/workspace-tools-server.ts"],
      approvedTools: [
        "mcp__workspace__Read",
        "mcp__workspace__Glob",
        "mcp__workspace__Grep",
      ],
    },
  };
  const resultTools = [
    `mcp__result__${SUBMIT_RESULT_TOOL_NAME}`,
    `mcp__result__${UPDATE_RESULT_TOOL_NAME}`,
  ];
  const optionValue = (args: readonly string[], name: string) => {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };

  const codex = agentCliArguments("codex", {
    model: "gpt-test",
    readOnly: true,
    flow,
  });
  expect(codex).toContain("features.collab=false");
  expect(codex).toContain("features.multi_agent_v2=false");
  expect(codex).toContain("agents.enabled=false");
  expect(codex.join("\n")).not.toContain("mcp_servers.result.");
  expect(codex.join("\n")).not.toContain("Agent");
  expect(codex.join("\n")).not.toContain("Skill");

  for (const backend of ["claude", "codebuddy"] as const) {
    const args = agentCliArguments(backend, {
      model: backend === "claude" ? "claude-test" : "buddy-test",
      readOnly: true,
      flow,
    });
    const tools = (optionValue(args, "--tools") ?? "")
      .split(",")
      .filter(Boolean);
    const allowed = (optionValue(args, "--allowedTools") ?? "")
      .split(",")
      .filter(Boolean);
    expect(tools).not.toContain("Agent");
    expect(tools).not.toContain("Skill");
    expect(allowed).not.toContain("Agent");
    expect(allowed).not.toContain("Skill");
    for (const resultTool of resultTools) {
      expect(tools).not.toContain(resultTool);
      expect(allowed).not.toContain(resultTool);
    }
    const mcpConfig = optionValue(args, "--mcp-config");
    expect(mcpConfig).toBeDefined();
    expect(
      Object.keys(
        (
          JSON.parse(mcpConfig!) as {
            mcpServers: Record<string, unknown>;
          }
        ).mcpServers,
      ),
    ).toEqual(["workspace"]);
    expect(args.join("\n")).not.toContain("mcp__result__");
  }
});
test("only an explicit shell capability enables Codex shell features", () => {
  const baseFlow = {
    tools: ["apply_patch"],
    enableSubagents: false,
    enableSkills: false,
  } as const;
  const withoutShell = agentCliArguments("codex", {
    model: "gpt-test",
    readOnly: false,
    flow: { ...baseFlow, shell: false },
  });
  expect(withoutShell).toContain("features.shell_tool=false");
  expect(withoutShell).toContain("features.unified_exec=false");

  const withShell = agentCliArguments("codex", {
    model: "gpt-test",
    readOnly: false,
    flow: { ...baseFlow, shell: true },
  });
  expect(withShell).toContain("features.shell_tool=true");
  expect(withShell).toContain("features.unified_exec=true");
});

test("read-only Codex flows cannot execute bun test or emit command diagnostics", () => {
  const args = agentCliArguments("codex", {
    model: "gpt-test",
    readOnly: true,
    flow: {
      tools: [
        "mcp__workspace__Read",
        "mcp__workspace__Glob",
        "mcp__workspace__Grep",
      ],
      enableSubagents: true,
      enableSkills: true,
      shell: false,
      workspaceMcp: {
        serverId: "workspace",
        command: "/runtime/bin/bun",
        args: ["/runtime/workspace-tools-server.ts"],
        approvedTools: [
          "mcp__workspace__Read",
          "mcp__workspace__Glob",
          "mcp__workspace__Grep",
        ],
      },
      resultMcp: {
        serverId: RESULT_MCP_SERVER_ID,
        command: "/runtime/bin/bun",
        args: ["/runtime/result-main.ts"],
        approvedTools: qualifiedResultToolNames(RESULT_MCP_SERVER_ID),
      },
    },
  });
  expect(args).toContain("features.shell_tool=false");
  expect(args).toContain("features.unified_exec=false");
  expect(args).not.toContain("exec_command");

  const diagnostics = createCommandDiagnostics({
    backend: "codex",
    redact: (value) => value,
  });
  diagnostics.observeRecord({
    type: "item.completed",
    item: {
      type: "error",
      message: "Unknown tool exec_command; bun test was not executed",
    },
  });
  expect(diagnostics.finish().records).toEqual([]);
});
