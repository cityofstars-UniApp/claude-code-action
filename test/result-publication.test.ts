import { expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PrAgentReviewSnapshot } from "../src/github/pr-agent-review";

import {
  FLOW_RESULT_PUBLICATION_REGISTRATIONS,
  ResultPublicationResolutionError,
  createResultPublicationResolver,
  resolveResultPublicationPlan,
  type ResultPublicationPlanReference,
  validateResultPublicationCatalog,
} from "../src/flows/result-publication";
import type { FlowId } from "../src/flows/schema";
import { createMockContext } from "./mockContext";

const comment = FLOW_RESULT_PUBLICATION_REGISTRATIONS.find((registration) =>
  registration.flowIds.includes("comment"),
)!;
const review = FLOW_RESULT_PUBLICATION_REGISTRATIONS.find((registration) =>
  registration.flowIds.includes("pr-review"),
)!;
const REPOSITORY = {
  id: 101,
  full_name: "test-owner/test-repo",
  name: "test-repo",
  owner: { login: "test-owner" },
};

function reviewSnapshot(headSha = "head-sha"): PrAgentReviewSnapshot {
  return {
    version: 1,
    kind: "review",
    contextMode: "repository",
    repository: { id: 101, fullName: "test-owner/test-repo" },
    headRepository: { id: 101, fullName: "test-owner/test-repo" },
    number: 7,
    baseSha: "base-sha",
    headSha: "head-sha",
    expectedChangedFiles: 1,
    mentionThreadCommentId: null,
    prompt: "Review this pull request.",
    diff: "diff",
    diffBytes: 4,
    files: [],
    lineRanges: { "src/app.ts": [{ start: 1, end: 3 }] },
    ...(headSha === "head-sha" ? {} : { headSha }),
  };
}

function reviewOctokit(options: {
  readonly currentHeadSha?: string;
  readonly writes: unknown[];
}): Octokit {
  return {
    pulls: {
      get: async () => ({
        data: {
          number: 7,
          state: "open",
          merged: false,
          title: "Review",
          body: "",
          changed_files: 1,
          base: { sha: "base-sha", repo: REPOSITORY },
          head: {
            sha: options.currentHeadSha ?? "head-sha",
            repo: REPOSITORY,
          },
        },
      }),
      createReview: async (params: unknown) => {
        options.writes.push(params);
      },
    },
  } as unknown as Octokit;
}

function planFor(
  registration: typeof comment,
  overrides: Partial<ResultPublicationPlanReference> = {},
): ResultPublicationPlanReference {
  return {
    flowId: registration.flowIds[0]!,
    output: registration.output,
    publish: registration.publisher,
    ...overrides,
  };
}

test("resolves comment and PR review pairs from plan IDs and capabilities", () => {
  expect(resolveResultPublicationPlan(planFor(comment)).publishId).toBe(
    "github-reply",
  );
  expect(resolveResultPublicationPlan(planFor(review)).publishId).toBe(
    "github-pr-review",
  );
});

test("catalog integrity rejects duplicate pairs and uncovered flows", () => {
  expect(() => validateResultPublicationCatalog([comment, comment])).toThrow(
    /Duplicate result publication pair/,
  );
  expect(() => validateResultPublicationCatalog([comment])).toThrow(
    /Output contract pr-review-report@1 has no result publication registration/,
  );
  expect(() => validateResultPublicationCatalog()).not.toThrow();
});

test("catalog integrity checks closed IDs in both directions", () => {
  const orphanOutput = {
    ...comment,
    outputId: "orphan@1" as never,
    output: { ...comment.output, id: "orphan@1" as never },
    publisher: {
      ...comment.publisher,
      acceptedContract: "orphan@1" as never,
    },
  };
  const orphanPublisher = {
    ...comment,
    publishId: "orphan-publisher" as never,
    publisher: {
      ...comment.publisher,
      id: "orphan-publisher" as never,
    },
  };
  const missingPublisher = {
    ...review,
    publishId: "github-reply" as const,
    publisher: { ...review.publisher, id: "github-reply" as const },
  };

  expect(() =>
    validateResultPublicationCatalog([orphanOutput, review]),
  ).toThrow(/Unknown output contract registration: orphan@1/);
  expect(() =>
    validateResultPublicationCatalog([comment, orphanPublisher]),
  ).toThrow(/Unknown publisher registration: orphan-publisher/);
  expect(() =>
    validateResultPublicationCatalog([comment, missingPublisher]),
  ).toThrow(
    /Publisher github-pr-review has no result publication registration/,
  );
});

test("catalog integrity rejects a publisher that accepts another contract", () => {
  const incompatible = {
    ...review,
    publisher: {
      ...review.publisher,
      acceptedContract: "comment-reply@1" as const,
    },
  };

  expect(() =>
    validateResultPublicationCatalog([comment, incompatible]),
  ).toThrow(
    /Publisher github-pr-review accepts comment-reply@1, not pr-review-report@1/,
  );
});

test("rejects unknown contracts, unknown publishers, and incompatible pairs", () => {
  const unknownContract = planFor(comment, {
    output: { ...comment.output, id: "unknown@1" as never },
  });
  const unknownPublisher = planFor(comment, {
    publish: { ...comment.publisher, id: "unknown" as never },
  });
  const incompatible = planFor(comment, {
    output: review.output,
    publish: review.publisher,
  });

  expect(() => resolveResultPublicationPlan(unknownContract)).toThrow(
    ResultPublicationResolutionError,
  );
  expect(() => resolveResultPublicationPlan(unknownPublisher)).toThrow(
    ResultPublicationResolutionError,
  );
  expect(() => resolveResultPublicationPlan(incompatible)).toThrow(
    ResultPublicationResolutionError,
  );
});

