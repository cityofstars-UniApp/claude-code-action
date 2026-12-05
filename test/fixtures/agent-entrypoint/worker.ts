/**
 * Test-only worker: runs the real outer entry point in its own process.
 *
 * The parent test controls the working directory (a throwaway git checkout),
 * the whole environment, the loopback GitHub server and the git configuration
 * files. This file only supplies host-owned collaborators — a branded trusted
 * host and a fake `AgentBackend` — exactly like a host entry point would. The
 * production entry point still refuses the agent contract without a host, so
 * nothing here is a runtime bypass.
 *
 * The scenario is a JSON file path in `argv[2]`; the run summary is written to
 * `argv[3]`. No environment variable selects a scenario, and no real model,
 * CLI or remote GitHub is contacted: `fetch` and the `node:http`/`node:https`
 * transports all refuse any origin other than the single loopback stand-in
 * named by the scenario.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";

import { createArtifactWriter } from "../../../base-action/src/artifacts/writer";
import {
  attachManagedAgentDiagnostics,
  type ManagedAgentOutcome,
} from "../../../src/managed-agent";
import {
  createTrustedHostContext,
  parseTrustedHostPolicy,
} from "../../../base-action/src/contracts";
import type {
  AgentBackend,
  BackendEvent,
  BackendExecutionResult,
  TrustedHostContext,
} from "../../../base-action/src/contracts";

interface ManagedCallRecord {
  readonly backend: "claude" | "codex" | "codebuddy";
  readonly profile: "read-only" | "workspace-write";
  readonly cwd: string;
  readonly tempRoot: string;
  readonly prompt: string;
  readonly wrote: string[];
  readonly initialFiles: string[];
  readonly gitTokenExported: boolean;
  readonly checked?: string;
}

interface Scenario {
  readonly behaviour: "success" | "failure" | "cancel" | "hang";
  /** When the injected host cancels. */
  readonly cancel?: "registration" | "timer" | "execute";
  readonly cancelDelayMs?: number;
  /** Build a trusted host; production has none. */
  readonly host: { workspaceRoot: string; tempRoot: string } | null;
  /** Inject the qualification override together with the fake backend. */
  readonly qualify: boolean;
  /** Attest private storage for the run directory (the harness platform). */
  readonly privateStorage?: "host-verified";
  /** Inject a managed model result into this scenario. */
  readonly managed?: {
    readonly finalText?: string;
    readonly edits?: readonly { path: string; contents: string }[];
    readonly check?: { path: string; expected: string };
    readonly throwManagedError?: boolean;
  };
  /** The one origin this process may contact: the loopback GitHub stand-in. */
  readonly loopbackOrigin: string;
}

const scenarioPath = process.argv[2];
const resultPath = process.argv[3];
if (scenarioPath === undefined || resultPath === undefined) {
  throw new Error("usage: worker.ts <scenario.json> <result.json>");
}
const scenario = JSON.parse(readFileSync(scenarioPath, "utf8")) as Scenario;
if (
  typeof scenario.loopbackOrigin !== "string" ||
  scenario.loopbackOrigin === ""
) {
  throw new Error("the scenario must name the loopback origin to allow");
}
const allowedOrigins: ReadonlySet<string> = new Set([scenario.loopbackOrigin]);

/* --------------------------------------------------------------------------
 * Outbound boundary
 * ------------------------------------------------------------------------ */

/** Raised for every outbound request outside the loopback stand-in. */
class OutboundRequestRefusedError extends Error {
  constructor(target: string) {
    super(
      `OUTBOUND_REFUSED: this harness allows only its loopback GitHub stand-in, not ${target}`,
    );
    this.name = "OutboundRequestRefusedError";
  }
}

/** The origin a request would reach, from a URL, a string or node options. */
function originOf(input: unknown): string | undefined {
  if (typeof input === "string") {
    try {
      return new URL(input).origin;
    } catch {
      return undefined;
    }
  }
  if (input instanceof URL) return input.origin;
  if (typeof input !== "object" || input === null) return undefined;

  const options = input as {
    protocol?: string;
    hostname?: string;
    host?: string;
    port?: string | number;
  };
  const protocol = options.protocol ?? "http:";
  const authority = options.hostname ?? options.host;
  if (authority === undefined) return undefined;
  const hostname = authority.replace(/:\d+$/, "");
  const port =
    options.port ??
    (options.host?.match(/:(\d+)$/)?.[1] ??
      (protocol === "https:" ? "443" : "80"));
  if (!URL.canParse(`${protocol}//${hostname}:${port}`)) return undefined;
  return new URL(`${protocol}//${hostname}:${port}`).origin;
}

