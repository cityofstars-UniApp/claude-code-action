import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  TagPolicyRejectionError,
  assertTagPolicySupportedForBackend,
  createTagPolicyIntent,
  prepareTagMode,
} from "../../src/modes/tag";
import { mockIssueCommentContext } from "../mockContext";
import * as actor from "../../src/github/validation/actor";
import * as createInitial from "../../src/github/operations/comments/create-initial";
import * as fetcher from "../../src/github/data/fetcher";
import * as branch from "../../src/github/operations/branch";
import * as createPrompt from "../../src/create-prompt";
import * as mcp from "../../src/mcp/install-mcp-server";
import * as gitConfig from "../../src/github/operations/git-config";
import * as sessionGuard from "../../src/github/operations/session-guard";

describe("tag policy intent", () => {
  test("describes requirements without Claude tool names", () => {
    const intent = createTagPolicyIntent({
      useSshSigning: false,
      useApiCommitSigning: false,
      userMcpToolNames: ["mcp__github_inline_comment__create_inline_comment"],
    });

    expect(intent.mode).toBe("tag");
    expect(intent.profile).toBe("workspace-write");
    expect(intent.fileEdits).toBe("workspace-only");
    expect(intent.commitSigning).toBe("none");
    expect(intent.gitOperations).toEqual(["add", "commit", "push", "rm"]);
    expect(intent.capabilities).toContain("workspace-confined-edits");
    expect(intent.capabilities).toContain("command-deny-rules");
    expect(intent.capabilities).toContain("mcp-server:github_inline_comment");
    expect(intent.requestedMcpServerIds).toContain("github_inline_comment");

    const serialized = JSON.stringify(intent);
    for (const claudeOnly of [
      "Bash(",
      '"Glob"',
      '"Grep"',
      '"Write"',
      '"MultiEdit"',
      "mcp__",
    ]) {
      expect(serialized).not.toContain(claudeOnly);
    }
  });

  test("records signing and file-ops requirements for API commits", () => {
    const intent = createTagPolicyIntent({
      useSshSigning: false,
      useApiCommitSigning: true,
    });
    expect(intent.commitSigning).toBe("api");
    expect(intent.capabilities).toContain("api-commit-signing");
    expect(intent.capabilities).toContain("mcp-server:github_file_ops");
    expect(intent.gitOperations).toEqual([]);
  });

  test("records SSH signing separately from git wrappers", () => {
    const intent = createTagPolicyIntent({
      useSshSigning: true,
      useApiCommitSigning: false,
    });
    expect(intent.commitSigning).toBe("ssh");
    expect(intent.capabilities).toContain("ssh-commit-signing");
    expect(intent.capabilities).toContain("git-wrapper-operations");
  });

  test("Claude keeps the existing controls", () => {
    const intent = createTagPolicyIntent({
      useSshSigning: false,
      useApiCommitSigning: false,
    });
    expect(() =>
      assertTagPolicySupportedForBackend("claude", intent),
    ).not.toThrow();
  });

  test.each(["codex", "codebuddy"] as const)(
    "rejects the closed candidate %s before any model call",
    (backend) => {
      const intent = createTagPolicyIntent({
        useSshSigning: false,
        useApiCommitSigning: false,
      });
      let error: unknown;
      try {
        assertTagPolicySupportedForBackend(backend, intent);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TagPolicyRejectionError);
      expect((error as TagPolicyRejectionError).code).toBe(
        "CANDIDATE_BACKEND_DISABLED",
      );
    },
  );

  test.each(["codex", "codebuddy"] as const)(
    "still rejects %s when a caller claims candidates are enabled",
    (backend) => {
      const intent = createTagPolicyIntent({
        useSshSigning: false,
        useApiCommitSigning: false,
      });
      let error: unknown;
      try {
        assertTagPolicySupportedForBackend(backend, intent, {
          candidateBackendsEnabled: true,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TagPolicyRejectionError);
      const rejection = error as TagPolicyRejectionError;
      expect(rejection.code).toBe("UNVERIFIED_CAPABILITY");
      // It names what cannot be expressed instead of weakening the sandbox.
      expect(rejection.missingCapabilities).toContain(
        "workspace-confined-edits",
      );
    },
  );
});

describe("prepareTagMode backend gate and buffer wiring", () => {
  let spies: Array<{ mockRestore: () => void }>;
  let prepareMcpConfigSpy: any;

  beforeEach(() => {
    prepareMcpConfigSpy = spyOn(mcp, "prepareMcpConfig").mockImplementation(
      async () => "{}",
    );
    spies = [
      prepareMcpConfigSpy,
      spyOn(actor, "checkHumanActor").mockImplementation(async () => {}),
      spyOn(createInitial, "createInitialComment").mockImplementation(
        async () => ({ id: 42 }) as any,
      ),
      spyOn(fetcher, "fetchGitHubData").mockImplementation(
        async () => ({}) as any,
      ),
      spyOn(branch, "setupBranch").mockImplementation(
        async () =>
          ({
            baseBranch: "main",
            claudeBranch: "claude/test",
            currentBranch: "claude/test",
          }) as any,
      ),
      spyOn(createPrompt, "createPrompt").mockImplementation(async () => {}),
      spyOn(gitConfig, "configureGitAuth").mockImplementation(async () => {}),
      spyOn(sessionGuard, "pinPushBranch").mockImplementation(() => {}),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  test("rejects a candidate backend before creating a comment or branch", async () => {
    await expect(
      prepareTagMode({
        context: { ...mockIssueCommentContext },
        octokit: {} as any,
        githubToken: "test-token",
        skipLfsDownloads: false,
        agentBackend: "codex",
      }),
    ).rejects.toThrow(TagPolicyRejectionError);

    expect(actor.checkHumanActor).not.toHaveBeenCalled();
    expect(createInitial.createInitialComment).not.toHaveBeenCalled();
    expect(branch.setupBranch).not.toHaveBeenCalled();
    expect(prepareMcpConfigSpy).not.toHaveBeenCalled();
  });

  test("passes an explicit run-scoped buffer path to the MCP config", async () => {
    const runBufferPath = "/runner/agent-runs/run-1/inline-comments.jsonl";

    const result = await prepareTagMode({
      context: { ...mockIssueCommentContext },
      octokit: {} as any,
      githubToken: "test-token",
      skipLfsDownloads: false,
      inlineCommentBufferPath: runBufferPath,
    });

    expect(prepareMcpConfigSpy).toHaveBeenCalledTimes(1);
    expect(prepareMcpConfigSpy.mock.calls[0][0].inlineCommentBufferPath).toBe(
      runBufferPath,
    );
    expect(result.policyIntent.mode).toBe("tag");
    // Legacy Claude args are still produced for the existing Claude path.
    expect(result.claudeArgs).toContain("--allowedTools");
  });
});
