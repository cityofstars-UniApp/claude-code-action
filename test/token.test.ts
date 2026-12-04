import { describe, expect, test } from "bun:test";
import { setupGitHubToken } from "../src/github/token";

describe("setupGitHubToken", () => {
  test("uses the built-in job token, never a caller override", () => {
    expect(
      setupGitHubToken({
        DEFAULT_WORKFLOW_TOKEN: "job-token",
        OVERRIDE_GITHUB_TOKEN: "old-override",
        GITHUB_TOKEN: "other-token",
      }),
    ).toBe("job-token");
  });

  test.each([undefined, "", "  "])(
    "fails without a job token (%p)",
    (value) => {
      expect(() =>
        setupGitHubToken({
          DEFAULT_WORKFLOW_TOKEN: value,
          OVERRIDE_GITHUB_TOKEN: "old-override",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc",
        }),
      ).toThrow("Missing GitHub Actions job token");
    },
  );
});
