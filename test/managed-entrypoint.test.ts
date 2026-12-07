import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectActionInputs } from "../base-action/src/action-inputs";
import { publishAgentDiagnostics } from "../src/agent-execution";
import {
  classifyPrAgentReviewPublicationFailure,
  hasManagedTrigger,
  hasRepositoryCredentials,
  selectFailureDiagnostics,
  selectedFlowId,
  selectedManagedBackend,
  selectedManagedPrContext,
} from "../src/entrypoints/run";
import {
  createFlowDeadlineSignal,
  createFlowRunFailure,
} from "../src/flows/run-flow";
import { attachManagedAgentDiagnostics } from "../src/managed-agent";
import { createMockContext } from "./mockContext";
describe("managed-only entrypoint defaults", () => {
  test("uses codex when no backend is supplied", () => {
    expect(selectedManagedBackend({})).toBe("codex");
  });

  test("accepts exactly the three managed backends", () => {
    for (const backend of ["claude", "codex", "codebuddy"] as const) {
      expect(selectedManagedBackend({ INPUT_AGENT_BACKEND: backend })).toBe(
        backend,
      );
    }
    expect(() => selectedManagedBackend({ INPUT_AGENT_BACKEND: "cc" })).toThrow(
      "not routable",
    );
  });

  test("recognizes managed role credentials for private fork gating", () => {
    const context = createMockContext({
      isPR: true,
      entityNumber: 1,
      payload: { repository: { private: true } } as never,
    });
    expect(
      hasRepositoryCredentials(context, { CLAUDE_MAIN_API_KEY: "placeholder" }),
    ).toBe(true);
    expect(
      hasRepositoryCredentials(context, {
        CODEX_SUBAGENT_API_KEY: "placeholder",
      }),
    ).toBe(true);
    expect(
      hasRepositoryCredentials(context, { OTHER_KEY: "placeholder" }),
    ).toBe(false);
  });
});

test("classifies publication failures by typed status, not message text", () => {
  expect(
    classifyPrAgentReviewPublicationFailure({
      status: "invalid",
      message: 'Each finding must contain exactly "path", "line", and "body".',
    }),
  ).toMatchObject({
    status: "failure",
    phase: "result-validation",
    errorCode: "RESULT_VALIDATION_ERROR",
  });
  expect(
    classifyPrAgentReviewPublicationFailure({
      status: "stale",
      message: "The pull request changed.",
    }),
  ).toMatchObject({
    status: "stale",
    phase: "publish",
    errorCode: "PUBLICATION_ERROR",
  });
  expect(
    classifyPrAgentReviewPublicationFailure({
      status: "error",
      message: "The GitHub write failed.",
    }),
  ).toMatchObject({
    status: "failure",
    phase: "publish",
    errorCode: "PUBLICATION_ERROR",
  });
});

