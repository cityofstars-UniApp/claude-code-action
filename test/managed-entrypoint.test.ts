import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectActionInputs } from "../base-action/src/action-inputs";
import {
  classifyPrAgentReviewPublicationFailure,
  hasManagedTrigger,
  hasRepositoryCredentials,
  run,
  selectedFlowId,
  selectedManagedBackend,
  selectedManagedPrContext,
  selectedPrMentionFlowId,
  type RunDependencies,
} from "../src/entrypoints/run";
import type { Octokits } from "../src/github/api/client";
import {
  createFlowDeadlineSignal,
  createFlowRunFailure,
} from "../src/flows/run-flow";
import { attachManagedAgentDiagnostics } from "../src/managed-agent";
import { createMockContext } from "./mockContext";
describe("managed-only entrypoint defaults", () => {
  test("uses codex when no backend is supplied", () => {
    expect(selectedManagedBackend({})).toBe("codex");
  });

  test("accepts exactly the three managed backends", () => {
    for (const backend of ["claude", "codex", "codebuddy"] as const) {
      expect(selectedManagedBackend({ INPUT_AGENT_BACKEND: backend })).toBe(
        backend,
      );
    }
    expect(() => selectedManagedBackend({ INPUT_AGENT_BACKEND: "cc" })).toThrow(
      "not routable",
    );
  });

  test("recognizes managed role credentials for private fork gating", () => {
    const context = createMockContext({
      isPR: true,
      entityNumber: 1,
      payload: { repository: { private: true } } as never,
    });
    expect(
      hasRepositoryCredentials(context, { CLAUDE_MAIN_API_KEY: "placeholder" }),
    ).toBe(true);
    expect(
      hasRepositoryCredentials(context, {
        CODEX_SUBAGENT_API_KEY: "placeholder",
      }),
    ).toBe(true);
    expect(
      hasRepositoryCredentials(context, { OTHER_KEY: "placeholder" }),
    ).toBe(false);
  });
});

test("classifies publication failures by typed status, not message text", () => {
  expect(
    classifyPrAgentReviewPublicationFailure({
      status: "invalid",
      message: 'Each finding must contain exactly "path", "line", and "body".',
    }),
  ).toMatchObject({
    status: "failure",
    phase: "result-validation",
    errorCode: "RESULT_VALIDATION_ERROR",
  });
  expect(
    classifyPrAgentReviewPublicationFailure({
      status: "stale",
      message: "The pull request changed.",
    }),
  ).toMatchObject({
    status: "stale",
    phase: "publish",
    errorCode: "PUBLICATION_ERROR",
  });
  expect(
    classifyPrAgentReviewPublicationFailure({
      status: "error",
      message: "The GitHub write failed.",
    }),
  ).toMatchObject({
    status: "failure",
    phase: "publish",
    errorCode: "PUBLICATION_ERROR",
  });
});

