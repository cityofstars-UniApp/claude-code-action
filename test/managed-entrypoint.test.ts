import { describe, expect, test } from "bun:test";
import {
  hasRepositoryCredentials,
  selectedManagedBackend,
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
