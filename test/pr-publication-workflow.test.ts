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
const readExample = (name: string) =>
  Bun.YAML.parse(
    readFileSync(join(root, "examples", name), "utf8"),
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
  expect(workflow.on).toEqual({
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
    resolve?.steps?.some((step) =>
      step.run?.includes("bun scripts/resolve-ci-success-review.ts"),
    ),
  ).toBe(true);

  const opened = workflow.jobs?.["review-ci-success"];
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
    run: "bun scripts/resolve-ci-success-review.ts",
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
    for (const backend of ["claude", "codex", "codebuddy"]) {
      const action = workflow.jobs?.[job]?.steps?.find(
        (step) => step.id === backend,
      );
      expect(action?.uses).toMatch(
        /^cityofstars-UniApp\/claude-code-action@[0-9a-f]{40}$/,
      );
      expect(action?.with?.flow_id).toBe("pr-review");
      expect(action?.with?.publication_concurrency_key).toBe(expectedKey);
      expect(action?.with?.diagnostic_mode).toBe(
        "${{ vars.AGENT_DIAGNOSTIC_MODE || 'summary' }}",
      );
      expect(action?.with?.timeout_seconds).toBe(
        "${{ vars.AGENT_TIMEOUT_SECONDS }}",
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

test("enabled reusable callers produce valid runtime keys and reuse them as Action inputs", () => {
  const callers = [
    {
      name: "examples/agent-run.yml",
      workflow: readExample("agent-run.yml"),
      job: "agent",
      events: ["pull_request", "issue_comment"] as const,
    },
    {
      name: ".github/workflows/agent-reusable-acceptance.yml",
      workflow: read("agent-reusable-acceptance.yml"),
      job: "reusable-task",
      events: ["pull_request"] as const,
    },
  ];

  for (const caller of callers) {
    const group = caller.workflow.concurrency?.group;
    const actionInput =
      caller.workflow.jobs?.[caller.job]?.with?.publication_concurrency_key;
    expect(group, caller.name).toBeString();
    expect(actionInput, caller.name).toBe(group);
    for (const event of caller.events) {
      const key = evaluateConcurrencyExpression(group!, event);
      expect(
        isGitHubPrReviewConcurrencyKey(key),
        `${caller.name}:${event}`,
      ).toBe(true);
    }
  }
});

test("legacy single-stage review is disabled and ordinary PR comments skip review-pr", () => {
  const legacy = read("claude-review.yml");
  expect(legacy.on).toEqual({ workflow_dispatch: null });
  expect(legacy.jobs?.review?.if).toBe(false);

  const workflow = read("claude.yml");
  const select = workflow.jobs?.["pr-mention"]?.steps?.find(
    (step) => step.id === "select",
  );
  expect(select?.env?.COMMENT_BODY).toBe(
    "${{ github.event.comment.body || '' }}",
  );
  expect(select?.run).toContain("is_review_command=true");
  for (const backend of ["claude", "codex", "codebuddy"]) {
    const action = workflow.jobs?.["pr-mention"]?.steps?.find(
      (step) => step.id === backend,
    );
    expect(action?.if).toContain("is_review_command != 'true'");
    expect(action?.with?.flow_id).toBe("comment");
    expect(action?.with?.trigger_phrase).toBe("@agent");
  }
});

test("direct comment example has publish permissions, routing, and pinned setup", () => {
  const example = readExample("claude.yml");
  expect(example.on).toMatchObject({ issue_comment: { types: ["created"] } });
  expect(example.permissions).toMatchObject({
    contents: "read",
    issues: "write",
    "pull-requests": "write",
  });
  const steps = example.jobs?.agent?.steps ?? [];
  const checkout = steps.find((step) => step.name === undefined && step.uses);
  expect(checkout?.uses).toBe(
    "actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd",
  );
  const action = steps.find((step) => step.with?.flow_id === "comment");
  expect(action?.uses).toMatch(
    /^cityofstars-UniApp\/claude-code-action@[0-9a-f]{40}$/,
  );
  expect(action?.with?.prompt).toBeUndefined();
  expect(action?.with?.publication_concurrency_key).toBeUndefined();
});

test("pins every repository Action call to one full commit", () => {
  for (const filename of ["claude.yml", "claude-review.yml"]) {
    const workflow = read(filename);
    const refs = Object.values(workflow.jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .map((step) => step.uses ?? "")
      .filter((value) =>
        value.startsWith("cityofstars-UniApp/claude-code-action@"),
      );
    expect(refs.length).toBeGreaterThan(0);
    const revisions = refs.map((value) => value.split("@").at(-1));
    expect(new Set(revisions).size).toBe(1);
    expect(revisions[0]).toMatch(/^[0-9a-f]{40}$/);
  }
});
