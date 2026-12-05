import { describe, expect, test } from "bun:test";
import {
  hasRepositoryCredentials,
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
