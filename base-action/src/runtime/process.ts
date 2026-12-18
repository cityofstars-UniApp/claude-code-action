import {
  spawn as spawnChild,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { BackendContext } from "../contracts";
import { boundedMilliseconds, settleWithin } from "./cleanup";
import { isRuntimeEnvironment, type RuntimeEnvironment } from "./environment";
import {
  isResolvedExecutable,
  type ResolvedExecutable,
} from "./resolve-executable";

export class RuntimeProcessError extends Error {
  constructor(
    readonly code:
      | "INVALID_PROCESS_OPTIONS"
      | "PROCESS_ABORTED"
      | "SPAWN_FAILED"
      | "PROCESS_TIMEOUT"
      | "TERMINATION_FAILED",
  ) {
    super(
      {
        INVALID_PROCESS_OPTIONS:
          "Process options are not authorized by the host",
        PROCESS_ABORTED: "Process scope has been cancelled or closed",
        SPAWN_FAILED: "Runtime process could not start",
        PROCESS_TIMEOUT: "Runtime process wait timed out",
        TERMINATION_FAILED:
          "Direct child termination did not complete within the host deadline",
      }[code],
    );
    this.name = "RuntimeProcessError";
  }
}

export interface ProcessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly failed: boolean;
}

type SupervisedChild = Pick<
  ChildProcessWithoutNullStreams,
  "stdin" | "stdout" | "kill" | "exitCode" | "signalCode" | "killed"
> &
  Pick<EventEmitter, "on" | "once" | "off">;

export interface SupervisedProcess {
  readonly pid: number | undefined;
  /** Process facade: asynchronous spawn failures contain only safe text. */
  readonly process: SupervisedChild;
  readonly wait: (timeoutMs: number) => Promise<ProcessResult>;
  readonly terminate: () => Promise<void>;
}

export interface ProcessSupervisorOptions {
  readonly context: Pick<BackendContext, "signal" | "registerCleanup">;
  readonly cwd: string;
  readonly env: RuntimeEnvironment;
  readonly terminateGraceMs?: number;
  readonly killWaitMs?: number;
}