function assertAllowed(input: unknown): void {
  const origin = originOf(input);
  if (origin === undefined || !allowedOrigins.has(origin)) {
    throw new OutboundRequestRefusedError(origin ?? "an unknown target");
  }
}

function installFetchGuard(): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((
    input: Parameters<typeof realFetch>[0],
    init?: Parameters<typeof realFetch>[1],
  ) => {
    assertAllowed(input instanceof Request ? input.url : input);
    return realFetch(input, init);
  }) as typeof fetch;
}

/**
 * Octokit can be backed by a `node:http`/`node:https` client instead of
 * `fetch`, so both transports get the same boundary. The exported functions
 * are patched on the live module object, before the entry point is imported.
 */
function installNodeTransportGuard(): void {
  const require = createRequire(import.meta.url);
  for (const name of ["http", "https"]) {
    const module = require(`node:${name}`) as Record<string, unknown>;
    for (const method of ["request", "get"]) {
      const original = module[method];
      if (typeof original !== "function") continue;
      module[method] = function guarded(this: unknown, ...args: unknown[]) {
        assertAllowed(args[0]);
        return (original as (...rest: unknown[]) => unknown).apply(this, args);
      };
    }
  }
}

installFetchGuard();
installNodeTransportGuard();

/**
 * Proves the guard is installed. The probe target is a closed loopback port
 * that is not the stand-in, so it is refused synchronously; a missing guard
 * would attempt (and fail) a local connection, never leave the machine.
 */
const probeTarget = "http://127.0.0.1:1/";
const require = createRequire(import.meta.url);
function refused(probe: () => unknown): boolean {
  try {
    probe();
    return false;
  } catch (error) {
    return (
      error instanceof OutboundRequestRefusedError ||
      (error instanceof Error && error.message.includes("OUTBOUND_REFUSED"))
    );
  }
}
const guardProbes = {
  fetch: refused(() => fetch(probeTarget)),
  http: refused(() =>
    (require("node:http") as typeof import("node:http")).request(probeTarget),
  ),
  https: refused(() =>
    (require("node:https") as typeof import("node:https")).get(probeTarget),
  ),
};

const { run } = await import("../../../src/entrypoints/run");

const host: TrustedHostContext | null =
  scenario.host === null
    ? null
    : createTrustedHostContext(
        parseTrustedHostPolicy({
          target: "linux-remote",
          approvedWorkspaceRoots: [scenario.host.workspaceRoot],
          approvedTempRoots: [scenario.host.tempRoot],
          requiredControls: [],
          enforcedNativeDenyRules: {},
          protectedMcpServerIds: [],
          trustedConfigPaths: [],
          toolEnvGrants: [],
          verifiedExternalControls: [],
        }),
      );

const calls: string[] = [];
const managedCalls: ManagedCallRecord[] = [];
let aborted = false;
let abort: (() => void) | undefined;

function workspaceTarget(cwd: string, path: string): string {
  const target = join(cwd, ...path.split("/"));
  const within = relative(cwd, target);
  if (
    !within ||
    within === ".." ||
    within.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(within)
  ) {
    throw new Error("managed scenario path must stay inside the workspace");
  }
  return target;
}

