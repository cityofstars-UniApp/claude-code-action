import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { run } from "../../src/entrypoints/run";
import type { WorkflowEntrypointResult } from "../../src/flows/workflow-production-runtime";
import { runWorkflowEntrypoint } from "../../src/flows/workflow-production-runtime";
import { loadTriggeredWorkflow } from "../../src/flows/trigger-router";
import { parseRepositorySettings } from "../../src/flows/settings";
import { createFakeOctokit } from "./fake-octokit";
import { parseGitHubOutput } from "./github-output";
import {
  createFakeRunManaged,
  type PromptProvenance,
  validateFakePromptDirectory,
} from "./fake-prompt";
import { assertLocalScenario } from "./assertions";
import { prepareLocalSnapshot } from "./snapshot-fixture";
import { loadLocalScenario } from "./scenario";
import { writeJson, writeJsonLines } from "./recording";
import { makeTreeRemovable } from "./tree-cleanup";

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
  readonly maxParallelNodes?: number;
}): Promise<LocalRunResult> {
  const maxParallelNodes = input.maxParallelNodes ?? 1;
  const scenario = await loadLocalScenario(input);
  const settings = parseRepositorySettings({
    INPUT_AGENT_BACKEND: "fake",
    INPUT_MODEL: "fake/local",
    INPUT_DIAGNOSTIC_MODE: "full",
    INPUT_TIMEOUT_SECONDS: "7200",
    INPUT_MAX_PARALLEL_NODES: String(maxParallelNodes),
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
  const provenance: PromptProvenance[] = [];
  const runManaged = createFakeRunManaged({
    actionRoot: input.root,
    provenance,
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
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,
    GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
    RUNNER_TEMP: process.env.RUNNER_TEMP,
  };
  process.env.GITHUB_EVENT_NAME = scenario.context.eventName;
  process.env.GITHUB_OUTPUT = outputFile;
  process.env.GITHUB_REPOSITORY = scenario.context.repository.full_name;
  process.env.GITHUB_RUN_ID = scenario.context.runId;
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
        INPUT_MAX_PARALLEL_NODES: String(maxParallelNodes),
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
        try {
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
        } catch (error) {
          console.error(
            "Local workflow entrypoint failed:",
            error instanceof Error ? (error.stack ?? error.message) : error,
          );
          throw error;
        }
      },
    });
  } finally {
    restoreEnv(previousEnv);
  }
  const completedWorkflowResult =
    workflowResult as WorkflowEntrypointResult | null;
  const diagnosticDir =
    completedWorkflowResult?.diagnostics.artifact?.diagnosticDir ??
    join(tempRoot, "agent-diagnostics");
  await copyDiagnostics(diagnosticDir, diagnosticsRoot);
  const resultMcpRecords = await collectDiagnosticJsonLines(
    diagnosticsRoot,
    "result-mcp.jsonl",
  );
  const eventRecords = await collectDiagnosticJsonLines(
    diagnosticsRoot,
    "events.jsonl",
  );
  const githubOutputs = parseGitHubOutput(await readFile(outputFile, "utf8"));
  let assertion = assertLocalScenario({
    scenario,
    result: workflowResult,
    fakeGitHub: fake,
    events: eventRecords,
    provenance,
    outputs: githubOutputs,
    maxParallelNodes,
  });
  await writeJsonLines(join(runRoot, "github", "calls.jsonl"), fake.calls);
  await writeJsonLines(
    join(runRoot, "result-mcp", "requests.jsonl"),
    resultMcpRecords,
  );
  await writeJsonLines(
    join(runRoot, "fake-backend", "events.jsonl"),
    eventRecords,
  );
  const turnIndexes = await findFiles(diagnosticsRoot, "turns.json");
  const transcriptErrors: string[] = [];
  let resumed = false;
  let validation = false;
  let finalized = false;
  const correctnessCalls: string[] = [];
  let correctnessFinalized = false;
  if (!turnIndexes.length) transcriptErrors.push("Missing turn indexes");
  for (const file of turnIndexes) {
    const { turns } = JSON.parse(await readFile(file, "utf8"));
    let seq = 0;
    for (const turn of turns) {
      const records: {
        seq: number;
        turnIndex: number;
        nodeId: string;
        source: string;
        data?: {
          type?: string;
          contractId?: string;
          promptVersion?: number;
          summary?: string;
          findings?: unknown[];
          params?: { name?: string; arguments?: { item?: { kind?: string } } };
        };
      }[] = [];
      for (const part of turn.files) {
        const lines = (await readFile(join(file, "..", turn.dir, part), "utf8"))
          .trim()
          .split("\n");
        for (const line of lines) records.push(JSON.parse(line));
      }
      if (
        records.filter(
          (r) =>
            r.source === "mcp.lifecycle" &&
            r.data?.type === "prompt" &&
            r.data.contractId &&
            r.data.promptVersion === 1,
        ).length !== 1
      )
        transcriptErrors.push(
          "Missing or duplicate prompt metadata for " + file + " " + turn.kind,
        );
      for (const record of records) {
        if (record.nodeId !== "review-correctness") continue;
        const data = record.data;
        if (
          record.source === "mcp.request" &&
          data?.params?.name === "submit_result"
        )
          correctnessCalls.push(
            turn.kind + ":" + data.params.arguments?.item?.kind,
          );
        if (record.source === "mcp.finalized") {
          correctnessFinalized = true;
          if (
            scenario.reviewPrompts &&
            (!data?.summary ||
              data.findings?.length !==
                (scenario.case === "multiple-findings" ? 2 : 1))
          )
            transcriptErrors.push("Unexpected canonical specialist output");
        }
      }
      if (turn.kind === "resume") resumed = true;
      validation ||= records.some(
        (record) => record.source === "mcp.validation",
      );
      finalized ||= records.some((record) => record.source === "mcp.finalized");
      if (
        turn.incomplete ||
        records.some(
          (record) => record.seq !== ++seq || record.turnIndex !== turn.index,
        ) ||
        !["user", "turn.finished", "mcp.request", "mcp.response"].every(
          (source) => records.some((record) => record.source === source),
        )
      )
        transcriptErrors.push("Incomplete session " + file + " " + turn.kind);
    }
  }
  if (scenario.expect.resume && (!resumed || !validation))
    transcriptErrors.push("Missing resume transcript or validation failure");
  if (
    scenario.reviewPrompts &&
    correctnessFinalized !== (scenario.expect.runStatus === "succeeded")
  )
    transcriptErrors.push("Incorrect specialist finalization status");
  if (
    scenario.case === "issue-181" &&
    correctnessCalls.join(",") !== "resume:finding"
  )
    transcriptErrors.push(
      "Expected only a finding on the single recovery turn",
    );
  if (!finalized) transcriptErrors.push("Missing finalized Result MCP value");
  if (transcriptErrors.length)
    assertion = {
      ok: false,
      failures: [...assertion.failures, ...transcriptErrors],
    };
  const credentialLeaks = await findCredentialLeaks(runRoot, [
    "local-fake-token",
  ]);
  if (credentialLeaks.length > 0) {
    assertion = Object.freeze({
      ok: false,
      failures: Object.freeze([
        ...assertion.failures,
        `credential sentinel found in ${credentialLeaks.join(", ")}`,
      ]),
    });
  }
  const reportPath = join(runRoot, "report.json");
  await writeJson(reportPath, {
    scenario: {
      flow: scenario.flow,
      case: scenario.case,
      maxParallelNodes,
    },
    workflowResult,
    githubOutputs,
    assertions: assertion,
    fakeGitHub: {
      calls: fake.calls,
      reviews: fake.reviews,
      comments: fake.comments,
    },
    promptFiles: Object.fromEntries(promptFiles),
    diagnosticsRoot,
  });
  if (!input.keep) {
    await makeTreeRemovable(tempRoot);
    await rm(tempRoot, { recursive: true, force: true });
  }
  return Object.freeze({
    reportPath,
    ok: assertion.ok,
    workflowResult,
    failures: assertion.failures,
  });
}