test("parses managed PR context without allowing it on ordinary tasks", () => {
  expect(selectedManagedPrContext({}, "review")).toBe("diff");
  expect(
    selectedManagedPrContext(
      { INPUT_MANAGED_PR_CONTEXT: "repository" },
      "mention",
    ),
  ).toBe("repository");
  expect(() =>
    selectedManagedPrContext(
      { INPUT_MANAGED_PR_CONTEXT: "repository" },
      undefined,
    ),
  ).toThrow("requires a managed PR mode");
  expect(() =>
    selectedManagedPrContext(
      { INPUT_MANAGED_PR_CONTEXT: "unsupported" },
      "review",
    ),
  ).toThrow("diff or repository");
});
test("selects only the registered declarative flow IDs", () => {
  expect(selectedFlowId({})).toBeUndefined();
  expect(selectedFlowId({ INPUT_FLOW_ID: "comment" })).toBe("comment");
  expect(selectedFlowId({ INPUT_FLOW_ID: "pr-review" })).toBe("pr-review");
  expect(selectedFlowId({ INPUT_FLOW_ID: "pr-review-multi" })).toBe(
    "pr-review-multi",
  );
  expect(() => selectedFlowId({ INPUT_FLOW_ID: "workflow" })).toThrow(
    "flow_id must be comment or pr-review or pr-review-multi",
  );
});
test("selects the PR mention flow from executable body cases", () => {
  expect(selectedPrMentionFlowId("@agent review-pr")).toBe("pr-review-multi");
  expect(selectedPrMentionFlowId("@agent /review-pr please review")).toBe(
    "pr-review-multi",
  );
  expect(selectedPrMentionFlowId("@agent REVIEW-PR")).toBe("pr-review-multi");
  expect(selectedPrMentionFlowId("@agent explain this pull request")).toBe(
    "comment",
  );
  expect(selectedPrMentionFlowId("ordinary review-pr discussion")).toBe(
    "comment",
  );
});
test("declarative flows use their own trigger paths", () => {
  const commentContext = createMockContext({
    eventName: "issue_comment",
    eventAction: "created",
    isPR: false,
    payload: {
      comment: {
        body: "@agent explain this",
        user: { id: 1, login: "test-actor" },
      },
      issue: { number: 1 },
      repository: { default_branch: "main" },
    } as never,
  });
  expect(hasManagedTrigger("comment", undefined, "tag", commentContext)).toBe(
    true,
  );
  const noTriggerContext = createMockContext({
    eventName: "issue_comment",
    eventAction: "created",
    isPR: false,
    payload: {
      comment: { body: "no trigger", user: { id: 1, login: "test-actor" } },
      issue: { number: 1 },
      repository: { default_branch: "main" },
    } as never,
  });
  expect(hasManagedTrigger("comment", undefined, "tag", noTriggerContext)).toBe(
    false,
  );

  const reviewContext = createMockContext({
    eventName: "pull_request",
    eventAction: "opened",
    isPR: true,
    entityNumber: 1,
    payload: {} as never,
  });
  expect(
    hasManagedTrigger("pr-review", undefined, "agent", reviewContext),
  ).toBe(true);
  expect(
    hasManagedTrigger("pr-review-multi", undefined, "agent", reviewContext),
  ).toBe(true);
});
test("collects flow_id from the composite Action environment", () => {
  expect(
    collectActionInputs({
      INPUT_FLOW_ID: "comment",
      INPUT_AGENT_BACKEND: "codex",
    }),
  ).toMatchObject({
    INPUT_FLOW_ID: "comment",
    INPUT_AGENT_BACKEND: "codex",
  });
});
test("run publishes symbol diagnostics when a flow fails before returning an outcome", async () => {
  const root = mkdtempSync(join(tmpdir(), "flow-diagnostics-run-"));
  const repository = join(root, "repository");
  const runnerTemp = join(root, "runner-temp");
  const directory = join(root, "agent-diagnostics");
  const summaryFile = join(directory, "summary.md");
  const nativeFile = join(directory, "native.jsonl");
  const hostLog = join(directory, "host.log");
  const outputFile = join(root, "github-output");
  const stepSummary = join(root, "step-summary");
  const previousExitCode = process.exitCode;
  const envNames = [
    "ALLOW_FORK_PRS",
    "DEFAULT_WORKFLOW_TOKEN",
    "GH_TOKEN",
    "GITHUB_OUTPUT",
    "GITHUB_STEP_SUMMARY",
    "GITHUB_TOKEN",
  ] as const;
  const previousEnv = Object.fromEntries(
    envNames.map((name) => [name, process.env[name]]),
  ) as Record<(typeof envNames)[number], string | undefined>;

  mkdirSync(repository);
  mkdirSync(runnerTemp);
  mkdirSync(directory);
  execFileSync("git", ["init", "-q"], { cwd: repository });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repository,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repository });
  writeFileSync(join(repository, "README.md"), "fixture\n");
  execFileSync("git", ["add", "."], { cwd: repository });
  execFileSync("git", ["commit", "-qm", "fixture"], { cwd: repository });
  writeFileSync(hostLog, "runner failed during prepare\n");
  writeFileSync(nativeFile, '{"type":"error"}\n');
  writeFileSync(summaryFile, "# Agent diagnostics\n\n- Status: failure\n");
  writeFileSync(outputFile, "");
  writeFileSync(stepSummary, "existing summary");
  const original = attachManagedAgentDiagnostics(new Error("runner failed"), {
    directory,
    summaryFile,
    nativeFile,
  });
  const octokit = {
    rest: {
      repos: {
        getCollaboratorPermissionLevel: async () => ({
          data: { permission: "write" },
        }),
      },
      users: {
        getByUsername: async () => ({ data: { type: "User" } }),
      },
    },
  } as unknown as Octokits;
  const flowDependencies: Pick<RunDependencies, "runFlow" | "runManagedAgent"> =
    process.platform === "win32"
      ? {
          runFlow: async () => {
            throw createFlowRunFailure(original, undefined);
          },
        }
      : {
          runManagedAgent: async () => {
            throw original;
          },
        };

  try {
    process.env.ALLOW_FORK_PRS = "false";
    process.env.DEFAULT_WORKFLOW_TOKEN = "test-token";
    process.env.GITHUB_OUTPUT = outputFile;
    process.env.GITHUB_STEP_SUMMARY = stepSummary;
    process.exitCode = undefined;

    await run({
      inputs: {
        INPUT_AGENT_BACKEND: "codex",
        INPUT_CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
        INPUT_CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
        INPUT_DIAGNOSTIC_MODE: "full",
        INPUT_FLOW_ID: "comment",
        RUNNER_TEMP: runnerTemp,
      },
      cwd: repository,
      context: {
        env: {
          GITHUB_RUN_ID: "1234567890",
          TRIGGER_PHRASE: "@agent",
        },
        eventName: "issue_comment",
        payload: {
          action: "created",
          comment: {
            body: "@agent explain this",
            user: { login: "test-actor" },
          },
          issue: { number: 1 },
          repository: { default_branch: "codex" },
        },
        repo: { owner: "test-owner", repo: "test-repo" },
        actor: "test-actor",
      },
      createOctokit: () => octokit,
      registerCancellation: () => () => {},
      ...flowDependencies,
    });

    const output = readFileSync(outputFile, "utf8");
    expect(output).toContain("diagnostic_dir<<");
    expect(output).toContain(directory);
    expect(output).toContain("native_execution_file<<");
    expect(output).toContain(nativeFile);
    const appendedSummary = readFileSync(stepSummary, "utf8");
    expect(appendedSummary).toContain(
      "existing summary\n# Agent diagnostics\n\n- Status: failure\n",
    );
    expect(appendedSummary).toContain("### Managed task delivery");
    expect(existsSync(hostLog)).toBe(true);
  } finally {
    process.exitCode = previousExitCode ?? 0;
    for (const name of envNames) {
      const value = previousEnv[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
test("flow deadline follows the parent signal and expires once", async () => {
  const parent = new AbortController();
  const linked = createFlowDeadlineSignal(parent.signal, 60);
  expect(linked.aborted).toBe(false);
  parent.abort();
  expect(linked.aborted).toBe(true);

  const expiring = createFlowDeadlineSignal(new AbortController().signal, 1);
  await new Promise<void>((resolve) => {
    expiring.addEventListener("abort", () => resolve(), { once: true });
  });
  expect(expiring.aborted).toBe(true);
});
