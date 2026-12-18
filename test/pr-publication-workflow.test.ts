import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isGitHubPrReviewConcurrencyKey } from "../src/flows/github-pr-review-publisher";

type Step = {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly env?: Record<string, unknown>;
  readonly run?: string;
};
type Workflow = {
  readonly on?: Record<string, unknown>;
  readonly permissions?: Record<string, unknown>;
  readonly concurrency?: {
    readonly group?: string;
    readonly "cancel-in-progress"?: boolean;
  };
  readonly jobs?: Record<
    string,
    {
      readonly name?: string;
      readonly if?: unknown;
      readonly needs?: string | string[];
      readonly concurrency?: {
        readonly group?: string;
        readonly "cancel-in-progress"?: boolean;
      };
      readonly permissions?: Record<string, unknown>;
      readonly outputs?: Record<string, unknown>;
      readonly steps?: Step[];
      readonly uses?: string;
      readonly with?: Record<string, unknown>;
    }
  >;
};

const root = join(import.meta.dir, "..");
const read = (name: string) =>
  Bun.YAML.parse(
    readFileSync(join(root, ".github/workflows", name), "utf8"),
  ) as Workflow;
type PublicationEvent = "pull_request" | "issue_comment";

function splitFormatArguments(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | undefined;
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote !== undefined) {
      if (character === quote && value[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (character === "," && depth === 0) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

function evaluateContextValue(
  expression: string,
  event: PublicationEvent,
): string {
  const context: Record<string, string> = {
    "github.repository": "owner/repo",
    "github.event_name": event,
    "github.event.pull_request.number": event === "pull_request" ? "115" : "",
    "github.event.issue.number": event === "issue_comment" ? "115" : "",
    "github.event.pull_request.id": event === "pull_request" ? "1234" : "",
    "github.event.pull_request.head.sha":
      event === "pull_request" ? "a".repeat(40) : "",
    "github.event.comment.id": event === "issue_comment" ? "987654" : "",
  };
  for (const candidate of expression.split("||").map((part) => part.trim())) {
    const value = context[candidate];
    if (value === undefined) {
      throw new Error(`Unsupported caller context expression: ${candidate}`);
    }
    if (value.length > 0) return value;
  }
  return "";
}

function evaluateConcurrencyExpression(
  expression: string,
  event: PublicationEvent,
): string {
  const match = expression.match(
    /^\$\{\{ format\('([^']+)', ([\s\S]+)\) \}\}$/,
  );
  if (match === null)
    throw new Error(`Unsupported concurrency expression: ${expression}`);
  const template = match[1]!;
  const values = splitFormatArguments(match[2]!).map((value) =>
    evaluateContextValue(value, event),
  );
  return template.replace(/\{(\d+)\}/g, (_placeholder, index: string) => {
    return values[Number(index)] ?? "";
  });
}

function uploadStep(workflow: Workflow, job: string): Step {
  const value = workflow.jobs?.[job]?.steps?.find(
    (step) => step.name === "Upload agent diagnostics",
  );
  if (value === undefined) throw new Error("missing upload step in " + job);
  return value;
}

function expectUpload(step: Step): void {
  expect(step.if).toBe("${{ always() && steps.select.outcome == 'success' }}");
  expect(step.uses).toBe(
    "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
  );
  expect(step.with).toEqual({
    name: "agent-diagnostics-${{ steps.select.outputs.backend }}-${{ github.run_id }}-${{ github.run_attempt }}",
    path: "${{ runner.temp }}/agent-diagnostics",
    "if-no-files-found": "warn",
    "retention-days": 7,
  });
}

test("workflow_run CI success gates automatic review while review commands stay immediate", () => {
  const workflow = read("pr-review-multi.yml");
  const commandKey =
    "${{ format('github-pr-review:{0}#{1}:issue_comment:{2}', github.repository, github.event.issue.number, github.event.comment.id) }}";
  expect(Object.keys(workflow.on ?? {}).sort()).toEqual([
    "issue_comment",
    "workflow_call",
    "workflow_run",
  ]);
  expect(workflow.on).toEqual({
    workflow_call: expect.objectContaining({
      inputs: expect.any(Object),
      secrets: expect.any(Object),
    }),
    workflow_run: {
      workflows: ["CI All"],
      types: ["completed"],
    },
    issue_comment: { types: ["created"] },
  });
  expect(workflow.concurrency).toEqual({
    group:
      "${{ github.event_name == 'workflow_run' && format('auto-pr-review:ci:{0}', github.event.workflow_run.id) || format('pr-review-command:run:{0}', github.run_id) }}",
    "cancel-in-progress": false,
  });

  const resolve = workflow.jobs?.["resolve-ci"];
  expect(resolve?.if).toContain("github.event_name == 'workflow_run'");
  expect(resolve?.permissions).toEqual({
    actions: "read",
    contents: "read",
    "pull-requests": "read",
  });
  expect(resolve?.outputs?.run).toBe("${{ steps.resolve.outputs.run }}");
  expect(resolve?.outputs?.concurrency_key).toBe(
    "${{ steps.resolve.outputs.concurrency_key }}",
  );
  expect(
    resolve?.steps?.some(
      (step) =>
        step.uses === "$/.github/actions/flow-preflight" &&
        step.with?.operation === "resolve-ci",
    ),
  ).toBe(true);

  const opened = workflow.jobs?.["review-ci-success"];
  const ciIdentity = {
    ci_workflow_name:
      "${{ inputs.ci_workflow_name || (job.workflow_ref == github.workflow_ref && vars.AGENT_PR_CI_WORKFLOW_NAME) || '' }}",
    ci_workflow_path:
      "${{ inputs.ci_workflow_path || (job.workflow_ref == github.workflow_ref && vars.AGENT_PR_CI_WORKFLOW_PATH) || '' }}",
  };
  expect(resolve?.steps?.find((step) => step.id === "resolve")?.with).toEqual({
    operation: "resolve-ci",
    ...ciIdentity,
  });
  expect(opened?.needs).toBe("resolve-ci");
  expect(String(opened?.if)).toContain(
    "needs.resolve-ci.outputs.run == 'true'",
  );
  expect(opened?.concurrency).toEqual({
    group: "${{ needs.resolve-ci.outputs.concurrency_key }}",
    "cancel-in-progress": false,
  });
  expect(opened?.steps?.find((step) => step.id === "recheck")).toMatchObject({
    if: "github.run_attempt > 1",
    uses: "$/.github/actions/flow-preflight",
    with: { operation: "resolve-ci", ...ciIdentity },
  });
  expect(opened?.steps?.find((step) => step.id === "select")?.if).toBe(
    "github.run_attempt == 1 || steps.recheck.outputs.run == 'true'",
  );
  const command = workflow.jobs?.["review-command"];
  expect(String(command?.if)).toContain("github.event_name == 'issue_comment'");
  expect(command?.concurrency).toEqual({
    group: commandKey,
    "cancel-in-progress": false,
  });
  expect(evaluateConcurrencyExpression(commandKey, "issue_comment")).toBe(
    "github-pr-review:owner/repo#115:issue_comment:987654",
  );
  expect(
    isGitHubPrReviewConcurrencyKey(
      evaluateConcurrencyExpression(commandKey, "issue_comment"),
    ),
  ).toBe(true);

  expectUpload(uploadStep(workflow, "review-ci-success"));
  expectUpload(uploadStep(workflow, "review-command"));
  for (const [job, expectedKey] of [
    ["review-ci-success", "${{ needs.resolve-ci.outputs.concurrency_key }}"],
    ["review-command", commandKey],
  ] as const) {
    for (const backend of ["codex", "codebuddy"]) {
      const action = workflow.jobs?.[job]?.steps?.find(
        (step) => step.id === backend,
      );
      expect(action?.uses).toBe("$/");
      expect(action?.with?.flow_id).toBe("pr-review");
      if (job === "review-ci-success")
        expect(action?.with).toMatchObject(ciIdentity);
      expect(action?.with?.publication_concurrency_key).toBe(expectedKey);
      expect(action?.with?.diagnostic_mode).toBe(
        "${{ inputs.diagnostic_mode || (job.workflow_ref == github.workflow_ref && vars.AGENT_DIAGNOSTIC_MODE) || 'summary' }}",
      );
      expect(action?.with?.timeout_seconds).toBe(
        "${{ inputs.timeout_seconds || (job.workflow_ref == github.workflow_ref && vars.AGENT_TIMEOUT_SECONDS) || '' }}",
      );
    }
  }
});

test("CI All is the only direct pull-request CI workflow", () => {
  for (const filename of [
    "ci.yml",
    "managed-agent-tests.yml",
    "workflow-hardening.yml",
    "non-write-users-check.yml",
  ]) {
    expect(read(filename).on?.pull_request, filename).toBeUndefined();
  }
  const aggregate = read("ci-all.yml");
  expect(aggregate.on?.pull_request).toBeNull();
  const marker = aggregate.jobs?.["mark-pr-opened"];
  expect(marker?.name).toBe(
    "PR opened ${{ github.event.pull_request.id }} at ${{ github.event.pull_request.head.sha }}",
  );
  expect(marker?.if).toBe(
    "github.event_name == 'pull_request' &&\n" +
      "github.event.action == 'opened' &&\n" +
      "github.actor_id == '147187107' &&\n" +
      "github.triggering_actor == github.actor &&\n" +
      "github.event.pull_request.head.repo.id == github.event.repository.id\n",
  );
  expect(marker?.permissions).toEqual({});
  expect(marker?.steps).toEqual([
    { name: "Record opening in the CI job metadata", run: ":" },
  ]);
  expect(aggregate.jobs?.["ci"]?.uses).toBe("./.github/workflows/ci.yml");
  expect(aggregate.jobs?.["managed-agent-tests"]?.uses).toBe(
    "./.github/workflows/managed-agent-tests.yml",
  );
  expect(aggregate.jobs?.["workflow-hardening"]?.uses).toBe(
    "./.github/workflows/workflow-hardening.yml",
  );
  expect(aggregate.jobs?.["non-write-users-check"]?.uses).toBe(
    "./.github/workflows/non-write-users-check.yml",
  );
});

test("the acceptance caller delegates CI-gated serialization and publication", () => {
  const acceptance = read("agent-reusable-acceptance.yml");
  const job = acceptance.jobs?.["reusable-task"];
  expect(job?.uses).toBe("$/.github/workflows/pr-review-multi.yml");
  expect(job?.if).toContain("github.event_name == 'workflow_run'");
  expect(acceptance.concurrency).toBeUndefined();
  expect(job?.concurrency).toBeUndefined();
  expect(job?.with?.publication_concurrency_key).toBeUndefined();
});

test("ordinary PR comments skip review-pr", () => {
  const workflow = read("claude.yml");
  const select = workflow.jobs?.["pr-mention"]?.steps?.find(
    (step) => step.id === "select",
  );
  expect(select?.env?.COMMENT_BODY).toBe(
    "${{ github.event.comment.body || '' }}",
  );
  expect(select?.run).toContain("is_review_command=true");
  for (const backend of ["codex", "codebuddy"]) {
    const action = workflow.jobs?.["pr-mention"]?.steps?.find(
      (step) => step.id === backend,
    );
    expect(action?.if).toContain("is_review_command != 'true'");
    expect(action?.with?.flow_id).toBe("comment");
    expect(action?.with?.trigger_phrase).toBe("@agent");
  }
});

test("managed flow jobs run the root Action from the workflow revision", () => {
  for (const filename of [
    "claude.yml",
    "pr-review-multi.yml",
    "issue-implement.yml",
    "issue-implement-pr.yml",
  ]) {
    const agents = Object.values(read(filename).jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.with?.flow_id);
    expect(agents.length).toBeGreaterThan(0);
    for (const agent of agents) expect(agent.uses).toBe("$/");
  }
});
