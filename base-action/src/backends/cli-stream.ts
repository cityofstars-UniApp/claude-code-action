import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { BackendEvent, BackendExecutionResult } from "../contracts";
import {
  createCodexReduction,
  finishCodexReduction,
  reduceCodexEvent,
} from "./codex/execution";
import {
  createCodeBuddyReduction,
  finishCodeBuddyReduction,
  reduceCodeBuddyMessage,
} from "./codebuddy/execution";
import {
  createClaudeReduction,
  finishClaudeReduction,
  reduceClaudeMessage,
} from "./claude/execution";

export type CliBackendId = "codex" | "codebuddy" | "claude";

export interface AgentWorkspaceToolsCliOptions {
  readonly mcpConfig: string;
  readonly mcpServerId: string;
  readonly mcpCommand: string;
  readonly mcpArgs: readonly string[];
  readonly approvedTools: readonly string[];
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export interface AgentCliProcess {
  process: ChildProcessWithoutNullStreams;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  terminate: () => Promise<void>;
}

export interface AgentManagedMcpCliOptions {
  readonly serverId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly approvedTools: readonly string[];
}

export interface AgentFlowCliOptions {
  readonly tools: readonly string[];
  readonly enableSubagents: boolean;
  readonly enableSkills: boolean;
  readonly shell?: boolean;
  /** Sandbox path to the Host-mounted writable worktree's Git directory. */
  readonly codexWritableGitDirectory?: string;
  readonly workspaceMcp?: AgentManagedMcpCliOptions;
  readonly resultMcp?: AgentManagedMcpCliOptions;
  readonly resumeSessionId?: string;
}

export type ClaudeCliPermissionMode = "auto" | "dontAsk";

export function claudeCliPermissionMode(
  flow: boolean,
  workspaceTools: boolean,
): ClaudeCliPermissionMode {
  return flow || workspaceTools ? "dontAsk" : "auto";
}

function flowMcpConfiguration(options: AgentFlowCliOptions): string {
  const servers = [options.workspaceMcp, options.resultMcp].filter(
    (server): server is AgentManagedMcpCliOptions => server !== undefined,
  );
  if (servers.length === 0) return '{"mcpServers":{}}';
  return JSON.stringify({
    mcpServers: Object.fromEntries(
      servers.map((server) => [
        server.serverId,
        {
          type: "stdio",
          command: server.command,
          args: [...server.args],
          env: {},
        },
      ]),
    ),
  });
}

function flowNativeTools(options: AgentFlowCliOptions): string[] {
  const tools = new Set(options.tools);
  if (options.enableSubagents) tools.add("Agent");
  if (options.enableSkills) tools.add("Skill");
  return [...tools];
}

function codexFlowOverrides(options: AgentFlowCliOptions): string[] {
  const overrides: [string, string][] = [
    ["web_search", '"disabled"'],
    ["tools.web_search", "false"],
    ["tools.update_plan.enabled", "false"],
    ["tools.experimental_request_user_input.enabled", "false"],
    ["features.view_image", "false"],
    ["features.sleep_tool", "false"],
    ["features.codex_hooks", "false"],
    ["features.apps", "false"],
    ["features.plugins", "false"],
    ["features.memory_tool", "false"],
    ["features.standalone_web_search", "false"],
    ["features.shell_tool", options.shell === true ? "true" : "false"],
    ["features.unified_exec", options.shell === true ? "true" : "false"],
    ["features.collab", options.enableSubagents ? "true" : "false"],
    ["features.multi_agent_v2", options.enableSubagents ? "true" : "false"],
    ["agents.enabled", options.enableSubagents ? "true" : "false"],
  ];
  for (const server of [options.workspaceMcp, options.resultMcp]) {
    if (server === undefined) continue;
    overrides.push(
      [`mcp_servers.${server.serverId}.command`, tomlString(server.command)],
      [
        `mcp_servers.${server.serverId}.args`,
        `[${server.args.map(tomlString).join(",")}]`,
      ],
      [`mcp_servers.${server.serverId}.cwd`, '"/agent/workspace"'],
      [`mcp_servers.${server.serverId}.enabled`, "true"],
      [`mcp_servers.${server.serverId}.required`, "true"],
      [`mcp_servers.${server.serverId}.startup_readiness`, '"connection"'],
      [`mcp_servers.${server.serverId}.startup_timeout_sec`, "10"],
      [`mcp_servers.${server.serverId}.tool_timeout_sec`, "20"],
      [
        `mcp_servers.${server.serverId}.default_tools_approval_mode`,
        '"approve"',
      ],
      [
        `mcp_servers.${server.serverId}.enabled_tools`,
        JSON.stringify(
          server.approvedTools.map((tool) =>
            tool.replace(`mcp__${server.serverId}__`, ""),
          ),
        ),
      ],
      [`mcp_servers.${server.serverId}.env_vars`, "[]"],
    );
  }
  return overrides.flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

export function agentCliArguments(
  backend: CliBackendId,
  {
    model,
    readOnly,
    codexConfigOverrides = [],
    workspaceTools,
    flow,
  }: {
    model?: string;
    readOnly: boolean;
    codexConfigOverrides?: readonly string[];
    workspaceTools?: AgentWorkspaceToolsCliOptions;
    /** Managed declarative flow launched inside the Host's Bubblewrap sandbox. */
    flow?: AgentFlowCliOptions;
  },
): string[] {
  if (backend === "codex") {
    const sandboxMode = readOnly ? "read-only" : "workspace-write";
    const gitDirectory = readOnly ? undefined : flow?.codexWritableGitDirectory;
    const execution = flow?.resumeSessionId
      ? ["exec", "resume", flow.resumeSessionId]
      : ["exec"];
    const restrictedFlow =
      flow ??
      (workspaceTools === undefined
        ? undefined
        : {
            tools: [],
            enableSubagents: false,
            enableSkills: false,
            shell: false,
            workspaceMcp: {
              serverId: workspaceTools.mcpServerId,
              command: workspaceTools.mcpCommand,
              args: workspaceTools.mcpArgs,
              approvedTools: workspaceTools.approvedTools,
            },
          });
    return [
      "--ask-for-approval",
      "never",
      // --add-dir is global and also applies to exec resume.
      ...(gitDirectory === undefined ? [] : ["--add-dir", gitDirectory]),
      ...execution,
      "--json",
      ...(flow ? [] : ["--ephemeral"]),
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      ...(flow?.resumeSessionId
        ? ["-c", `sandbox_mode="${sandboxMode}"`]
        : ["--sandbox", sandboxMode]),
      ...(gitDirectory === undefined
        ? []
        : ["-c", "sandbox_workspace_write.network_access=false"]),
      ...(model ? ["--model", model] : []),
      ...codexConfigOverrides,
      ...(restrictedFlow ? codexFlowOverrides(restrictedFlow) : []),
      "-",
    ];
  }
  if (backend === "claude") {
    const tools = flow
      ? flowNativeTools(flow).join(",")
      : workspaceTools
        ? ""
        : readOnly
          ? "Read,Glob,Grep,Agent"
          : "Read,Glob,Grep,Edit,Write,Bash,Agent";
    const flowAllowed = flow
      ? [
          ...flowNativeTools(flow),
          ...(flow.workspaceMcp?.approvedTools ?? []),
          ...(flow.resultMcp?.approvedTools ?? []),
        ]
      : [];
    const allowedTools = flow
      ? flowAllowed.join(",")
      : workspaceTools?.approvedTools.join(",");
    if (!model) throw new Error("Managed Claude requires an explicit model");
    return [
      "--print",
      "--verbose",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      ...(flow ? [] : ["--no-session-persistence"]),
      "--strict-mcp-config",
      "--mcp-config",
      flow
        ? flowMcpConfiguration(flow)
        : (workspaceTools?.mcpConfig ?? '{"mcpServers":{}}'),
      "--setting-sources",
      "user",
      "--permission-mode",
      claudeCliPermissionMode(flow !== undefined, workspaceTools !== undefined),
      "--tools",
      tools,
      ...(allowedTools ? ["--allowedTools", allowedTools] : []),
      ...(workspaceTools
        ? ["--disallowedTools", "Agent,Task,EndConversation,ToolSearch"]
        : []),
      ...(flow?.resumeSessionId ? ["--resume", flow.resumeSessionId] : []),
      "--model",
      model,
    ];
  }
  const flowTools = flow ? flowNativeTools(flow) : [];
  const repositoryTools = workspaceTools
    ? [...workspaceTools.approvedTools, "ToolSearch", "DeferExecuteTool"]
    : [];
  const tools = flow
    ? [...flowTools, "ToolSearch", "DeferExecuteTool"].join(",")
    : workspaceTools
      ? "ToolSearch,DeferExecuteTool"
      : readOnly
        ? "Read,Glob,Grep"
        : "Read,Glob,Grep,Edit,Write,Bash";
  const allowedTools = flow
    ? [
        ...flowTools,
        ...(flow.workspaceMcp?.approvedTools ?? []),
        ...(flow.resultMcp?.approvedTools ?? []),
        "ToolSearch",
        "DeferExecuteTool",
      ].join(",")
    : workspaceTools
      ? repositoryTools.join(",")
      : tools;
  const mcpConfig = flow
    ? flowMcpConfiguration(flow)
    : workspaceTools?.mcpConfig;
  const settings = JSON.stringify({
    sandbox: { enabled: false },
    ...(workspaceTools || flow
      ? { permissions: { allow: allowedTools.split(",").filter(Boolean) } }
      : {}),
  });
  return [
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    ...(flow ? [] : ["--no-session-persistence"]),
    "--strict-mcp-config",
    ...(mcpConfig ? ["--mcp-config", mcpConfig] : []),
    "--setting-sources",
    "user",
    "--settings",
    settings,
    "--permission-mode",
    flow || workspaceTools ? "dontAsk" : readOnly ? "default" : "acceptEdits",
    "--tools",
    tools,
    "--allowedTools",
    allowedTools,
    ...(workspaceTools ? ["--disallowedTools", "Agent,Task"] : []),
    ...(flow?.resumeSessionId ? ["--resume", flow.resumeSessionId] : []),
    ...(model ? ["--model", model] : []),
  ];
}

function inputFor(backend: CliBackendId, prompt: string): string {
  if (backend === "codex") return prompt;
  return (
    JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
      parent_tool_use_id: null,
      session_id: "",
    }) + "\n"
  );
}

