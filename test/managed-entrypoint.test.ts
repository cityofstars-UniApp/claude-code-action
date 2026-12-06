import { describe, expect, test } from "bun:test";
import {
  classifyPrAgentReviewPublicationFailure,
  hasRepositoryCredentials,
  selectedFlowId,
  selectedManagedBackend,
  selectedManagedPrContext,
} from "../src/entrypoints/run";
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
  expect(() => selectedFlowId({ INPUT_FLOW_ID: "workflow" })).toThrow(
    "flow_id must be comment or pr-review",
  );
});
