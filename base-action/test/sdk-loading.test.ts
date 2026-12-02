#!/usr/bin/env bun

/**
 * Lazy SDK loading and refusal ordering, observed in fresh processes.
 *
 * Importing an entry point, or refusing a candidate backend, must load no SDK
 * module and start no process. Only an execution that actually runs loads its
 * own pinned SDK, and it must load it from the trusted distribution root the
 * engine passes — never from a second lookup, a parent directory or a fallback
 * location. Each case runs in its own process (see
 * `fixtures/sdk-loading/worker.ts`) because every module is already cached in
 * this process and other test files mock the Claude Agent SDK.
 *
 * Nothing here contacts a network, a model or a real CLI: the worker imports
 * module files and stops at the candidate gate.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve, sep } from "path";

import { resolveSdkModule } from "../src/backends/registry";

const WORKER = join(import.meta.dir, "fixtures", "sdk-loading", "worker.ts");

const BASE_ACTION_ROOT = resolve(import.meta.dir, "..");
const REPOSITORY_ROOT = resolve(BASE_ACTION_ROOT, "..");

/** The two entry points and the adapter modules, as absolute paths. */
const ROOT_ENTRYPOINT = join(REPOSITORY_ROOT, "src", "entrypoints", "run.ts");
const BASE_ACTION_ENTRYPOINT = join(BASE_ACTION_ROOT, "src", "index.ts");
const AGENT_MODULES = [
  join(BASE_ACTION_ROOT, "src", "run-agent.ts"),
  join(BASE_ACTION_ROOT, "src", "backends", "claude", "adapter.ts"),
  join(BASE_ACTION_ROOT, "src", "backends", "codex", "adapter.ts"),
  join(BASE_ACTION_ROOT, "src", "backends", "codebuddy", "adapter.ts"),
];

interface Scenario {
  readonly imports?: readonly string[];
  readonly action:
    | "none"
    | "legacy-query"
    | "legacy-query-bad-root"
    | "reject-claude"
    | "reject-codex"
    | "reject-codebuddy";
  readonly sdkRoot?: string;
  readonly badSdkRoot?: string;
}

interface ProbeResult {
  readonly importedModules: readonly string[];
  readonly sdkModulesAfterImports: readonly string[];
  readonly sdkModules: readonly string[];
  readonly queryType?: string;
  readonly failure?: { readonly code?: string; readonly message: string };
  readonly spawns: number;
}

let tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Runs one scenario in its own process with a complete, explicit environment. */
function runProbe(scenario: Scenario): ProbeResult {
  const dir = createTempDir("sdk-loading-probe-");
  const scenarioPath = join(dir, "scenario.json");
  const resultPath = join(dir, "result.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));

  const child = Bun.spawnSync({
    cmd: [process.execPath, "run", WORKER, scenarioPath, resultPath],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      USERPROFILE: process.env.USERPROFILE ?? "",
      TMPDIR: process.env.TMPDIR ?? "",
      TEMP: process.env.TEMP ?? "",
      TMP: process.env.TMP ?? "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!existsSync(resultPath)) {
    throw new Error(
      `probe did not run: ${child.stdout.toString()} ${child.stderr.toString()}`,
    );
  }
  return JSON.parse(readFileSync(resultPath, "utf8")) as ProbeResult;
}

/** A module path inside a distribution package's own `node_modules`. */
function isUnder(root: string, modulePath: string): boolean {
  return modulePath.startsWith(
    join(root, "node_modules").split("\\").join("/") + "/",
  );
}

describe("import side effects", () => {
  test("importing the root action entry point loads no SDK", () => {
    const result = runProbe({ imports: [ROOT_ENTRYPOINT], action: "none" });

    expect(result.importedModules).toEqual([ROOT_ENTRYPOINT]);
    expect(result.sdkModulesAfterImports).toEqual([]);
    expect(result.sdkModules).toEqual([]);
    expect(result.spawns).toBe(0);
  });

  test("importing the standalone base-action entry point loads no SDK", () => {
    const result = runProbe({
      imports: [BASE_ACTION_ENTRYPOINT],
      action: "none",
    });

    expect(result.sdkModulesAfterImports).toEqual([]);
    expect(result.sdkModules).toEqual([]);
    expect(result.spawns).toBe(0);
  });

  test("importing the runner and all three adapters loads no SDK", () => {
    const result = runProbe({ imports: AGENT_MODULES, action: "none" });

    expect(result.importedModules).toEqual(AGENT_MODULES);
    expect(result.sdkModulesAfterImports).toEqual([]);
    expect(result.sdkModules).toEqual([]);
    expect(result.spawns).toBe(0);
  });
});

describe("candidate refusals", () => {
  for (const backend of ["claude", "codex", "codebuddy"] as const) {
    test(`a ${backend} candidate run refuses before any SDK import or spawn`, () => {
      const result = runProbe({ action: `reject-${backend}` });

      expect(result.failure?.code).toBe("UNSUPPORTED_POLICY");
      expect(result.sdkModulesAfterImports).toEqual([]);
      expect(result.sdkModules).toEqual([]);
      expect(result.spawns).toBe(0);
    });
  }
});

describe("execution-time loading", () => {
  test("the legacy chain loads only its own SDK, from the trusted root", () => {
    const result = runProbe({
      action: "legacy-query",
      sdkRoot: REPOSITORY_ROOT,
    });

    expect(result.failure).toBeUndefined();
    // Nothing was loaded by the imports; the query value arrives when it runs.
    expect(result.sdkModulesAfterImports).toEqual([]);
    expect(result.queryType).toBe("function");
    expect(result.sdkModules).toHaveLength(1);

    const claudeModule = result.sdkModules[0]!;
    expect(claudeModule).toContain("/@anthropic-ai/claude-agent-sdk/");
    expect(claudeModule).not.toContain("/@openai/codex-sdk/");
    expect(claudeModule).not.toContain("/@tencent-ai/agent-sdk/");
    expect(isUnder(REPOSITORY_ROOT, claudeModule)).toBe(true);
    expect(result.spawns).toBe(0);
  });

  test("a root without the pinned dependency loads nothing and does not fall back", () => {
    // The worker's temp root holds no node_modules; an upward or global lookup
    // is exactly what must not happen.
    const emptyRoot = createTempDir("sdk-loading-empty-");
    mkdirSync(join(emptyRoot, "node_modules"), { recursive: true });

    const result = runProbe({
      action: "legacy-query-bad-root",
      badSdkRoot: emptyRoot,
    });

    expect(result.failure?.message).toBe(
      "The pinned Claude SDK is not installed at the dependency layout",
    );
    expect(result.sdkModules).toEqual([]);
    expect(result.spawns).toBe(0);
  });

  test.skipIf(
    !existsSync(join(BASE_ACTION_ROOT, "node_modules", "@anthropic-ai")),
  )("the standalone base-action root loads its own installed copy", () => {
    const result = runProbe({
      action: "legacy-query",
      sdkRoot: BASE_ACTION_ROOT,
    });

    expect(result.queryType).toBe("function");
    expect(result.sdkModules).toHaveLength(1);
    expect(isUnder(BASE_ACTION_ROOT, result.sdkModules[0]!)).toBe(true);
    expect(result.spawns).toBe(0);
  });
});

describe("installed module identity", () => {
  test("the loaded module is the path the registry resolved", () => {
    const expected = resolveSdkModule("claude", REPOSITORY_ROOT)
      .modulePath.split(sep)
      .join("/");

    const result = runProbe({
      action: "legacy-query",
      sdkRoot: REPOSITORY_ROOT,
    });

    expect(result.sdkModules).toEqual([expected]);
  });
});