const maxLine = 1024 * 1024;
const maxRecords = 10000;

export function codeBuddyControlResponse(
  record: unknown,
  approvedTools: ReadonlySet<string>,
): unknown | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  const message = record as Record<string, unknown>;
  if (message.type !== "control_request") return undefined;
  const requestId = message.request_id;
  const request =
    typeof message.request === "object" && message.request !== null
      ? (message.request as Record<string, unknown>)
      : undefined;
  if (typeof requestId !== "string" || request === undefined) {
    return {
      type: "control_response",
      response: {
        subtype: "error",
        request_id: typeof requestId === "string" ? requestId : "unknown",
        error: "Malformed CodeBuddy control request",
      },
    };
  }
  if (request.subtype !== "can_use_tool") {
    return {
      type: "control_response",
      response: {
        subtype: "error",
        request_id: requestId,
        error: "Unsupported CodeBuddy control request",
      },
    };
  }

  const toolName = request.tool_name;
  const toolUseId = request.tool_use_id;
  const input =
    typeof request.input === "object" && request.input !== null
      ? (request.input as Record<string, unknown>)
      : undefined;
  const deferredToolName = input?.toolName;
  const allowed =
    typeof toolName === "string" &&
    approvedTools.has(toolName) &&
    (toolName !== "DeferExecuteTool" ||
      (typeof deferredToolName === "string" &&
        approvedTools.has(deferredToolName)));
  return {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: {
        allowed,
        ...(allowed && input !== undefined ? { updatedInput: input } : {}),
        ...(!allowed
          ? { reason: "Tool is not allowed by the managed host" }
          : {}),
        ...(typeof toolUseId === "string" ? { tool_use_id: toolUseId } : {}),
      },
    },
  };
}

