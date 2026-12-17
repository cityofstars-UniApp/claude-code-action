import type { WorkflowEntrypointResult } from "../../src/flows/workflow-production-runtime";
import type { PromptProvenance } from "./fake-prompt";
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
  readonly events?: readonly unknown[];
  readonly provenance?: readonly PromptProvenance[];
  readonly outputs?: Readonly<Record<string, string>>;
  readonly maxParallelNodes?: number;
}): LocalAssertionResult {
  const failures: string[] = [];
  for (const [name, expected] of Object.entries(
    input.scenario.expect.outputs ?? {},
  )) {
    if (input.outputs?.[name] !== expected) {
      failures.push(`GitHub output ${name} did not match the scenario`);
    }
  }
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
  const expectedResume = input.scenario.expect.resume;
  if (expectedResume !== undefined) {
    const { nodeId, promptId } = expectedResume;
    const node = input.result?.run.nodes.find(
      (entry) => entry.nodeId === nodeId,
    );
    const turns = input.provenance?.filter((entry) => entry.nodeId === nodeId);
    if (
      node?.attempts.length !== 1 ||
      node.attempts[0]?.resumeCount !== 1 ||
      turns?.length !== 2 ||
      turns[0]?.turn !== "initial" ||
      turns[1]?.turn !== "resume"
    ) {
      failures.push(
        `node ${nodeId} did not run exactly two turns in the same attempt`,
      );
    }
    if (
      turns?.[1]?.resumePromptId !== promptId ||
      turns[1].matchesResumeResource !== true
    ) {
      failures.push(
        `node ${nodeId} did not use the registered correction prompt ${promptId}`,
      );
    }
  }
  if (input.scenario.expect.toolFailureCount !== undefined) {
    const events = input.events ?? [];
    if (events.length === 0) {
      failures.push("tool event evidence is missing");
    } else {
      const actualToolFailures = countToolFailures(events);
      if (actualToolFailures !== input.scenario.expect.toolFailureCount) {
        failures.push(
          `tool failure count expected ${input.scenario.expect.toolFailureCount}, received ${actualToolFailures}`,
        );
      }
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
  if (input.maxParallelNodes !== undefined) {
    const run = input.result?.run;
    if (run?.maxParallelNodes !== input.maxParallelNodes) {
      failures.push(
        `max parallel nodes expected ${input.maxParallelNodes}, received ${run?.maxParallelNodes ?? "missing"}`,
      );
    }
    if (run?.serial !== (input.maxParallelNodes === 1)) {
      failures.push(
        `serial expected ${input.maxParallelNodes === 1}, received ${run?.serial ?? "missing"}`,
      );
    }
  }
  const parallelism = input.scenario.expect.parallelism;
  if (
    parallelism !== undefined &&
    (input.result?.run.maxParallelNodes ?? 0) >=
      parallelism.minimumMaxParallelNodes
  ) {
    for (const [leftId, rightId] of parallelism.overlappingNodeIds ?? []) {
      const left = attemptInterval(input.result, leftId);
      const right = attemptInterval(input.result, rightId);
      if (left === null || right === null) {
        failures.push(
          `parallel overlap evidence is missing for ${leftId} and ${rightId}`,
        );
      } else if (left.start >= right.end || right.start >= left.end) {
        failures.push(
          `nodes ${leftId} and ${rightId} did not overlap: ${left.start}-${left.end}, ${right.start}-${right.end}`,
        );
      }
    }
    for (const [nodeId, dependencyIds] of Object.entries(
      parallelism.startsAfter ?? {},
    )) {
      const node = input.result?.run.nodes.find(
        (candidate) => candidate.nodeId === nodeId,
      );
      const nodeStartedAt =
        node?.startedAt === null || node?.startedAt === undefined
          ? null
          : Date.parse(node.startedAt);
      if (nodeStartedAt === null) {
        failures.push(`join evidence is missing for ${nodeId}`);
        continue;
      }
      for (const dependencyId of dependencyIds) {
        const dependencyFinishedAt = attemptInterval(
          input.result,
          dependencyId,
        )?.end;
        if (
          dependencyFinishedAt === undefined ||
          nodeStartedAt < dependencyFinishedAt
        ) {
          failures.push(
            `node ${nodeId} started before dependency ${dependencyId} finished`,
          );
        }
      }
    }
  }
  return Object.freeze({
    ok: failures.length === 0,
    failures: Object.freeze(failures),
  });
}

function attemptInterval(
  result: WorkflowEntrypointResult | null,
  nodeId: string,
): { readonly start: number; readonly end: number } | null {
  const node = result?.run.nodes.find(
    (candidate) => candidate.nodeId === nodeId,
  );
  const attempt = node?.attempts.at(-1);
  if (attempt?.finishedAt === null || attempt?.finishedAt === undefined)
    return null;
  const start = Date.parse(attempt.startedAt);
  const end = Date.parse(attempt.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    return null;
  return { start, end };
}

function countToolFailures(events: readonly unknown[]): number {
  let count = 0;
  for (const event of events) {
    if (!isRecord(event) || event.kind !== "tool.finished") continue;
    if (isRecord(event.data) && event.data.status === "failure") count += 1;
  }
  return count;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
