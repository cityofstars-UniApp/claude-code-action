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

export type CliBackendId = "codex" | "codebuddy";

export interface AgentCliProcess {
  process: ChildProcessWithoutNullStreams;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  terminate: () => Promise<void>;
}

export function agentCliArguments(
  backend: CliBackendId,
  {
    model,
    readOnly,
    codexConfigOverrides = [],
  }: {
    model?: string;
    readOnly: boolean;
    codexConfigOverrides?: readonly string[];
  },
): string[] {
  if (backend === "codex") {
    return [
      "--ask-for-approval",
      "never",
      "exec",
      "--json",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "--sandbox",
      readOnly ? "read-only" : "workspace-write",
      ...(model ? ["--model", model] : []),
      ...codexConfigOverrides,
      "-",
    ];
  }
  const tools = readOnly ? "Read,Glob,Grep" : "Read,Glob,Grep,Edit,Write,Bash";
  return [
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources",
    "user",
    "--permission-mode",
    readOnly ? "default" : "acceptEdits",
    "--tools",
    tools,
    "--allowedTools",
    tools,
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

export async function executeAgentCli(
  backend: CliBackendId,
  cli: AgentCliProcess,
  prompt: string,
  emit: (event: BackendEvent) => Promise<void>,
  signal: AbortSignal,
  credential?: string,
): Promise<BackendExecutionResult> {
  let codex = createCodexReduction();
  let codebuddy = createCodeBuddyReduction();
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
    if (backend === "codex") {
      const next = reduceCodexEvent(codex, scrubbed);
      codex = next.state;
      for (const event of next.events) await emit(event);
    } else {
      const next = reduceCodeBuddyMessage(codebuddy, scrubbed);
      codebuddy = next.state;
      for (const event of next.events) await emit(event);
    }
  }

  try {
    signal.throwIfAborted();
    cli.process.stdin.end(inputFor(backend, prompt));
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
        : finishCodeBuddyReduction(codebuddy);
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
