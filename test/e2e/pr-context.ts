import type { PullRequestEvent } from "@octokit/webhooks-types";

import { mockPullRequestOpenedContext } from "../mockContext";

export function createLocalPullRequestOpenedContext() {
  const context = structuredClone(mockPullRequestOpenedContext);
  const pullRequest = (context.payload as PullRequestEvent)
    .pull_request as unknown as Record<string, unknown>;
  const repository = {
    id: 1,
    name: "test-repo",
    full_name: "test-owner/test-repo",
    owner: { login: "test-owner" },
  };
  pullRequest.head = {
    repo: repository,
    sha: "a".repeat(40),
    ref: "feature/local-e2e",
  };
  pullRequest.base = {
    repo: repository,
    sha: "b".repeat(40),
    ref: "codex",
  };
  return context;
}
