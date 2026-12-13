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
    input.scenario.expect.failureCode !== undefined &&
    input.result?.run.failure?.code !== input.scenario.expect.failureCode
  ) {
    failures.push(
      `failure code expected ${input.scenario.expect.failureCode}, received ${input.result?.run.failure?.code ?? "missing"}`,
    );
  }
  for (const [nodeId, expectedStatus] of Object.entries(
    input.scenario.expect.nodeStatuses ?? {},
  )) {
    const node = input.result?.run.nodes.find(
      (entry) => entry.nodeId === nodeId,
    );
    const actualStatus = node?.status ?? "missing";
    if (actualStatus !== expectedStatus) {
      failures.push(
        `node ${nodeId} status expected ${expectedStatus}, received ${actualStatus}`,
      );
    }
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
