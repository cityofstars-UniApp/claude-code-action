import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentRunOutcome } from "../base-action/src/contracts";
import {
  agentOutcomeCommentDetails,
  updateCommentLink,
  type UpdateCommentLinkParams,
} from "../src/entrypoints/update-comment-link";
import * as updateClaudeCommentModule from "../src/github/operations/comments/update-claude-comment";
import { createMockContext } from "./mockContext";

function makeOutcome(
  overrides: Partial<AgentRunOutcome> = {},
): AgentRunOutcome {
  return {
    schemaVersion: 1,
    runId: "run-1",
    backend: "codex",
    status: "success",
    conclusion: "success",
    phase: "finalize",
    durationMs: 90_000,
    artifacts: {},
    ...overrides,
  };
}

describe("agentOutcomeCommentDetails", () => {
  test("uses the outcome status and duration", () => {
    expect(agentOutcomeCommentDetails(makeOutcome())).toEqual({
      actionFailed: false,
      executionDetails: { duration_ms: 90_000 },
    });
  });

  test("keeps an unknown cost absent instead of zero", () => {
    const details = agentOutcomeCommentDetails(makeOutcome());
    expect("total_cost_usd" in details.executionDetails).toBe(false);
  });

  test("keeps a known zero cost", () => {
    const details = agentOutcomeCommentDetails(makeOutcome(), 0);
    expect(details.executionDetails.total_cost_usd).toBe(0);
  });

  test("rejects a negative or non-finite cost", () => {
    expect(() => agentOutcomeCommentDetails(makeOutcome(), -1)).toThrow();
    expect(() =>
      agentOutcomeCommentDetails(makeOutcome(), Number.NaN),
    ).toThrow();
  });

  test("maps a failed outcome to a failing comment with its error code", () => {
    const details = agentOutcomeCommentDetails(
      makeOutcome({
        status: "timed_out",
        conclusion: "failure",
        error: { code: "TIMEOUT", message: "Agent run timed out" },
      }),
    );
    expect(details.actionFailed).toBe(true);
    expect(details.errorDetails).toBe("TIMEOUT: Agent run timed out");
  });
});

describe("updateCommentLink with a normalized outcome", () => {
  let spies: { mockRestore: () => void }[];
  let postedBody: string | undefined;
  let dir: string;

  const context = createMockContext({
    eventName: "issue_comment",
    isPR: false,
    entityNumber: 5,
    actor: "test-actor",
  });

  const octokit = {
    rest: {
      issues: {
        getComment: async () => ({
          data: { body: "Claude Code is working…" },
        }),
      },
      pulls: {
        getReviewComment: async () => {
          throw new Error("not a review comment");
        },
        get: async () => ({ data: {} }),
      },
      repos: {
        compareCommitsWithBasehead: async () => ({
          data: { total_commits: 0, files: [] },
        }),
      },
    },
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "update-comment-link-"));
    postedBody = undefined;
    spies = [
      spyOn(
        updateClaudeCommentModule,
        "updateClaudeComment",
      ).mockImplementation((async (_octokit: unknown, params: any) => {
        postedBody = params.body;
        return { id: 1 };
      }) as any),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
    ];
  });

  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (overrides: Partial<UpdateCommentLinkParams> = {}) =>
    updateCommentLink({
      commentId: 1,
      githubToken: "token",
      baseBranch: "main",
      triggerUsername: "test-actor",
      context,
      octokit: octokit as any,
      claudeSuccess: false,
      prepareSuccess: true,
      useCommitSigning: false,
      ...overrides,
    });

  test("uses the outcome's success and duration", async () => {
    await run({ agentOutcome: makeOutcome(), claudeSuccess: false });

    expect(postedBody).toContain(
      "**Claude finished @test-actor's task in 1m 30s**",
    );
  });

  test("uses the outcome's failure instead of the legacy success flag", async () => {
    await run({
      agentOutcome: makeOutcome({
        status: "failure",
        conclusion: "failure",
        durationMs: 5_000,
        error: { code: "BACKEND_ERROR", message: "Backend execution failed" },
      }),
      claudeSuccess: true,
    });

    expect(postedBody).toContain("**Claude encountered an error after 5s**");
    expect(postedBody).toContain("BACKEND_ERROR: Backend execution failed");
  });

  test("does not read the legacy execution array when an outcome is given", async () => {
    const outputFile = join(dir, "execution.json");
    writeFileSync(
      outputFile,
      JSON.stringify([
        { type: "result", total_cost_usd: 9.99, duration_ms: 1_000 },
      ]),
    );

    await run({ agentOutcome: makeOutcome(), outputFile });

    expect(postedBody).toContain("in 1m 30s");
    expect(postedBody).not.toContain("in 1s");
  });

  test("never posts the outcome's finalText", async () => {
    await run({
      agentOutcome: makeOutcome({ finalText: "SHOULD NOT BE PUBLISHED" }),
    });

    expect(postedBody).not.toContain("SHOULD NOT BE PUBLISHED");
  });

  test("keeps the legacy execution-array behavior without an outcome", async () => {
    const outputFile = join(dir, "execution.json");
    writeFileSync(
      outputFile,
      JSON.stringify([
        { type: "result", total_cost_usd: 1, duration_ms: 5_000 },
      ]),
    );

    await run({ outputFile, claudeSuccess: true });

    expect(postedBody).toContain(
      "**Claude finished @test-actor's task in 5s**",
    );
  });

  test("keeps a prepare failure ahead of the outcome", async () => {
    await run({
      agentOutcome: makeOutcome(),
      prepareSuccess: false,
      prepareError: "prepare broke",
    });

    expect(postedBody).toContain("**Claude encountered an error**");
    expect(postedBody).toContain("prepare broke");
  });

  test("rejects a malformed outcome instead of rendering it", async () => {
    await expect(
      run({
        agentOutcome: {
          schemaVersion: 1,
          runId: "run-1",
        } as unknown as AgentRunOutcome,
      }),
    ).rejects.toThrow();
  });
});
