import { expect, test } from "bun:test";
import { createOctokit } from "../src/github/api/client";

test("production client uses @actions/github without overriding proxy transport", () => {
  let capturedToken: string | undefined;
  let capturedOptions: Record<string, unknown> | undefined;
  let graphqlDefaults: Record<string, unknown> | undefined;
  const graphqlClient = (() => Promise.resolve()) as unknown as {
    defaults(options: Record<string, unknown>): unknown;
  };
  graphqlClient.defaults = (options) => {
    graphqlDefaults = options;
    return graphqlClient;
  };
  const issues = { get: () => Promise.resolve() };
  const actionsOctokit = {
    graphql: graphqlClient,
    rest: { issues },
  };

  const result = createOctokit("test-token", {
    getActionsOctokit: ((token: string, options?: Record<string, unknown>) => {
      capturedToken = token;
      capturedOptions = options;
      return actionsOctokit;
    }) as never,
  });

  expect(capturedToken).toBe("test-token");
  expect(capturedOptions?.baseUrl).toBe("https://api.github.com");
  expect(capturedOptions?.request).toBeUndefined();
  expect(graphqlDefaults).toEqual({ baseUrl: "https://api.github.com" });
  expect(result.rest).toBe(actionsOctokit as never);
  expect(result.rest.issues).toBe(issues as never);
});