export interface ClaudeCliPolicy {
  readonly permissionMode: "auto" | "dontAsk";
}

export async function executeAgentCli(
  backend: CliBackendId,
  cli: AgentCliProcess,
  prompt: string,
  emit: (event: BackendEvent) => Promise<void>,
  signal: AbortSignal,
  credential?: string,
  expectedClaudeModel?: string,
  approvedTools?: readonly string[],
  diagnosticRecord?: (record: unknown) => void,
  claudePolicy?: ClaudeCliPolicy,
): Promise<BackendExecutionResult> {
  let codex = createCodexReduction();
  let codebuddy = createCodeBuddyReduction();
  let claude = createClaudeReduction();
  let claudeInitialized = false;
  let pending = "";
  let records = 0;
  // Never relay diagnostic stderr or native records to workflow logs.
  cli.process.stderr.resume();
  cli.process.stdin.on("error", () => {});
  const onAbort = () => {
    void cli.terminate().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();

  async function consume(line: string) {
    if (line.length > maxLine)
      throw new Error("CLI record exceeded size limit");
    if (!line.trim()) return;
    if (++records > maxRecords)
      throw new Error("CLI stream exceeded record limit");
    const record = JSON.parse(line);
    // Redact recursively after parsing, including strings escaped in JSON.
    const scrubbed = credential
      ? JSON.parse(
          JSON.stringify(record, (_key, value) =>
            typeof value === "string"
              ? value.replaceAll(credential, "[REDACTED]")
              : value,
          ),
        )
      : record;
    diagnosticRecord?.(scrubbed);
    if (backend === "codebuddy") {
      const controlResponse = codeBuddyControlResponse(
        scrubbed,
        new Set(approvedTools ?? []),
      );
      if (controlResponse !== undefined) {
        cli.process.stdin.write(JSON.stringify(controlResponse) + "\n");
        const response = (
          controlResponse as { response?: { response?: { allowed?: boolean } } }
        ).response?.response;
        await emit({
          kind: "diagnostic",
          data: {
            severity: "info",
            code:
              response?.allowed === true
                ? "CODEBUDDY_TOOL_ALLOWED"
                : "CODEBUDDY_CONTROL_HANDLED",
            message:
              response?.allowed === true
                ? "Managed host approved an allowed CodeBuddy tool"
                : "Managed host answered a CodeBuddy control request",
          },
        });
        return;
      }
    }
    if (backend === "codex") {
      const next = reduceCodexEvent(codex, scrubbed);
      codex = next.state;
      for (const event of next.events) await emit(event);
    } else if (backend === "codebuddy") {
      const next = reduceCodeBuddyMessage(codebuddy, scrubbed);
      codebuddy = next.state;
      for (const event of next.events) await emit(event);
      if (scrubbed?.type === "result" && !cli.process.stdin.writableEnded) {
        cli.process.stdin.end();
      }
    } else {
      if (scrubbed?.type === "system" && scrubbed.subtype === "init") {
        const expectedPermissionMode = claudePolicy?.permissionMode ?? "auto";
        if (
          claudeInitialized ||
          scrubbed.permissionMode !== expectedPermissionMode ||
          !expectedClaudeModel ||
          scrubbed.model !== expectedClaudeModel
        ) {
          throw new Error(
            "Managed Claude did not initialize with the required model and permission mode",
          );
        }
        claudeInitialized = true;
      } else if (!claudeInitialized) {
        throw new Error("Managed Claude did not report its initial policy");
      }
      if (
        (scrubbed?.permissionMode !== undefined &&
          scrubbed.permissionMode !==
            (claudePolicy?.permissionMode ?? "auto")) ||
        scrubbed?.type === "model_refusal_fallback"
      ) {
        throw new Error("Managed Claude changed its model or permission mode");
      }
      const next = reduceClaudeMessage(claude, scrubbed);
      claude = next.state;
      for (const event of next.events) await emit(event);
    }
  }

  try {
    signal.throwIfAborted();
    const initialInput = inputFor(backend, prompt);
    if (backend === "codebuddy") cli.process.stdin.write(initialInput);
    else cli.process.stdin.end(initialInput);
    cli.process.stdout.setEncoding("utf8");
    for await (const chunk of cli.process.stdout) {
      signal.throwIfAborted();
      const lines = (pending + String(chunk)).split("\n");
      pending = lines.pop()!;
      if (pending.length > maxLine)
        throw new Error("CLI record exceeded size limit");
      for (const line of lines) await consume(line);
    }
    await consume(pending);
    const { code } = await cli.exited;
    signal.throwIfAborted();
    const result =
      backend === "codex"
        ? finishCodexReduction(codex, { outputSchemaRequested: false })
        : backend === "codebuddy"
          ? finishCodeBuddyReduction(codebuddy)
          : finishClaudeReduction(claude);
    if (result.status !== "success") return result;
    if (code !== 0)
      return {
        status: "failure",
        error: {
          code: "BACKEND_ERROR",
          message: "Agent CLI exited unsuccessfully",
        },
        ...(code !== null && { exitCode: code }),
      };
    return { ...result, exitCode: code };
  } catch {
    await cli.terminate();
    signal.throwIfAborted();
    return {
      status: "failure",
      error: {
        code: "PROTOCOL_ERROR",
        message: "Agent CLI stream could not be consumed",
      },
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
