import { describe, expect, test } from "bun:test";
import {
  classifyPrAgentReviewPublicationFailure,
  hasManagedTrigger,
  hasRepositoryCredentials,
  selectedFlowId,
  selectedManagedBackend,
  selectedManagedPrContext,
} from "../src/entrypoints/run";
import { collectActionInputs } from "../base-action/src/action-inputs";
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
  expect(() => selectedFlowId({ INPUT_FLOW_ID: "workflow" })).toThrow(
    "flow_id must be comment or pr-review",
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
test("preserves diagnostics on flow failures before an outcome exists", () => {
  const error = attachManagedAgentDiagnostics(new Error("runner failed"), {
    directory: "/tmp/diagnostics",
    summaryFile: "/tmp/diagnostics/summary.md",
  });
  const failure = createFlowRunFailure(error, undefined);
  expect(failure.diagnostics).toEqual({
    directory: "/tmp/diagnostics",
    summaryFile: "/tmp/diagnostics/summary.md",
  });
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
