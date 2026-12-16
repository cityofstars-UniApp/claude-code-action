import * as core from "@actions/core";
import { createOctokit } from "../github/api/client";
import {
  isEntityContext,
  isIssueCommentEvent,
  parseGitHubContext,
} from "../github/context";
import { setupGitHubToken } from "../github/token";
import {
  authorizeIssueImplementation,
  implementationVerb,
  IssueImplementationAuthorizationError,
} from "../flows/issue-implementation-authorization";

async function authorize(): Promise<void> {
  core.setOutput("run", "false");
  const context = parseGitHubContext();
  if (
    !isEntityContext(context) ||
    !isIssueCommentEvent(context) ||
    implementationVerb(context.payload.comment.body) !==
      process.env.IMPLEMENTATION_FLOW
  )
    return;
  const { grant } = await authorizeIssueImplementation({
    context,
    octokit: createOctokit(setupGitHubToken()).rest,
    writePolicy: process.env.INPUT_WRITE_POLICY,
    baseBranch: process.env.INPUT_BASE_BRANCH,
    signal: AbortSignal.timeout(30_000),
  });
  core.setOutput("grant", JSON.stringify(grant));
  core.setOutput("run", "true");
}

if (import.meta.main) {
  try {
    await authorize();
  } catch (error) {
    core.setFailed(
      error instanceof IssueImplementationAuthorizationError
        ? `${error.code}: ${error.message}`
        : "Issue implementation authorization failed.",
    );
  }
}