test("parses managed PR context without allowing it on ordinary tasks", () => {
  expect(selectedManagedPrContext({}, "review")).toBe("diff");
  expect(
    selectedManagedPrContext(
      { INPUT_MANAGED_PR_CONTEXT: "repository" },
      "mention",
    ),
  ).toBe("repository");
  expect(() =>
    selectedManagedPrContext(
      { INPUT_MANAGED_PR_CONTEXT: "repository" },
      undefined,
    ),
  ).toThrow("requires a managed PR mode");
  expect(() =>
    selectedManagedPrContext(
      { INPUT_MANAGED_PR_CONTEXT: "unsupported" },
      "review",
    ),
  ).toThrow("diff or repository");
});
test("selects only the registered declarative flow IDs", () => {
  expect(selectedFlowId({})).toBeUndefined();
  expect(selectedFlowId({ INPUT_FLOW_ID: "comment" })).toBe("comment");
  expect(selectedFlowId({ INPUT_FLOW_ID: "pr-review" })).toBe("pr-review");
  expect(() => selectedFlowId({ INPUT_FLOW_ID: "workflow" })).toThrow(
    "flow_id must be comment or pr-review",
  );
});
test("declarative flows use their own trigger paths", () => {
  const commentContext = createMockContext({
    eventName: "issue_comment",
    eventAction: "created",
    isPR: false,
    payload: {
      comment: {
        body: "@agent explain this",
        user: { id: 1, login: "test-actor" },
      },
      issue: { number: 1 },
      repository: { default_branch: "main" },
    } as never,
  });
  expect(hasManagedTrigger("comment", undefined, "tag", commentContext)).toBe(
    true,
  );
  const noTriggerContext = createMockContext({
    eventName: "issue_comment",
    eventAction: "created",
    isPR: false,
    payload: {
      comment: { body: "no trigger", user: { id: 1, login: "test-actor" } },
      issue: { number: 1 },
      repository: { default_branch: "main" },
    } as never,
  });
  expect(hasManagedTrigger("comment", undefined, "tag", noTriggerContext)).toBe(
    false,
  );

  const reviewContext = createMockContext({
    eventName: "pull_request",
    eventAction: "opened",
    isPR: true,
    entityNumber: 1,
    payload: {} as never,
  });
  expect(
    hasManagedTrigger("pr-review", undefined, "agent", reviewContext),
  ).toBe(true);
});
test("collects flow_id from the composite Action environment", () => {
  expect(
    collectActionInputs({
      INPUT_FLOW_ID: "comment",
      INPUT_AGENT_BACKEND: "codex",
    }),
  ).toMatchObject({
    INPUT_FLOW_ID: "comment",
    INPUT_AGENT_BACKEND: "codex",
  });
});
test("publishes nested flow diagnostics through the entrypoint selection path", () => {
  const root = mkdtempSync(join(tmpdir(), "flow-diagnostics-entrypoint-"));
  const previousOutput = process.env.GITHUB_OUTPUT;
  const previousSummary = process.env.GITHUB_STEP_SUMMARY;

  try {
    const directory = join(root, "agent-diagnostics");
    const summaryFile = join(directory, "summary.md");
    const nativeFile = join(directory, "native.jsonl");
    const hostLog = join(directory, "host.log");
    const outputFile = join(root, "github-output");
    const stepSummary = join(root, "step-summary");
    mkdirSync(directory);
    writeFileSync(hostLog, "runner failed during prepare\n");
    writeFileSync(nativeFile, '{"type":"error"}\n');
    writeFileSync(summaryFile, "# Agent diagnostics\n\n- Status: failure\n");
    writeFileSync(outputFile, "");
    writeFileSync(stepSummary, "existing summary");
    process.env.GITHUB_OUTPUT = outputFile;
    process.env.GITHUB_STEP_SUMMARY = stepSummary;

    const original = attachManagedAgentDiagnostics(new Error("runner failed"), {
      directory,
      summaryFile,
      nativeFile,
    });
    const failure = createFlowRunFailure(original, undefined);
    const selected = selectFailureDiagnostics(failure, undefined);

    expect(selected).toEqual({ directory, summaryFile, nativeFile });
    expect(selected).not.toBeUndefined();
    expect(existsSync(join(selected!.directory, "host.log"))).toBe(true);

    publishAgentDiagnostics(selected);

    const output = readFileSync(outputFile, "utf8");
    expect(output).toContain("diagnostic_dir<<");
    expect(output).toContain(directory);
    expect(output).toContain("native_execution_file<<");
    expect(output).toContain(nativeFile);
    expect(readFileSync(stepSummary, "utf8")).toBe(
      "existing summary\n# Agent diagnostics\n\n- Status: failure\n",
    );
  } finally {
    if (previousOutput === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = previousOutput;
    if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previousSummary;
    rmSync(root, { recursive: true, force: true });
  }
});
test("flow deadline follows the parent signal and expires once", async () => {
  const parent = new AbortController();
  const linked = createFlowDeadlineSignal(parent.signal, 60);
  expect(linked.aborted).toBe(false);
  parent.abort();
  expect(linked.aborted).toBe(true);

  const expiring = createFlowDeadlineSignal(new AbortController().signal, 1);
  await new Promise<void>((resolve) => {
    expiring.addEventListener("abort", () => resolve(), { once: true });
  });
  expect(expiring.aborted).toBe(true);
});
