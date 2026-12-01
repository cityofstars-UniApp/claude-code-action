#!/usr/bin/env bun

import * as core from "@actions/core";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { isAbsolute, join } from "path";

import type {
  AgentBackend,
  AgentRunOutcome,
  AgentRunRequest,
  RunAgent,
  RunAgentOptions,
  TrustedHostContext,
} from "../src/contracts";
import {
  createTrustedHostContext,
  isTrustedHostContext,
} from "../src/contracts";
import {
  isRegistryBackendQualified,
  runAction,
  type ActionDependencies,
} from "../src/index";
import { createAgentRunner } from "../src/run-agent";

/* --------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------ */

const roots: string[] = [];
let configCounter = 0;

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function writeAgentConfig(root: string): string {
  configCounter++;
  const path = join(root, `agent-config-${configCounter}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      policy: { profile: "workspace-write" },
    }),
  );
  return path;
}

function makeHost(root: string): TrustedHostContext {
  return createTrustedHostContext({
    target: process.platform === "win32" ? "windows-local" : "linux-remote",
    approvedWorkspaceRoots: [root],
    approvedTempRoots: [root],
    requiredControls: [],
    enforcedNativeDenyRules: {},
    protectedMcpServerIds: [],
    trustedConfigPaths: [],
    toolEnvGrants: [],
    verifiedExternalControls: [],
  });
}

function makeOutcome(
  overrides: Partial<AgentRunOutcome> = {},
): AgentRunOutcome {
  return {
    schemaVersion: 1,
    runId: "run-1",
    backend: "codex",
    status: "success",
    conclusion: "success",
    phase: "execute",
    durationMs: 1,
    artifacts: {},
    ...overrides,
  };
}

interface CapturedIo {
  readonly outputs: Record<string, unknown>;
  readonly failures: string[];
  restore(): void;
}

function captureIo(): CapturedIo {
  const outputs: Record<string, unknown> = {};
  const failures: string[] = [];
  const setOutput = spyOn(core, "setOutput").mockImplementation(
    (name: string, value: unknown) => {
      outputs[name] = value;
    },
  );
  const setFailed = spyOn(core, "setFailed").mockImplementation(
    (message: string | Error) => {
      failures.push(String(message));
    },
  );
  return {
    outputs,
    failures,
    restore() {
      setOutput.mockRestore();
      setFailed.mockRestore();
    },
  };
}

function agentInputs(
  root: string,
  overrides: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  return {
    INPUT_AGENT_BACKEND: "codex",
    INPUT_PROMPT: "hello agent",
    INPUT_AGENT_CONFIG: writeAgentConfig(root),
    ...overrides,
  };
}

const qualified: NonNullable<ActionDependencies["isBackendQualified"]> = () =>
  true;

describe("entrypoint with the real runner", () => {
  for (const status of ["success", "failure", "timed_out"] as const) {
    test(`publishes only the current ${status} run after cleanup`, async () => {
      const root = makeRoot("index-real-runner-");
      const io = captureIo();
      const stale = join(root, "claude-execution-output.json");
      writeFileSync(stale, '[{"stale":true}]');
      let cleaned = false;
      let observedPrompt = "";
      const backend: AgentBackend = {
        id: "codex",
        prepare: async (request, context) => {
          observedPrompt = readFileSync(request.prompt.requestFile, "utf8");
          context.registerCleanup(
            () => {
              cleaned = true;
            },
            { critical: true, timeoutMs: 1000 },
          );
          return {
            descriptor: {
              id: "codex",
              version: "offline-fixture",
              platform: process.platform === "win32" ? "win32" : "linux",
              architecture: process.arch,
              capabilities: new Set(),
            },
            execute: async (emit) => {
              await emit({
                kind: "session.started",
                data: { session: { backend: "codex", id: "current-session" } },
              });
              if (status === "timed_out") {
                await new Promise<void>((resolve) =>
                  context.signal.addEventListener("abort", () => resolve(), {
                    once: true,
                  }),
                );
              }
              return status === "failure"
                ? {
                    status: "failure",
                    error: {
                      code: "BACKEND_ERROR",
                      message: "Offline failure",
                    },
                  }
                : { status: "success", finalText: "done" };
            },
          };
        },
      };
      const runner = createAgentRunner({
        backend,
        artifactRoot: join(root, "runs"),
        privateStorage: "host-verified",
      });
      try {
        await runAction({
          cwd: root,
          host: makeHost(root),
          isBackendQualified: qualified,
          inputs: agentInputs(root),
          runAgent: (request, options) =>
            runner(
              {
                ...request,
                ...(status === "timed_out" && { timeoutSeconds: 1 }),
              },
              options,
            ),
        });
      } finally {
        io.restore();
      }
      if (status === "success") {
        const current = JSON.parse(
          readFileSync(String(io.outputs.result_file), "utf8"),
        );
        expect(current.error).toBeUndefined();
      }
      expect(cleaned).toBe(true);
      expect(observedPrompt).toBe("hello agent");
      expect(io.outputs.run_status).toBe(status);
      expect(io.failures.length).toBe(status === "success" ? 0 : 1);
      expect(io.outputs.execution_file).not.toBe(stale);
      const result = JSON.parse(
        readFileSync(String(io.outputs.result_file), "utf8"),
      );
      expect(result.status).toBe(status);
      expect(result.session.id).toBe("current-session");
      expect(
        existsSync(join(String(io.outputs.result_file), "..", "prompt.txt")),
      ).toBe(false);
      const events = readFileSync(String(io.outputs.events_file), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        events.filter((event) => event.kind === "run.finished"),
      ).toHaveLength(1);
      expect(readFileSync(stale, "utf8")).toBe('[{"stale":true}]');
    });
  }
});

/* --------------------------------------------------------------------------
 * Legacy Claude default path
 * ------------------------------------------------------------------------ */

describe("legacy Claude default path", () => {
  test("keeps setup order and publishes the original four outputs", async () => {
    const root = makeRoot("index-legacy-");
    const calls: string[] = [];
    const io = captureIo();
    let promptInput: unknown;
    let selectedModel: string | undefined;

    try {
      await runAction({
        cwd: root,
        inputs: {
          INPUT_PROMPT: "legacy prompt",
          ANTHROPIC_MODEL: "claude-env-model",
        },
        setupWorkloadIdentity: async () => {
          calls.push("workload-identity");
          return {
            tokenFile: join(root, "identity-token"),
            stop: () => calls.push("workload-identity-stop"),
          };
        },
        legacy: {
          onCancel: () => {
            calls.push("on-cancel");
          },
          validateEnvironmentVariables: () => {
            calls.push("validate");
          },
          setupClaudeCodeSettings: async () => {
            calls.push("settings");
          },
          installPlugins: async () => {
            calls.push("plugins");
          },
          preparePrompt: async (input) => {
            calls.push("prepare-prompt");
            promptInput = input;
            return { type: "inline", path: join(root, "prompt.txt") };
          },
          runClaude: async (_promptPath, options) => {
            calls.push("run-claude");
            selectedModel = options.model;
            return {
              conclusion: "success",
              executionFile: join(root, "execution.json"),
              sessionId: "session-1",
              structuredOutput: '{"ok":true}',
            };
          },
        },
      });
    } finally {
      io.restore();
    }

    expect(calls).toEqual([
      "on-cancel",
      "workload-identity",
      "validate",
      "settings",
      "plugins",
      "prepare-prompt",
      "run-claude",
      "workload-identity-stop",
    ]);
    expect(promptInput).toEqual({
      prompt: "legacy prompt",
      promptFile: "",
    });
    // The legacy path keeps reading the model from ANTHROPIC_MODEL.
    expect(selectedModel).toBe("claude-env-model");
    expect(io.outputs).toEqual({
      conclusion: "success",
      execution_file: join(root, "execution.json"),
      session_id: "session-1",
      structured_output: '{"ok":true}',
    });
    expect(io.failures).toEqual([]);
  });

  test("reports failure without exiting or inventing outputs", async () => {
    const root = makeRoot("index-legacy-failure-");
    const io = captureIo();
    let stopped = 0;

    try {
      await runAction({
        cwd: root,
        inputs: { INPUT_PROMPT: "legacy prompt" },
        setupWorkloadIdentity: async () => ({
          tokenFile: join(root, "identity-token"),
          stop: () => {
            stopped++;
          },
        }),
        legacy: {
          onCancel: () => {},
          validateEnvironmentVariables: () => {},
          setupClaudeCodeSettings: async () => {},
          installPlugins: async () => {},
          preparePrompt: async () => ({
            type: "inline",
            path: join(root, "prompt.txt"),
          }),
          runClaude: async () => {
            throw new Error("legacy boom");
          },
        },
      });
    } finally {
      io.restore();
    }

    // Reaching this point proves the catch did not process.exit().
    expect(io.failures).toHaveLength(1);
    expect(io.failures[0]).toContain("legacy boom");
    expect(io.outputs.conclusion).toBe("failure");
    expect("execution_file" in io.outputs).toBe(false);
    expect(stopped).toBe(1);
  });
});

/* --------------------------------------------------------------------------
 * Agent contract preflight refusals
 * ------------------------------------------------------------------------ */

describe("agent contract refusals", () => {
  test("without a trusted host it refuses before creating or writing anything", async () => {
    const root = makeRoot("index-agent-nohost-");
    const config = writeAgentConfig(root);
    const before = readdirSync(root).sort();
    const io = captureIo();
    let runnerCalls = 0;

    try {
      await runAction({
        cwd: root,
        inputs: {
          INPUT_AGENT_BACKEND: "codex",
          INPUT_PROMPT: "hello agent",
          INPUT_AGENT_CONFIG: config,
        },
        runAgent: async () => {
          runnerCalls++;
          return makeOutcome();
        },
      });
    } finally {
      io.restore();
    }

    expect(runnerCalls).toBe(0);
    expect(io.failures).toHaveLength(1);
    expect(io.failures[0]).toContain("trusted host context");
    expect(io.outputs.conclusion).toBe("failure");
    expect(readdirSync(root).sort()).toEqual(before);
  });

  test("a candidate backend stays closed in the production registry", async () => {
    const root = makeRoot("index-agent-candidate-");
    const io = captureIo();
    let runnerCalls = 0;

    try {
      await runAction({
        cwd: root,
        host: makeHost(root),
        inputs: agentInputs(root),
        runAgent: async () => {
          runnerCalls++;
          return makeOutcome();
        },
      });
    } finally {
      io.restore();
    }

    expect(runnerCalls).toBe(0);
    expect(io.failures[0]).toContain("No verified codex implementation");
    // Nothing was created for a refused run.
    expect(
      readdirSync(root).filter((name) => name.startsWith("claude-action-run-")),
    ).toEqual([]);
  });

  test("registry qualification is closed for every candidate", () => {
    for (const backend of ["claude", "codex", "codebuddy"] as const) {
      for (const profile of [
        "read-only",
        "workspace-write",
        "external-sandbox",
      ] as const) {
        expect(isRegistryBackendQualified(backend, profile)).toBe(false);
      }
    }
  });

  test("the unimplemented legacy-claude projection is refused explicitly", async () => {
    const root = makeRoot("index-agent-legacy-projection-");
    const io = captureIo();
    let runnerCalls = 0;

    try {
      await runAction({
        cwd: root,
        host: makeHost(root),
        inputs: agentInputs(root, {
          INPUT_AGENT_BACKEND: "claude",
          INPUT_MODEL: "claude-model",
        }),
        isBackendQualified: qualified,
        runAgent: async () => {
          runnerCalls++;
          return makeOutcome({ backend: "claude" });
        },
      });
    } finally {
      io.restore();
    }

    expect(runnerCalls).toBe(0);
    expect(io.failures[0]).toContain(
      "legacy-claude projection is not implemented",
    );
    expect(
      readdirSync(root).filter((name) => name.startsWith("claude-action-run-")),
    ).toEqual([]);
  });
});

/* --------------------------------------------------------------------------
 * Agent contract runs
 * ------------------------------------------------------------------------ */

describe("agent contract outcomes", () => {
  test("passes the inline prompt in memory and publishes outputs", async () => {
    const root = makeRoot("index-agent-success-");
    const host = makeHost(root);
    const io = captureIo();
    const seen: {
      request?: AgentRunRequest;
      options?: RunAgentOptions;
      promptPath?: string;
    } = {};

    try {
      await runAction({
        cwd: root,
        host,
        inputs: agentInputs(root, { INPUT_PROMPT: "hello agent" }),
        isBackendQualified: qualified,
        // The agent contract must not reuse the legacy Claude setup.
        setupWorkloadIdentity: async () => {
          throw new Error("legacy setup must not run for the agent contract");
        },
        runAgent: async (request, options) => {
          seen.request = request;
          seen.options = options;
          seen.promptPath = request.prompt.requestFile;
          return makeOutcome({
            session: { backend: "codex", id: "thread-1" },
            structuredOutput: false,
            artifacts: {
              resultFile: join(root, "result.json"),
              eventsFile: join(root, "events.jsonl"),
              nativeFile: join(root, "native.jsonl"),
            },
          });
        },
      });
    } finally {
      io.restore();
    }

    // The text is handed over in memory; the runner owns the private file.
    expect(seen.options?.inlinePrompt).toBe("hello agent");
    expect(isAbsolute(seen.promptPath!)).toBe(true);
    // The entry point never creates the candidate prompt file or directory.
    expect(existsSync(seen.promptPath!)).toBe(false);
    expect(
      readdirSync(root).filter((name) => name.startsWith("claude-action-run-")),
    ).toEqual([]);
    expect(seen.request?.backend).toBe("codex");
    expect(seen.request?.executionFormat).toBe("normalized-v1");
    expect(isTrustedHostContext(seen.options?.host)).toBe(true);
    expect(io.outputs).toEqual({
      conclusion: "success",
      backend: "codex",
      run_status: "success",
      result_file: join(root, "result.json"),
      execution_file: join(root, "result.json"),
      events_file: join(root, "events.jsonl"),
      native_execution_file: join(root, "native.jsonl"),
      session_id: "thread-1",
      structured_output: "false",
    });
    expect(io.failures).toEqual([]);
  });

  test("non-success outcomes publish outputs and set the step failed", async () => {
    const root = makeRoot("index-agent-failure-");
    const io = captureIo();

    try {
      await runAction({
        cwd: root,
        host: makeHost(root),
        inputs: agentInputs(root),
        isBackendQualified: qualified,
        runAgent: async () =>
          makeOutcome({
            status: "failure",
            conclusion: "failure",
            error: {
              code: "BACKEND_ERROR",
              message: "Backend execution failed",
            },
            artifacts: {
              resultFile: join(root, "result.json"),
              eventsFile: join(root, "events.jsonl"),
            },
          }),
      });
    } finally {
      io.restore();
    }

    expect(io.outputs.conclusion).toBe("failure");
    expect(io.outputs.run_status).toBe("failure");
    expect(io.outputs.result_file).toBe(join(root, "result.json"));
    expect(io.outputs.events_file).toBe(join(root, "events.jsonl"));
    expect("structured_output" in io.outputs).toBe(false);
    expect("native_execution_file" in io.outputs).toBe(false);
    expect(io.failures).toHaveLength(1);
    expect(io.failures[0]).toContain("Agent run failure: BACKEND_ERROR");
  });

  test("cancellation is bridged before the runner starts and reported as failure", async () => {
    const root = makeRoot("index-agent-cancel-");
    const io = captureIo();
    const registration = { registered: 0, disposed: 0, started: 0 };
    let seenInlinePrompt: string | undefined;

    try {
      await runAction({
        cwd: root,
        host: makeHost(root),
        inputs: agentInputs(root),
        isBackendQualified: qualified,
        registerCancellation: ({ controller }) => {
          registration.registered++;
          // The bridge subscribes before the runner is invoked, so aborting
          // here must still reach the run.
          controller.abort();
          return () => {
            registration.disposed++;
          };
        },
        runAgent: (_request, options) => {
          registration.started++;
          seenInlinePrompt = options.inlinePrompt;
          return new Promise<AgentRunOutcome>((resolve) => {
            const finish = () =>
              resolve(
                makeOutcome({
                  status: "cancelled",
                  conclusion: "failure",
                  error: {
                    code: "CANCELLED",
                    message: "Agent run was cancelled",
                  },
                }),
              );
            if (options.signal?.aborted) {
              finish();
              return;
            }
            options.signal?.addEventListener("abort", finish, { once: true });
          });
        },
      });
    } finally {
      io.restore();
    }

    expect(registration.registered).toBe(1);
    expect(registration.disposed).toBeGreaterThanOrEqual(1);
    expect(registration.started).toBe(1);
    expect(seenInlinePrompt).toBe("hello agent");
    expect(io.outputs.run_status).toBe("cancelled");
    expect(io.outputs.conclusion).toBe("failure");
    expect(io.failures).toHaveLength(1);
    expect(io.failures[0]).toContain("Agent run cancelled: CANCELLED");
  });

  test("false, 0 and null structured outputs survive by presence", async () => {
    const root = makeRoot("index-agent-falsy-");
    const host = makeHost(root);

    for (const value of [false, 0, null] as const) {
      const io = captureIo();
      try {
        await runAction({
          cwd: root,
          host,
          inputs: agentInputs(root),
          isBackendQualified: qualified,
          runAgent: async () => makeOutcome({ structuredOutput: value }),
        });
      } finally {
        io.restore();
      }
      expect(io.outputs.structured_output).toBe(JSON.stringify(value));
    }
  });

  test("a schema validation failure never publishes structured output", async () => {
    const root = makeRoot("index-agent-schema-");
    const io = captureIo();

    try {
      await runAction({
        cwd: root,
        host: makeHost(root),
        inputs: agentInputs(root),
        isBackendQualified: qualified,
        runAgent: async () =>
          makeOutcome({
            status: "failure",
            conclusion: "failure",
            structuredOutput: { answer: 42 },
            error: {
              code: "SCHEMA_VALIDATION_ERROR",
              message: "Structured output failed schema validation",
            },
          }),
      });
    } finally {
      io.restore();
    }

    expect("structured_output" in io.outputs).toBe(false);
    expect(io.failures).toHaveLength(1);
  });

  test("a prompt_file is used as-is and never removed", async () => {
    const root = makeRoot("index-agent-prompt-file-");
    const promptFile = join(root, "user-prompt.txt");
    writeFileSync(promptFile, "from a file");
    const io = captureIo();
    let seenText: string | undefined;
    let seenInlinePrompt: string | undefined;

    try {
      await runAction({
        cwd: root,
        host: makeHost(root),
        inputs: agentInputs(root, {
          INPUT_PROMPT: "",
          INPUT_PROMPT_FILE: promptFile,
        }),
        isBackendQualified: qualified,
        runAgent: async (request, options) => {
          seenInlinePrompt = options.inlinePrompt;
          seenText = readFileSync(request.prompt.requestFile, "utf8");
          return makeOutcome();
        },
      });
    } finally {
      io.restore();
    }

    expect(seenText).toBe("from a file");
    expect(seenInlinePrompt).toBeUndefined();
    expect(existsSync(promptFile)).toBe(true);
    expect(existsSync(join(root, "result.json"))).toBe(false);
  });

  test("a runner failure is reported and leaves no run-owned prompt behind", async () => {
    const root = makeRoot("index-agent-runner-throws-");
    const io = captureIo();
    const runner: RunAgent = async () => {
      throw new Error("runner exploded");
    };

    try {
      await runAction({
        cwd: root,
        host: makeHost(root),
        inputs: agentInputs(root),
        isBackendQualified: qualified,
        runAgent: runner,
      });
    } finally {
      io.restore();
    }

    expect(io.failures).toHaveLength(1);
    // Unknown errors are not echoed into the log.
    expect(io.failures[0]).not.toContain("runner exploded");
    // The entry point creates no prompt file or run directory itself.
    expect(
      readdirSync(root).filter((name) => name.startsWith("claude-action-run-")),
    ).toEqual([]);
  });

  test("a qualification override is refused without an injected runner", async () => {
    const root = makeRoot("index-agent-override-");
    const io = captureIo();

    try {
      await runAction({
        cwd: root,
        host: makeHost(root),
        inputs: agentInputs(root),
        // Without a fake runner this boolean would qualify the production
        // runner and bypass the candidate registry.
        isBackendQualified: qualified,
      });
    } finally {
      io.restore();
    }

    expect(io.failures).toHaveLength(1);
    expect(io.failures[0]).toContain(
      "isBackendQualified requires an injected runAgent dependency",
    );
    expect(io.outputs.conclusion).toBe("failure");
    expect(
      readdirSync(root).filter((name) => name.startsWith("claude-action-run-")),
    ).toEqual([]);
  });
});
