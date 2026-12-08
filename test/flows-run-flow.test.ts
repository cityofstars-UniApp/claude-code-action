import { afterEach, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { compileFlow, type ExecutionPlan } from "../src/flows/compiler";
import { runFlow } from "../src/flows/run-flow";
import { parseRepositorySettings } from "../src/flows/settings";
import type { runManagedAgent } from "../src/managed-agent";
import { createMockContext } from "./mockContext";

const repositoryRoot = resolve(import.meta.dir, "..");
const tempRoots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "flow-fail-closed-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function commentPlan(): Promise<ExecutionPlan> {
  return compileFlow({
    root: repositoryRoot,
    flowId: "comment",
    settings: parseRepositorySettings({
      INPUT_AGENT_BACKEND: "codex",
      INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
      INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
    }),
  });
}

function fakePublicationOctokit(counters: { writes: number }): Octokit {
  return {
    pulls: {
      get: async () => {
        throw new Error("GitHub fetch must not run");
      },
      createReplyForReviewComment: async () => {
        counters.writes += 1;
      },
    },
    issues: {
      createComment: async () => {
        counters.writes += 1;
      },
    },
  } as unknown as Octokit;
}

test.each([
  [
    "missing publisher plan",
    (plan: ExecutionPlan) => {
      delete (plan as { publish?: ExecutionPlan["publish"] }).publish;
    },
  ],
  [
    "optional Result MCP capability",
    (plan: ExecutionPlan) => {
      (plan.publish.capabilities as { resultMcp: string }).resultMcp =
        "optional";
    },
  ],
] as const)(
  "%s fails before model and GitHub writes",
  async (_name, mutate) => {
    const plan = structuredClone(await commentPlan());
    mutate(plan);
    const counters = { writes: 0 };
    let managedCalls = 0;

    await expect(
      runFlow({
        root: repositoryRoot,
        flowId: "comment",
        settings: parseRepositorySettings({
          INPUT_AGENT_BACKEND: "codex",
          INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
          INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
        }),
        inputs: {},
        context: createMockContext(),
        octokit: fakePublicationOctokit(counters),
        githubToken: "fixture-token",
        cwd: repositoryRoot,
        tempRoot: tempRoot(),
        signal: new AbortController().signal,
        compilePlan: async () => plan,
        runManaged: (async () => {
          managedCalls += 1;
          throw new Error("managed execution must not run");
        }) as typeof runManagedAgent,
      }),
    ).rejects.toThrow();

    expect(managedCalls).toBe(0);
    expect(counters.writes).toBe(0);
  },
);

test("worktree plans fail before GitHub fetch or model execution", async () => {
  const plan = structuredClone(await commentPlan());
  (plan as { scope: ExecutionPlan["scope"] }).scope = [
    {
      scope: "worktree",
      sourcePath: "scopes/worktree",
      mountPath: "/agent/workspace",
      writable: true,
    },
  ];
  (plan as { readOnly: boolean }).readOnly = false;
  const counters = { writes: 0 };
  let managedCalls = 0;
  let githubCalls = 0;
  const octokit = new Proxy(fakePublicationOctokit(counters), {
    get(target, property, receiver) {
      githubCalls += 1;
      return Reflect.get(target, property, receiver);
    },
  });

  await expect(
    runFlow({
      root: repositoryRoot,
      flowId: "comment",
      settings: parseRepositorySettings({
        INPUT_AGENT_BACKEND: "codex",
        INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
        INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      }),
      inputs: {},
      context: createMockContext(),
      octokit,
      githubToken: "fixture-token",
      cwd: repositoryRoot,
      tempRoot: tempRoot(),
      signal: new AbortController().signal,
      compilePlan: async () => plan,
      runManaged: (async () => {
        managedCalls += 1;
        throw new Error("managed execution must not run");
      }) as typeof runManagedAgent,
    }),
  ).rejects.toThrow("Code-changing flows are not enabled in v1");

  expect(managedCalls).toBe(0);
  expect(githubCalls).toBe(0);
  expect(counters.writes).toBe(0);
});
