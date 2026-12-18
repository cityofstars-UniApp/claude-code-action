#!/usr/bin/env bun

import * as core from "@actions/core";

import { createOctokit } from "../src/github/api/client";
import {
  isPullRequestCiSuccessContext,
  isWorkflowRunEvent,
  parseGitHubContext,
} from "../src/github/context";
import { computeGitHubPrReviewConcurrencyKey } from "../src/flows/github-pr-review-publisher";
import { deriveWorkflowTrigger } from "../src/flows/trigger-context";
import {
  configuredCiWorkflow,
  resolveWorkflowRunReviewContext,
  type WorkflowRunReviewSkipped,
} from "../src/github/workflow-run-review";

function output(name: string, value: string): void {
  core.setOutput(name, value);
}

async function writeSkipSummary(
  resolution: WorkflowRunReviewSkipped,
): Promise<void> {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  await core.summary
    .addHeading("Automatic PR review skipped", 2)
    .addRaw(
      [
        `- Reason: \`${resolution.reason}\``,
        `- CI run: \`${resolution.workflowRunId}\` attempt \`${resolution.workflowRunAttempt}\``,
        `- CI conclusion: \`${resolution.conclusion ?? "unknown"}\``,
        `- Tested head: \`${resolution.testedHeadSha ?? "unknown"}\``,
        `- Current head: \`${resolution.currentHeadSha ?? "unknown"}\``,
        `- Pull request: \`${resolution.pullRequestNumber ?? "unknown"}\``,
        "",
      ].join("\n"),
    )
    .write();
}

async function main(): Promise<void> {
  const context = parseGitHubContext();
  if (!isWorkflowRunEvent(context)) {
    throw new Error("resolve-ci-success-review requires workflow_run context");
  }
  const token = process.env.GITHUB_TOKEN?.trim();
  if (!token) throw new Error("GITHUB_TOKEN is required");
  const octokit = createOctokit(token);
  const resolution = await resolveWorkflowRunReviewContext({
    context,
    octokit: octokit.rest,
    workflow: configuredCiWorkflow(process.env),
  });
  if (resolution.status === "skipped") {
    output("run", "false");
    output("skip_reason", resolution.reason);
    await writeSkipSummary(resolution);
    return;
  }

  const resolved = resolution.context;
  const trigger = deriveWorkflowTrigger(resolved);
  if (
    !isPullRequestCiSuccessContext(resolved) ||
    trigger?.kind !== "pull-request-ci-success"
  ) {
    throw new Error("resolved workflow_run context has no opening CI metadata");
  }
  const payload = resolved.payload;
  const headSha = payload.ci.testedHeadSha;
  const prNumber = resolution.context.entityNumber;
  const concurrencyKey = computeGitHubPrReviewConcurrencyKey({
    repositoryFullName: resolution.context.repository.full_name,
    pullRequestNumber: prNumber,
    trigger: {
      kind: "opened",
      identity: trigger.identity,
    },
    headSha,
  });
  output("run", "true");
  output("pr_number", String(prNumber));
  output("head_sha", headSha);
  output("ci_run_id", String(payload.ci.workflowRunId));
  output("ci_run_attempt", String(payload.ci.workflowRunAttempt));
  output("concurrency_key", concurrencyKey);
}

main().catch((error: unknown) => {
  core.setFailed(
    error instanceof Error ? error.message : "CI review resolution failed",
  );
});