/** Direct children only. No Linux process groups or Windows descendant guarantees. */
export function createProcessSupervisor(options: ProcessSupervisorOptions) {
  const grace = boundedMilliseconds(options.terminateGraceMs ?? 100, true);
  const killWait = boundedMilliseconds(options.killWaitMs ?? 1000);
  const active = new Set<{ terminate: () => Promise<void> }>();
  let closed = false;
  let disposing: Promise<void> | undefined;
  const scopeSignal = options.context.signal;
  const onScopeAbort = () => {
    void dispose().catch(() => {});
  };

  function dispose(): Promise<void> {
    if (disposing) return disposing;
    closed = true;
    scopeSignal.removeEventListener("abort", onScopeAbort);
    disposing = (async () => {
      const results = await Promise.allSettled(
        [...active].map((entry) => entry.terminate()),
      );
      if (results.some((result) => result.status === "rejected")) {
        throw new RuntimeProcessError("TERMINATION_FAILED");
      }
    })();
    return disposing;
  }

  // Register before acquiring a process or adding abort listeners. A drained
  // registry invokes this immediately and thereby prevents later acquisition.
  try {
    options.context.registerCleanup(dispose, {
      critical: true,
      timeoutMs: boundedMilliseconds(grace + killWait + 100),
    });
  } catch {
    closed = true;
    throw new RuntimeProcessError("INVALID_PROCESS_OPTIONS");
  }

  let cwd: string;
  const env = options.env;
  try {
    if (!isRuntimeEnvironment(env) || !isAbsolute(options.cwd))
      throw new Error();
    cwd = realpathSync(options.cwd);
    if (!statSync(cwd).isDirectory()) throw new Error();
  } catch {
    closed = true;
    throw new RuntimeProcessError("INVALID_PROCESS_OPTIONS");
  }
  if (!closed)
    scopeSignal.addEventListener("abort", onScopeAbort, { once: true });
  if (scopeSignal.aborted) onScopeAbort();

  function spawn(
    executable: ResolvedExecutable,
    argv: readonly string[],
    signal?: AbortSignal,
  ): SupervisedProcess {
    if (closed || scopeSignal.aborted || signal?.aborted)
      throw new RuntimeProcessError("PROCESS_ABORTED");
    if (
      !isResolvedExecutable(executable) ||
      !Array.isArray(argv) ||
      argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))
    )
      throw new RuntimeProcessError("INVALID_PROCESS_OPTIONS");

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnChild(
        executable.command,
        [...executable.prefixArgs, ...argv],
        {
          cwd,
          env: { ...env },
          shell: false,
          windowsHide: true,
          detached: false,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    } catch {
      throw new RuntimeProcessError("SPAWN_FAILED");
    }

    let finished = false;
    let streamFailed = false;
    let termination: Promise<void> | undefined;
    let resolveDone!: (result: ProcessResult) => void;
    const done = new Promise<ProcessResult>((resolve) => {
      resolveDone = resolve;
    });
    const events = new EventEmitter();
    const onAbort = () => {
      void terminate().catch(() => {});
    };
    const entry = { terminate };
    // Only children created in this closure enter the registry. No PID input.
    active.add(entry);

    function finish(result: ProcessResult): void {
      if (finished) return;
      finished = true;
      active.delete(entry);
      signal?.removeEventListener("abort", onAbort);
      child.off("exit", onExit);
      child.off("error", onError);
      resolveDone(result);
    }
    function onExit(code: number | null, signal: NodeJS.Signals | null): void {
      finish({ code, signal, failed: streamFailed });
      events.emit("exit", code, signal);
    }
    function onError(): void {
      if (child.pid === undefined)
        finish({ code: null, signal: null, failed: true });
      if (events.listenerCount("error") > 0)
        events.emit("error", new RuntimeProcessError("SPAWN_FAILED"));
    }
    async function stop(): Promise<void> {
      if (finished) return;
      try {
        child.kill("SIGTERM");
      } catch {
        /* Still attempt bounded escalation. */
      }
      if (await settleWithin(done, grace)) return;
      try {
        child.kill("SIGKILL");
      } catch {
        /* Report only the fixed diagnostic. */
      }
      if (!(await settleWithin(done, killWait)))
        throw new RuntimeProcessError("TERMINATION_FAILED");
    }
    function terminate(): Promise<void> {
      if (!termination) {
        // Cancellation is one-shot even if the direct child outlives the
        // deadline. Keep exit/error observation, but release its abort hook.
        signal?.removeEventListener("abort", onAbort);
        termination = stop();
      }
      return termination;
    }
    child.on("exit", onExit);
    child.on("error", onError);
    // Pipe errors are separate EventEmitter errors (e.g. EPIPE following a
    // failed spawn). Observe them until close, which can occur after exit/error.
    // Never forward the raw OS exception through the SDK process interface.
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      const onStreamError = () => {
        streamFailed = true;
        if (events.listenerCount("error") > 0)
          events.emit("error", new RuntimeProcessError("SPAWN_FAILED"));
      };
      stream.on("error", onStreamError);
      stream.once("close", () => stream.off("error", onStreamError));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    // Recheck after registration: abort may race with startup/child acquisition.
    if (closed || scopeSignal.aborted || signal?.aborted) onAbort();

    const process: SupervisedChild = {
      stdin: child.stdin,
      stdout: child.stdout,
      get killed() {
        return child.killed;
      },
      get exitCode() {
        return child.exitCode;
      },
      get signalCode() {
        return child.signalCode;
      },
      kill: (signal) => {
        if (finished) return false;
        try {
          return child.kill(signal);
        } catch {
          return false;
        }
      },
      on: events.on.bind(events),
      once: events.once.bind(events),
      off: events.off.bind(events),
    };
    // stderr is deliberately drained without collecting, logging or forwarding.
    child.stderr.resume();
    return {
      pid: child.pid,
      process: process,
      async wait(timeoutMs) {
        if (!(await settleWithin(done, boundedMilliseconds(timeoutMs)))) {
          throw new RuntimeProcessError("PROCESS_TIMEOUT");
        }
        return done;
      },
      terminate,
    };
  }

  return {
    capability: "direct-child-only" as const,
    spawn,
    dispose,
    get activeCount() {
      return active.size;
    },
  };
}
