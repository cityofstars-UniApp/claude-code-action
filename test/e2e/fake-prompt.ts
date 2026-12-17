import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RunManagedAgentOptions } from "../../src/managed-agent";
import {
  runManagedAgent,
  type ManagedAgentOutcome,
} from "../../src/managed-agent";
import { parseFakeDirective } from "../../base-action/src/backends/fake/directive";
import { actionPath } from "../../src/flows/registry";
import type { WorkflowPlan } from "../../src/flows/workflow-plan";
import type { LocalScenario } from "./scenario";

export interface PromptProvenance {
  readonly flow: string;
  readonly case: string;
  readonly nodeId: string;
  readonly turn: "initial" | "resume";
  readonly resumePromptId?: string;
  readonly matchesResumeResource?: boolean;
  readonly productionPromptPath: string;
  readonly productionPromptSha256: string;
  readonly fakePromptPath: string;
  readonly fakePromptSha256: string;
}

export async function validateFakePromptDirectory(input: {
  readonly root: string;
  readonly scenario: LocalScenario;
  readonly plan: WorkflowPlan;
}): Promise<ReadonlyMap<string, string>> {
  const promptDir = join(
    input.root,
    "test",
    "e2e",
    "prompts",
    input.scenario.flow,
    input.scenario.case,
  );
  const expected = new Set(
    input.plan.nodes
      .filter((node) => node.type === "agent")
      .map((node) => node.id),
  );
  const entries = await readdir(promptDir, { withFileTypes: true });
  const found = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".txt")) {
      throw new Error(
        `Fake prompt directory contains an unsupported entry: ${entry.name}`,
      );
    }
    const nodeId = entry.name.slice(0, -4);
    if (!expected.has(nodeId)) {
      throw new Error(
        `Fake prompt directory contains an unexpected node: ${nodeId}`,
      );
    }
    const path = join(promptDir, entry.name);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Fake prompt must be a regular file: ${entry.name}`);
    }
    found.set(nodeId, path);
  }
  for (const nodeId of expected) {
    if (!found.has(nodeId)) {
      throw new Error(`Fake prompt is missing for node: ${nodeId}`);
    }
    await parseFakeDirective(
      await readFile(found.get(nodeId)!, "utf8"),
      nodeId,
    );
  }
  return found;
}

export function createFakeRunManaged(input: {
  readonly scenario: LocalScenario;
  readonly plan: WorkflowPlan;
  readonly promptFiles: ReadonlyMap<string, string>;
  readonly provenanceRoot: string;
  readonly actionRoot: string;
  readonly provenance: PromptProvenance[];
  readonly runManaged?: typeof runManagedAgent;
}): typeof runManagedAgent {
  const agents = new Map(
    input.plan.nodes
      .filter((node) => node.type === "agent")
      .map((node) => [node.id, node.agent] as const),
  );
  const run = input.runManaged ?? runManagedAgent;
  return (async (
    options: RunManagedAgentOptions,
  ): Promise<ManagedAgentOutcome> => {
    const nodeId = options.stageId;
    if (nodeId === undefined) throw new Error("Fake backend requires stageId");
    const fakePromptPath = input.promptFiles.get(nodeId);
    if (fakePromptPath === undefined) {
      throw new Error(`Fake prompt is missing for node: ${nodeId}`);
    }
    const fakePrompt = await readFile(fakePromptPath, "utf8");
    await parseFakeDirective(fakePrompt, nodeId);
    const agent = agents.get(nodeId);
    if (agent === undefined)
      throw new Error(`Production prompt is missing for node: ${nodeId}`);
    const turn = options.flow?.resume === undefined ? "initial" : "resume";
    const expected = input.scenario.expect.resume;
    const resumePrompt =
      turn === "resume" && expected?.nodeId === nodeId
        ? agent.resume?.prompts[expected.code]
        : undefined;
    const productionPromptPath = resumePrompt?.path ?? agent.prompt.path;
    let matchesResumeResource = false;
    if (resumePrompt !== undefined && expected !== undefined) {
      const source = await readFile(
        actionPath(input.actionRoot, resumePrompt.path),
        "utf8",
      );
      const correction = [
        `Host correction for the current attempt: ${expected.code}`,
        source.trim(),
      ].join("\n\n");
      matchesResumeResource =
        options.prompt === correction ||
        options.prompt ===
          correction +
            "\n\nThe Host reported validation issues in the submitted item.";
    }
    const provenance: PromptProvenance = Object.freeze({
      flow: input.scenario.flow,
      case: input.scenario.case,
      nodeId,
      turn,
      ...(resumePrompt === undefined
        ? {}
        : { resumePromptId: resumePrompt.id, matchesResumeResource }),
      productionPromptPath,
      productionPromptSha256: sha256(options.prompt),
      fakePromptPath,
      fakePromptSha256: sha256(fakePrompt),
    });
    const provenanceDir = join(input.provenanceRoot, nodeId);
    await mkdir(provenanceDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(
        provenanceDir,
        turn === "resume"
          ? "resume-prompt-provenance.json"
          : "prompt-provenance.json",
      ),
      JSON.stringify(provenance, null, 2),
      { mode: 0o600 },
    );
    input.provenance.push(provenance);
    return await run({ ...options, backend: "fake", prompt: fakePrompt });
  }) as typeof runManagedAgent;
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}
