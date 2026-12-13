import type { WorkflowEntrypointResult } from "../../src/flows/workflow-production-runtime";
import type { FakeOctokit } from "./fake-octokit";
import type { LocalScenario } from "./scenario";

export interface LocalAssertionResult {
  readonly ok: boolean;
  readonly failures: readonly string[];
}

export function assertLocalScenario(input: {
  readonly scenario: LocalScenario;
  readonly result: WorkflowEntrypointResult | null;
  readonly fakeGitHub: FakeOctokit;
}): LocalAssertionResult {
  const failures: string[] = [];
  const actualRunStatus = input.result?.run.status ?? "failed";
  if (actualRunStatus !== input.scenario.expect.runStatus) {
    failures.push(
      `run status expected ${input.scenario.expect.runStatus}, received ${actualRunStatus}`,
    );
  }
  const expectedPublication = input.scenario.expect.publicationStatus;
  if (
    expectedPublication !== undefined &&
    input.result?.publicationStatus !== expectedPublication
  ) {
    failures.push(
      `publication expected ${expectedPublication}, received ${input.result?.publicationStatus ?? "missing"}`,
    );
  }
  if (
    input.scenario.expect.reviewCount !== undefined &&
    input.fakeGitHub.reviews.length !== input.scenario.expect.reviewCount
  ) {
    failures.push(
      `review count expected ${input.scenario.expect.reviewCount}, received ${input.fakeGitHub.reviews.length}`,
    );
  }
  if (
    input.scenario.expect.commentCount !== undefined &&
    input.fakeGitHub.comments.length !== input.scenario.expect.commentCount
  ) {
    failures.push(
      `comment count expected ${input.scenario.expect.commentCount}, received ${input.fakeGitHub.comments.length}`,
    );
  }
  return Object.freeze({
    ok: failures.length === 0,
    failures: Object.freeze(failures),
  });
}