test("rejects plans that weaken or alter registration capabilities", () => {
  const weakened = planFor(comment, {
    publish: {
      ...comment.publisher,
      capabilities: {
        ...comment.publisher.capabilities,
        resultMcp: "optional" as never,
      },
    },
  });
  const alteredDescriptor = planFor(comment, {
    output: {
      ...comment.output,
      description: "different descriptor",
    },
  });

  expect(() => resolveResultPublicationPlan(weakened)).toThrow(
    "Plan publisher github-reply does not match its registration",
  );
  expect(() => resolveResultPublicationPlan(alteredDescriptor)).toThrow(
    "Plan output comment-reply@1 does not match its registration",
  );
});

test("rejects a finalized result from a different contract before publication", async () => {
  await expect(
    comment.publish({
      octokit: {} as Octokit,
      context: createMockContext(),
      finalized: {
        contractId: "pr-review-report@1",
        entries: [],
        value: { reply: { kind: "reply", body: "wrong contract" } },
      },
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("does not match comment-reply@1");
});

test("a synthetic third flow uses the same closed resolver without run-flow dispatch", () => {
  const syntheticRegistration = {
    ...comment,
    flowIds: ["synthetic" as FlowId],
  };
  const resolve = createResultPublicationResolver([syntheticRegistration]);
  const resolved = resolve({
    flowId: "synthetic" as FlowId,
    output: syntheticRegistration.output,
    publish: syntheticRegistration.publisher,
  });

  expect(resolved.publishId).toBe("github-reply");
  expect(resolved.outputId).toBe("comment-reply@1");
});

test("runFlow has no comment or PR-review publication branch", () => {
  const source = readFileSync(
    resolve(import.meta.dir, "../src/flows/run-flow.ts"),
    "utf8",
  );

  expect(source).not.toMatch(/plan\.flowId\s*===\s*["']comment["']/);
  expect(source).not.toMatch(/plan\.flowId\s*===\s*["']pr-review["']/);
});

test("comment managed typed result finalizes and publishes once", async () => {
  const draft = comment.createDraft({});
  draft.submitResult({
    requestId: "comment-1",
    item: { kind: "reply", body: "A validated reply." },
  });
  const finalized = await draft.finalize();
  const writes: unknown[] = [];
  const octokit = {
    issues: {
      createComment: async (params: unknown) => {
        writes.push(params);
      },
    },
  } as unknown as Octokit;

  const outcome = await comment.publish({
    octokit,
    context: createMockContext(),
    finalized,
    signal: new AbortController().signal,
  });

  expect(finalized.contractId).toBe("comment-reply@1");
  expect(outcome.status).toBe("published");
  expect(writes).toHaveLength(1);
});

test("comment stale publication performs zero writes and returns skipped-stale", async () => {
  const draft = comment.createDraft({});
  draft.submitResult({
    requestId: "comment-stale",
    item: { kind: "reply", body: "Do not publish stale data." },
  });
  const finalized = await draft.finalize();
  const writes: unknown[] = [];

  const outcome = await comment.publish({
    octokit: reviewOctokit({ currentHeadSha: "moved-head", writes }),
    context: createMockContext(),
    finalized,
    sourceSnapshot: reviewSnapshot(),
    signal: new AbortController().signal,
  });

  expect(outcome.status).toBe("skipped-stale");
  expect(writes).toHaveLength(0);
});

test("PR review managed typed result finalizes and publishes once", async () => {
  const snapshot = reviewSnapshot();
  const draft = review.createDraft({ reviewSnapshot: snapshot });
  draft.submitResult({
    requestId: "summary",
    item: { kind: "summary", body: "One issue." },
  });
  draft.submitResult({
    requestId: "finding",
    item: {
      kind: "finding",
      path: "src/app.ts",
      line: 2,
      body: "Fix this.",
    },
  });
  const finalized = await draft.finalize();
  const writes: unknown[] = [];

  const outcome = await review.publish({
    octokit: reviewOctokit({ writes }),
    context: createMockContext(),
    finalized,
    reviewSnapshot: snapshot,
    signal: new AbortController().signal,
  });

  expect(finalized.contractId).toBe("pr-review-report@1");
  expect(outcome.status).toBe("published");
  expect(writes).toHaveLength(1);
});

test("PR review draft rejects an invalid diff anchor before finalization", () => {
  const snapshot = reviewSnapshot();
  const draft = review.createDraft({ reviewSnapshot: snapshot });

  expect(() =>
    draft.submitResult({
      requestId: "invalid-finding",
      item: {
        kind: "finding",
        path: "src/app.ts",
        line: 4,
        body: "Repair this anchor.",
      },
    }),
  ).toThrow("The review finding is not valid.");
});

test("PR review stale publication performs zero writes and returns skipped-stale", async () => {
  const snapshot = reviewSnapshot();
  const draft = review.createDraft({ reviewSnapshot: snapshot });
  draft.submitResult({
    requestId: "summary",
    item: { kind: "summary", body: "One issue." },
  });
  const finalized = await draft.finalize();
  const writes: unknown[] = [];

  const outcome = await review.publish({
    octokit: reviewOctokit({ currentHeadSha: "moved-head", writes }),
    context: createMockContext(),
    finalized,
    reviewSnapshot: snapshot,
    signal: new AbortController().signal,
  });

  expect(outcome.status).toBe("skipped-stale");
  expect(writes).toHaveLength(0);
});
