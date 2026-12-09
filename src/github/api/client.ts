import { getOctokit as getActionsOctokit } from "@actions/github";
import { graphql } from "@octokit/graphql";
import type { Octokit } from "@octokit/rest";
import { GITHUB_API_URL, GITHUB_GRAPHQL_URL } from "./config";

export type Octokits = {
  rest: Octokit;
  graphql: typeof graphql;
};

export interface CreateOctokitOptions {
  /**
   * Test-only fetch override. Production deliberately omits this so
   * `@actions/github` installs its proxy-aware undici dispatcher for the
   * egress-firewall runner.
   */
  readonly fetch?: typeof fetch;
  readonly getActionsOctokit?: typeof getActionsOctokit;
}

export function createOctokit(
  token: string,
  options: CreateOctokitOptions = {},
): Octokits {
  const createActionsOctokit = options.getActionsOctokit ?? getActionsOctokit;
  const actionsOctokit = createActionsOctokit(token, {
    baseUrl: GITHUB_API_URL,
    ...(options.fetch === undefined
      ? {}
      : { request: { fetch: options.fetch } }),
  });
  // @actions/github installs endpoint methods under `.rest`; callers use the
  // top-level Octokit surface, so expose the same methods here.
  Object.assign(actionsOctokit, actionsOctokit.rest);
  return {
    rest: actionsOctokit as unknown as Octokit,
    graphql: (actionsOctokit.graphql as unknown as typeof graphql).defaults({
      baseUrl: GITHUB_GRAPHQL_URL,
    }),
  };
}
