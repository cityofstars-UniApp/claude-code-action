import { expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Octokit } from "@octokit/rest";
import type { ParsedGitHubContext } from "../src/github/context";
import { createInitialComment } from "../src/github/operations/comments/create-initial";
import { stickyCommentMarker } from "../src/github/operations/comments/sticky-comment";
import { updateClaudeComment } from "../src/github/operations/comments/update-claude-comment";

const context = {
  eventName: "pull_request",
  inputs: { useStickyComment: true },
  entityNumber: 1,
  runId: "2",
  repository: { owner: "o", repo: "r" },
} as ParsedGitHubContext;

const workflow = "o/r/.github/workflows/review.yml@refs/heads/codex";

test.each(["reuse", "create", "no workflow ref"])(
  "sticky tracking comment: %s",
  async (scenario) => {
    const dir = mkdtempSync(join(tmpdir(), "sticky-comment-"));
    const originalOutput = process.env.GITHUB_OUTPUT;
    const originalWorkflow = process.env.GITHUB_WORKFLOW_REF;
    try {
      process.env.GITHUB_OUTPUT = join(dir, "output");
      process.env.GITHUB_WORKFLOW_REF =
        scenario === "no workflow ref" ? "" : workflow;
      const marker = stickyCommentMarker(context, workflow)!;
      const other = stickyCommentMarker(
        context,
        workflow.replace("review", "other"),
      )!;
      const comments = [
        { id: 1, user: { login: "claude[bot]", type: "Bot" }, body: marker },
        {
          id: 2,
          user: { login: "github-actions[bot]", type: "Bot" },
          body: other,
        },
        {
          id: 3,
          user: { login: "github-actions[bot]", type: "Bot" },
          body: "Another automation",
        },
        { id: 4, user: { login: "maintainer", type: "User" }, body: marker },
        ...(scenario === "reuse"
          ? [
              {
                id: 5,
                user: { login: "github-actions[bot]", type: "Bot" },
                body: `${marker}\n\nOld status`,
              },
            ]
          : []),
      ];
      const paginate = mock(async () => comments);
      const createComment = mock(async (_params: { body: string }) => ({
        data: { id: 6 },
      }));
      const updateComment = mock(
        async (params: { comment_id: number; body: string }) => ({
          data: { id: params.comment_id },
        }),
      );
      const octokit = {
        paginate,
        rest: {
          issues: { listComments: mock(), createComment, updateComment },
        },
      } as unknown as Octokit;
      await createInitialComment(octokit, context);

      expect(paginate).toHaveBeenCalledTimes(
        scenario === "no workflow ref" ? 0 : 1,
      );
      if (scenario === "reuse") {
        expect(createComment).not.toHaveBeenCalled();
        expect(updateComment).toHaveBeenCalledTimes(1);
        expect(updateComment.mock.calls[0]?.[0].comment_id).toBe(5);
        expect(updateComment.mock.calls[0]?.[0].body).toStartWith(marker);
        await updateClaudeComment(octokit, {
          owner: "o",
          repo: "r",
          commentId: 5,
          body: `${other}\n\nFinished`,
          stickyMarker: marker,
          isPullRequestReviewComment: false,
        });
        expect(updateComment.mock.calls[1]?.[0].body).toBe(
          `${marker}\n\nFinished`,
        );
      } else {
        expect(updateComment).not.toHaveBeenCalled();
        expect(createComment).toHaveBeenCalledTimes(1);
        expect(createComment.mock.calls[0]?.[0].body.startsWith(marker)).toBe(
          scenario === "create",
        );
      }
    } finally {
      if (originalOutput === undefined) delete process.env.GITHUB_OUTPUT;
      else process.env.GITHUB_OUTPUT = originalOutput;
      if (originalWorkflow === undefined)
        delete process.env.GITHUB_WORKFLOW_REF;
      else process.env.GITHUB_WORKFLOW_REF = originalWorkflow;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