async function copyDiagnostics(source: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true, mode: 0o700 });
  try {
    await cp(source, target, { recursive: true, force: true });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (code !== "ENOENT") throw error;
  }
}

async function collectDiagnosticJsonLines(
  root: string,
  fileName: string,
): Promise<unknown[]> {
  const files = await findFiles(root, fileName);
  const records: unknown[] = [];
  for (const file of files.sort()) {
    for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      records.push(JSON.parse(line));
    }
  }
  return records;
}

async function findFiles(
  root: string,
  fileName: string | undefined,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (code === "ENOENT") return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await findFiles(path, fileName)));
    else if (
      entry.isFile() &&
      (fileName === undefined || entry.name === fileName)
    ) {
      files.push(path);
    }
  }
  return files;
}

async function findCredentialLeaks(
  root: string,
  sentinels: readonly string[],
): Promise<string[]> {
  const files = await findFiles(root, undefined);
  const leaks: string[] = [];
  for (const file of files) {
    const bytes = await readFile(file);
    if (sentinels.some((sentinel) => bytes.includes(Buffer.from(sentinel)))) {
      leaks.push(file.slice(root.length + 1));
    }
  }
  return leaks;
}

function restoreEnv(previous: {
  readonly GITHUB_EVENT_NAME?: string;
  readonly GITHUB_OUTPUT?: string;
  readonly GITHUB_REPOSITORY?: string;
  readonly GITHUB_RUN_ID?: string;
  readonly GITHUB_STEP_SUMMARY?: string;
  readonly RUNNER_TEMP?: string;
}): void {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