async function runInjectedManagedAgent(request: {
  backend: "claude" | "codex" | "codebuddy";
  cwd: string;
  tempRoot: string;
  prompt: string;
  signal: AbortSignal;
  profile: "read-only" | "workspace-write";
}): Promise<ManagedAgentOutcome> {
  if (scenario.managed?.throwManagedError) {
    const directory = join(
      request.tempRoot,
      "agent-diagnostics",
      "agent-diagnostics-failure",
    );
    mkdirSync(directory, { recursive: true });
    const summaryFile = join(directory, "summary.md");
    writeFileSync(
      summaryFile,
      "# Agent diagnostics\n\n- Status: failure\n- Phase: install\n- Error: `managed install failed before an outcome`\n",
    );
    throw attachManagedAgentDiagnostics(
      new Error("managed install failed before an outcome"),
      { directory, summaryFile },
    );
  }
  const wrote: string[] = [];
  const initialFiles = readdirSync(request.cwd);
  let checked: string | undefined;
  if (scenario.cancel === "execute") abort?.();
  const success = scenario.behaviour === "success" && !request.signal.aborted;

  if (success) {
    for (const edit of scenario.managed?.edits ?? []) {
      const target = workspaceTarget(request.cwd, edit.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, edit.contents);
      wrote.push(edit.path);
    }
    if (scenario.managed?.check) {
      const target = workspaceTarget(request.cwd, scenario.managed.check.path);
      const actual = readFileSync(target, "utf8");
      if (actual !== scenario.managed.check.expected) {
        throw new Error("managed scenario check did not see the expected file");
      }
      execFileSync(process.execPath, ["run", target], {
        cwd: request.cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      checked = scenario.managed.check.path;
    }
  }

  managedCalls.push({
    backend: request.backend,
    profile: request.profile,
    cwd: request.cwd,
    tempRoot: request.tempRoot,
    prompt: request.prompt,
    wrote,
    initialFiles,
    gitTokenExported: Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
    ...(checked === undefined ? {} : { checked }),
  });

  const writer = createArtifactWriter({
    root: join(request.tempRoot, "agent-runs"),
    backend: request.backend,
    platform: process.platform,
    ...(scenario.privateStorage === undefined
      ? {}
      : { privateStorage: scenario.privateStorage }),
  });
  await writer.start({ backendVersion: "test-managed-1" });

  const status = success
    ? "success"
    : request.signal.aborted || scenario.behaviour === "cancel"
      ? "cancelled"
      : "failure";
  const diagnosticDir = join(
    request.tempRoot,
    "agent-diagnostics",
    "agent-diagnostics-test",
  );
  mkdirSync(diagnosticDir, { recursive: true });
  const summaryFile = join(diagnosticDir, "summary.md");
  writeFileSync(
    summaryFile,
    "# Agent diagnostics\n\n- Status: " + status + "\n- Phase: execute\n",
  );
  const outcome = await writer.finalize({
    schemaVersion: 1,
    runId: writer.runId,
    backend: request.backend,
    backendVersion: "test-managed-1",
    status,
    conclusion: status === "success" ? "success" : "failure",
    phase: "execute",
    finalText: status === "success"
      ? scenario.managed?.finalText ?? "managed task completed"
      : undefined,
    durationMs: 0,
    error:
      status === "success"
        ? undefined
        : status === "cancelled"
          ? { code: "CANCELLED", message: "managed task cancelled" }
          : { code: "BACKEND_ERROR", message: "managed task failed" },
    artifacts: {
      resultFile: writer.resultFile,
      eventsFile: writer.eventsFile,
    },
  });
  return {
    ...outcome,
    diagnostics: { directory: diagnosticDir, summaryFile },
  };
}

const backend: AgentBackend = {
  id: "codex",
  prepare(_request, context) {
    calls.push("prepare");
    return Promise.resolve({
      descriptor: {
        id: "codex" as const,
        version: "0.172.0",
        platform:
          process.platform === "win32"
            ? ("win32" as const)
            : ("linux" as const),
        architecture: process.arch,
        capabilities: new Set(["message"]),
      },
      async execute(emit: (event: BackendEvent) => Promise<void>) {
        calls.push("execute");
        await emit({
          kind: "session.started",
          data: { session: { backend: "codex", id: "session-1" } },
        });
        await emit({
          kind: "message",
          data: { role: "assistant", text: "done", nativeId: "m1" },
        });

        if (scenario.cancel === "execute") {
          abort?.();
        }
        if (scenario.behaviour === "cancel") {
          await new Promise<void>((resolve) => {
            if (context.signal.aborted) return resolve();
            context.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          return {
            status: "cancelled",
            error: { code: "CANCELLED", message: "cancelled" },
          } satisfies BackendExecutionResult;
        }
        if (scenario.behaviour === "hang") {
          await new Promise<void>((resolve) => {
            context.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        }
        if (scenario.behaviour === "failure") {
          return {
            status: "failure",
            error: { code: "BACKEND_ERROR", message: "backend failed" },
          } satisfies BackendExecutionResult;
        }
        return {
          status: "success",
          finalText: "done",
          session: { backend: "codex", id: "session-1" },
          exitCode: 0,
        } satisfies BackendExecutionResult;
      },
    });
  },
};

const dependencies = {
  ...(host === null ? {} : { host }),
  ...(host === null ? {} : { agentBackend: backend }),
  ...(scenario.qualify ? { isBackendQualified: () => true } : {}),
  ...(scenario.privateStorage === undefined
    ? {}
    : { privateStorage: scenario.privateStorage }),
  ...(scenario.managed === undefined
    ? {}
    : { runManagedAgent: runInjectedManagedAgent }),
  registerCancellation: ({ controller }: { controller: AbortController }) => {
    abort = () => {
      aborted = true;
      controller.abort();
    };
    if (scenario.cancel === "registration") abort();
    if (scenario.cancel === "timer") {
      setTimeout(() => abort?.(), scenario.cancelDelayMs ?? 100);
    }
    return () => {
      abort = undefined;
    };
  },
};

await run(dependencies);

writeFileSync(
  resultPath,
  JSON.stringify({
    calls,
    managedCalls,
    aborted,
    cwd: process.cwd(),
    guardProbes,
  }),
  "utf8",
);
// A marker after `run()` returns: an early `process.exit` would omit it.
console.log("ENTRYPOINT-COMPLETED");
