/**
 * Test-only worker: observes SDK module loading and process spawning in a fresh
 * process.
 *
 * Module loading cannot be observed reliably inside the test process, because
 * other test files mock the Claude Agent SDK and every entry point is already in
 * the module cache. This worker therefore runs one scenario per process:
 *
 *   - `imports`: modules to import first, exactly as an entry point would.
 *   - `action`: what to do afterwards — nothing, load the legacy Claude
 *     `query()` through the trusted distribution root, prove a wrong root is
 *     refused, or prepare one backend that is still a candidate.
 *
 * It reports the SDK modules that ended up in the module cache (`require.cache`
 * keys under a pinned SDK package directory), the failure code, and every
 * spawn attempt. Nothing here contacts a network, a model, a real CLI or a
 * remote runner: the only loading that happens is importing the module files the
 * action would import.
 */
import { createRequire } from "module";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { BackendContext } from "../../../src/contracts";
import type { AgentRunRequest } from "../../../src/contracts";

interface Scenario {
  /** Absolute module paths to import before anything is observed. */
  readonly imports: readonly string[];
  readonly action:
    | "none"
    | "legacy-query"
    | "legacy-query-bad-root"
    | "reject-claude"
    | "reject-codex"
    | "reject-codebuddy";
  /** The distribution package root the engine would pass. */
  readonly sdkRoot?: string;
  /** A root that owns no pinned SDK, used to prove no fallback lookup happens. */
  readonly badSdkRoot?: string;
}

const scenarioPath = process.argv[2];
const resultPath = process.argv[3];
if (scenarioPath === undefined || resultPath === undefined) {
  throw new Error("usage: worker.ts <scenario.json> <result.json>");
}
const scenario = JSON.parse(readFileSync(scenarioPath, "utf8")) as Scenario;

const require = createRequire(import.meta.url);

/** Pinned SDK package directories, matched on either path separator. */
const SDK_PACKAGE_PATTERN =
  /node_modules\/(?:@anthropic-ai\/claude-agent-sdk|@openai\/codex-sdk|@tencent-ai\/agent-sdk)\//;

/** Every module the process has loaded so far, normalized to `/` separators. */
function loadedSdkModules(): string[] {
  const cache: Record<string, unknown> = require.cache ?? {};
  return Object.keys(cache)
    .map((key) => key.split("\\").join("/"))
    .filter((key) => SDK_PACKAGE_PATTERN.test(key))
    .sort();
}

/** Count spawn attempts instead of trusting that a refusal comes first. */
let spawns = 0;
const countSpawn = () => {
  spawns += 1;
  throw new Error("this probe must not spawn a process");
};
const bunRuntime = Bun as unknown as {
  spawn: unknown;
  spawnSync: unknown;
};
bunRuntime.spawn = countSpawn;
bunRuntime.spawnSync = countSpawn;
const childProcess = require("node:child_process") as Record<string, unknown>;
for (const name of ["spawn", "spawnSync", "exec", "execFile", "fork"]) {
  if (typeof childProcess[name] === "function") childProcess[name] = countSpawn;
}

const importedModules: string[] = [];
for (const specifier of scenario.imports ?? []) {
  await import(specifier);
  importedModules.push(specifier);
}
const sdkModulesAfterImports = loadedSdkModules();

const root = mkdtempSync(join(tmpdir(), "sdk-loading-probe-"));

/** A structurally valid request; only the registry gate is exercised. */
function candidateRequest(
  backend: AgentRunRequest["backend"],
): AgentRunRequest {
  return {
    backend,
    cwd: root,
    prompt: { requestFile: join(root, "prompt.txt") },
    installation: { policy: "preinstalled" },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "read-only", requiredControls: [] },
    backendOptions: {},
  };
}

/**
 * No host is consulted before the candidate gate refuses, so this probe does
 * not build one. It also cannot present a verified profile: the registry keeps
 * every combination a candidate.
 */
function probeContext(): BackendContext {
  return {
    runId: "sdk-loading-probe",
    runDir: root,
    signal: new AbortController().signal,
    host: {},
    registerCleanup() {},
  } as unknown as BackendContext;
}

let queryType: string | undefined;
let failure: { code?: string; message: string } | undefined;

try {
  switch (scenario.action) {
    case "none":
      break;
    case "legacy-query": {
      const { loadClaudeSdkQuery } = await import(
        "../../../src/run-claude-sdk"
      );
      const query = await loadClaudeSdkQuery(scenario.sdkRoot);
      queryType = typeof query;
      break;
    }
    case "legacy-query-bad-root": {
      const { loadClaudeSdkQuery } = await import(
        "../../../src/run-claude-sdk"
      );
      await loadClaudeSdkQuery(scenario.badSdkRoot);
      break;
    }
    case "reject-claude": {
      const { createClaudeBackend } = await import(
        "../../../src/backends/claude/adapter"
      );
      await createClaudeBackend().prepare(
        candidateRequest("claude"),
        probeContext(),
      );
      break;
    }
    case "reject-codex": {
      const { createCodexBackend } = await import(
        "../../../src/backends/codex/adapter"
      );
      await createCodexBackend().prepare(
        candidateRequest("codex"),
        probeContext(),
      );
      break;
    }
    case "reject-codebuddy": {
      const { createCodeBuddyBackend } = await import(
        "../../../src/backends/codebuddy/adapter"
      );
      await createCodeBuddyBackend().prepare(
        candidateRequest("codebuddy"),
        probeContext(),
      );
      break;
    }
  }
} catch (error) {
  const candidate = error as { code?: unknown; message?: unknown };
  failure = {
    ...(typeof candidate.code === "string" && { code: candidate.code }),
    message:
      typeof candidate.message === "string" ? candidate.message : String(error),
  };
}

writeFileSync(
  resultPath,
  JSON.stringify({
    importedModules,
    sdkModulesAfterImports,
    sdkModules: loadedSdkModules(),
    ...(queryType !== undefined && { queryType }),
    ...(failure !== undefined && { failure }),
    spawns,
  }),
);
