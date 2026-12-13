import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { run } from "../../src/entrypoints/run";
import type { WorkflowEntrypointResult } from "../../src/flows/workflow-production-runtime";
import { runWorkflowEntrypoint } from "../../src/flows/workflow-production-runtime";
import { loadTriggeredWorkflow } from "../../src/flows/trigger-router";
import { parseRepositorySettings } from "../../src/flows/settings";
import { createFakeOctokit } from "./fake-octokit";
import {
  createFakeRunManaged,
  validateFakePromptDirectory,
} from "./fake-prompt";
import { assertLocalScenario } from "./assertions";
import { prepareLocalSnapshot } from "./snapshot-fixture";
import { loadLocalScenario } from "./scenario";
import { writeJson, writeJsonLines } from "./recording";

export interface LocalRunResult {
  readonly reportPath: string;
  readonly ok: boolean;
  readonly workflowResult: WorkflowEntrypointResult | null;
  readonly failures: readonly string[];
}

export async function runLocalScenario(input: {
  readonly root: string;
  readonly flow: string;
  readonly case: string;
  readonly keep: boolean;
}): Promise<LocalRunResult> {
  const scenario = await loadLocalScenario(input);
  const settings = parseRepositorySettings({
    INPUT_AGENT_BACKEND: "fake",
    INPUT_MODEL: "fake/local",
    INPUT_DIAGNOSTIC_MODE: "full",
    INPUT_TIMEOUT_SECONDS: "7200",
  });
  const routed = await loadTriggeredWorkflow({
    root: input.root,
    context: scenario.context,
    settings,
  });
  if (routed === null)
    throw new Error("Local scenario did not route to a flow");
  const promptFiles = await validateFakePromptDirectory({
    root: input.root,
    scenario,
    plan: routed.plan,
  });
  const runRoot = join(
    input.root,
    ".artifacts",
    "local-e2e",
    `${scenario.flow}-${scenario.case}-${Date.now()}`,
  );
  const tempRoot = join(runRoot, "temp");
  const diagnosticsRoot = join(runRoot, "diagnostics");
  const provenanceRoot = join(runRoot, "fake-backend", "prompt-provenance");
  await mkdir(tempRoot, { recursive: true, mode: 0o700 });
  await mkdir(diagnosticsRoot, { recursive: true, mode: 0o700 });
  const fake = createFakeOctokit({
    repositoryFullName: scenario.context.repository.full_name,
    pullRequestNumber: scenario.context.entityNumber,
    ...(scenario.github ?? {}),
    changedFiles: scenario.reviewFiles?.map((file) => ({
      filename: file.path,
      status: file.status,
      ...(file.patch === null || file.patch === undefined
        ? {}
        : { patch: file.patch }),
    })),
  });
  const runManaged = createFakeRunManaged({
    scenario,
    plan: routed.plan,
    promptFiles,
    provenanceRoot,
  });
  let workflowResult: WorkflowEntrypointResult | null = null;
  const outputFile = join(runRoot, "github-output.txt");
  const summaryFile = join(runRoot, "github-step-summary.md");
  await writeFile(outputFile, "", { mode: 0o600 });
  await writeFile(summaryFile, "", { mode: 0o600 });
  const previousEnv = {
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
    RUNNER_TEMP: process.env.RUNNER_TEMP,
  };
  process.env.GITHUB_OUTPUT = outputFile;
  process.env.GITHUB_STEP_SUMMARY = summaryFile;
  process.env.RUNNER_TEMP = tempRoot;
  try {
    await run({
      context: scenario.context,
      inputs: {
        INPUT_AGENT_BACKEND: "fake",
        INPUT_MODEL: "fake/local",
        INPUT_DIAGNOSTIC_MODE: "full",
        INPUT_TIMEOUT_SECONDS: "7200",
        RUNNER_TEMP: tempRoot,
      },
      cwd: input.root,
      setupToken: () => "local-fake-token",
      createOctokit: () => ({
        rest: fake.octokit,
        graphql:
          fake.graphql as unknown as typeof import("@octokit/graphql").graphql,
      }),
      checkWritePermissions: async () => true,
      checkHumanActor: async () => undefined,
      checkBotActor: async () => true,
      isCommentOnRefusedForkPr: async () => false,
      runWorkflow: async (options) => {
        workflowResult = await runWorkflowEntrypoint(options, {
          settings,
          prepareSnapshot: async ({ root }) =>
            await prepareLocalSnapshot({ root, scenario }),
          runManaged,
          prReviewLock: {
            async acquire() {
              return Object.freeze({ release: async () => undefined });
            },
          },
          cleanupRunRoot: false,
        });
        return workflowResult;
      },
    });
  } finally {
    restoreEnv(previousEnv);
  }
  const assertion = assertLocalScenario({
    scenario,
    result: workflowResult,
    fakeGitHub: fake,
  });
  const report = {
    scenario: { flow: scenario.flow, case: scenario.case },
    workflowResult,
    assertions: assertion,
    fakeGitHub: {
      calls: fake.calls,
      reviews: fake.reviews,
      comments: fake.comments,
    },
    promptFiles: Object.fromEntries(promptFiles),
    diagnosticsRoot,
  };
  const reportPath = join(runRoot, "report.json");
  await writeJson(reportPath, report);
  await writeJsonLines(join(runRoot, "github", "calls.jsonl"), fake.calls);
  await writeEmpty(join(runRoot, "result-mcp", "requests.jsonl"));
  await writeEmpty(join(runRoot, "fake-backend", "events.jsonl"));
  return Object.freeze({
    reportPath,
    ok: assertion.ok,
    workflowResult,
    failures: assertion.failures,
  });
}

async function writeEmpty(path: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  await writeFile(path, "", { mode: 0o600 });
}

function restoreEnv(previous: {
  readonly GITHUB_OUTPUT?: string;
  readonly GITHUB_STEP_SUMMARY?: string;
  readonly RUNNER_TEMP?: string;
}): void {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
