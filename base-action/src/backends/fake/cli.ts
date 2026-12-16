#!/usr/bin/env bun
import { constants } from "node:fs";
import { open, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { BackendEvent } from "../../contracts";
import { parseFakeDirective, FakeDirectiveError } from "./directive";
import {
  FAKE_RESULT_SERVER_ID,
  FAKE_SLEEP_SERVER_ID,
  FAKE_WORKSPACE_SERVER_ID,
  fakeToolFinished,
  fakeToolStarted,
} from "./events";
import {
  connectFakeMcpClients,
  type FakeToolCallResult,
  type FakeToolClients,
} from "./mcp";
import {
  fakeCliInvocationSchema,
  type FakeCliInvocation,
  type FakeDirective,
  type FakeResultTool,
  type FakeStep,
  type FakeWorkspaceTool,
} from "./types";

export interface FakeCliResult {
  readonly status: "success" | "failure" | "cancelled";
  readonly sessionId: string;
  readonly error?: string;
}

export class FakeCliCancelledError extends Error {
  constructor() {
    super("Fake CLI was cancelled");
    this.name = "FakeCliCancelledError";
  }
}

export interface ExecuteFakePromptOptions {
  readonly prompt: string;
  readonly nodeId: string;
  readonly clients: FakeToolClients;
  readonly emit: (event: BackendEvent) => Promise<void>;
  readonly signal: AbortSignal;
  readonly sleep?: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly workspaceWrite?: true;
}

export async function executeFakePrompt(
  options: ExecuteFakePromptOptions,
): Promise<void> {
  const directive = parseFakeDirective(options.prompt, options.nodeId);
  options.signal.throwIfAborted();
  await executeSteps(directive, options);
}

async function executeSteps(
  directive: FakeDirective,
  options: ExecuteFakePromptOptions,
): Promise<void> {
  for (const step of directive.steps) {
    options.signal.throwIfAborted();
    if (step.kind === "workspace") {
      await executeWorkspaceStep(step.tool, step.arguments, options);
      continue;
    }
    if (step.kind === "result") {
      await executeResultStep(step.tool, step.arguments, options);
      continue;
    }
    if (step.kind === "sleep") {
      await executeSleepStep(step.durationMs, options);
      continue;
    }
    await executeWriteStep(step, options);
  }
}

async function executeWriteStep(
  step: Extract<FakeStep, { kind: "write" | "patch" | "shell" }>,
  options: ExecuteFakePromptOptions,
): Promise<void> {
  if (options.workspaceWrite !== true || process.cwd() !== "/agent/workspace") {
    throw new FakeDirectiveError(
      "Fake write steps require the writable sandbox workspace",
    );
  }
  const serverId = "fake-local";
  await options.emit(fakeToolStarted(step.kind, serverId));
  try {
    if (step.kind === "write") {
      const target = join(process.cwd(), step.path);
      const parent = dirname(target);
      if ((await realpath(parent)) !== parent)
        throw new Error("Symlink parent");
      const file = await open(
        target,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_TRUNC |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(step.content, "utf8");
      } finally {
        await file.close();
      }
    } else {
      const timeout = AbortSignal.timeout(15_000);
      const child = Bun.spawn(
        step.kind === "shell"
          ? ["/bin/bash", "-euc", step.script]
          : ["git", "apply", "-"],
        {
          stdin: step.kind === "shell" ? "ignore" : new Blob([step.diff]),
          stdout: "ignore",
          stderr: "ignore",
          signal: AbortSignal.any([options.signal, timeout]),
          killSignal: "SIGKILL",
        },
      );
      const exitCode = await child.exited;
      const expected = step.kind === "shell" ? (step.exitCode ?? 0) : 0;
      if (exitCode !== expected || timeout.aborted)
        throw new Error("Unexpected exit");
    }
  } catch {
    options.signal.throwIfAborted();
    await options.emit(
      fakeToolFinished({ tool: step.kind, serverId, status: "failure" }),
    );
    throw new FakeDirectiveError(`Fake ${step.kind} step failed`);
  }
  await options.emit(
    fakeToolFinished({ tool: step.kind, serverId, status: "success" }),
  );
}

async function executeWorkspaceStep(
  tool: FakeWorkspaceTool,
  args: Readonly<Record<string, unknown>>,
  options: ExecuteFakePromptOptions,
): Promise<void> {
  await options.emit(fakeToolStarted(tool, FAKE_WORKSPACE_SERVER_ID, args));
  const result = await callSafely(() =>
    options.clients.callWorkspace(tool, args, options.signal),
  );
  await options.emit(
    fakeToolFinished({
      tool,
      serverId: FAKE_WORKSPACE_SERVER_ID,
      status: result.ok && !result.value.isError ? "success" : "failure",
      ...(result.ok && !result.value.isError
        ? {}
        : { error: toolError(result) }),
    }),
  );
}

async function executeResultStep(
  tool: FakeResultTool,
  args: Readonly<Record<string, unknown>>,
  options: ExecuteFakePromptOptions,
): Promise<void> {
  await options.emit(fakeToolStarted(tool, FAKE_RESULT_SERVER_ID, args));
  const result = await callSafely(() =>
    options.clients.callResult(tool, args, options.signal),
  );
  await options.emit(
    fakeToolFinished({
      tool,
      serverId: FAKE_RESULT_SERVER_ID,
      status: result.ok && !result.value.isError ? "success" : "failure",
      ...(result.ok && !result.value.isError
        ? {}
        : { error: toolError(result) }),
    }),
  );
}

async function executeSleepStep(
  durationMs: number,
  options: ExecuteFakePromptOptions,
): Promise<void> {
  await options.emit(
    fakeToolStarted("sleep", FAKE_SLEEP_SERVER_ID, { durationMs }),
  );
  try {
    await (options.sleep ?? sleepWithSignal)(durationMs, options.signal);
    await options.emit(
      fakeToolFinished({
        tool: "sleep",
        serverId: FAKE_SLEEP_SERVER_ID,
        status: "success",
      }),
    );
  } catch (error) {
    if (options.signal.aborted) throw new FakeCliCancelledError();
    await options.emit(
      fakeToolFinished({
        tool: "sleep",
        serverId: FAKE_SLEEP_SERVER_ID,
        status: "failure",
        error: "sleep interrupted",
      }),
    );
  }
}

function toolError(
  result:
    | { readonly ok: true; readonly value: FakeToolCallResult }
    | { readonly ok: false; readonly error: unknown },
): string {
  if (!result.ok) return "tool call failed";
  return result.value.isError ? "tool returned an error" : "";
}

async function callSafely(
  call: () => Promise<FakeToolCallResult>,
): Promise<
  | { readonly ok: true; readonly value: FakeToolCallResult }
  | { readonly ok: false; readonly error: unknown }
> {
  try {
    return { ok: true, value: await call() };
  } catch (error) {
    return { ok: false, error };
  }
}

export function sleepWithSignal(
  durationMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.reject(new FakeCliCancelledError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, durationMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new FakeCliCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RunFakeCliInvocationDependencies {
  readonly connectClients?: typeof connectFakeMcpClients;
  readonly emit?: (event: BackendEvent) => Promise<void>;
  readonly sleep?: (durationMs: number, signal: AbortSignal) => Promise<void>;
}

export async function runFakeCliInvocation(
  invocation: FakeCliInvocation,
  signal: AbortSignal,
  dependencies: RunFakeCliInvocationDependencies = {},
): Promise<FakeCliResult> {
  let clients: FakeToolClients | undefined;
  try {
    const prompt = await readFile(invocation.promptFile, "utf8");
    clients = await (dependencies.connectClients ?? connectFakeMcpClients)({
      workspace: invocation.workspaceMcp,
      result: invocation.resultMcp,
    });
    const emit =
      dependencies.emit ??
      (async (event: BackendEvent) => {
        process.stdout.write(`${JSON.stringify(event)}\n`);
      });
    await emit({
      kind: "session.started",
      data: {
        session: { backend: "fake", id: invocation.sessionId },
      },
    });
    await executeFakePrompt({
      prompt,
      nodeId: invocation.nodeId,
      clients,
      emit,
      signal,
      ...(invocation.workspaceWrite === true ? { workspaceWrite: true } : {}),
      ...(dependencies.sleep === undefined
        ? {}
        : { sleep: dependencies.sleep }),
    });
    return { status: "success", sessionId: invocation.sessionId };
  } catch (error) {
    if (signal.aborted || error instanceof FakeCliCancelledError) {
      return {
        status: "cancelled",
        sessionId: invocation.sessionId,
        error: "Fake CLI was cancelled",
      };
    }
    return {
      status: "failure",
      sessionId: invocation.sessionId,
      error:
        error instanceof FakeDirectiveError
          ? error.message
          : "Fake CLI execution failed",
    };
  } finally {
    await clients?.close().catch(() => {});
  }
}

async function main(): Promise<void> {
  const invocationPath = process.argv[2];
  if (!invocationPath) {
    process.stderr.write("fake agent requires an invocation JSON path\n");
    process.exit(1);
  }
  let invocation: FakeCliInvocation;
  try {
    invocation = fakeCliInvocationSchema.parse(
      JSON.parse(await readFile(invocationPath, "utf8")),
    );
  } catch {
    process.stderr.write("fake agent invocation is invalid\n");
    process.exit(1);
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  const result = await runFakeCliInvocation(invocation, controller.signal);
  await writeFile(invocation.resultFile, JSON.stringify(result, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  process.exitCode =
    result.status === "success" ? 0 : result.status === "cancelled" ? 2 : 1;
}

if (import.meta.main) {
  await main();
}
