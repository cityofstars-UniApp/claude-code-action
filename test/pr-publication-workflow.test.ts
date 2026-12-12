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
      readonly if?: unknown;
      readonly steps?: Step[];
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

test("active multi-review workflow handles opened reviews and review commands", () => {
  const workflow = read("pr-review-multi.yml");
  const concurrencyKey =
    "${{ format('github-pr-review:{0}#{1}:{2}:{3}', github.repository, github.event.pull_request.number || github.event.issue.number, github.event_name, github.event.pull_request.head.sha || github.event.comment.id) }}";
  expect(workflow.on).toMatchObject({
    pull_request: { types: ["opened"] },
    issue_comment: { types: ["created"] },
  });
  expect(workflow.concurrency).toEqual({
    group: concurrencyKey,
    "cancel-in-progress": false,
  });
  expect(evaluateConcurrencyExpression(concurrencyKey, "pull_request")).toBe(
    `github-pr-review:owner/repo#115:pull_request:${"a".repeat(40)}`,
  );
  expect(evaluateConcurrencyExpression(concurrencyKey, "issue_comment")).toBe(
    "github-pr-review:owner/repo#115:issue_comment:987654",
  );
  for (const event of ["pull_request", "issue_comment"] as const) {
    expect(
      isGitHubPrReviewConcurrencyKey(
        evaluateConcurrencyExpression(concurrencyKey, event),
      ),
    ).toBe(true);
  }
  expectUpload(uploadStep(workflow, "review-opened"));
  expectUpload(uploadStep(workflow, "review-command"));
  for (const job of ["review-opened", "review-command"]) {
    for (const backend of ["claude", "codex", "codebuddy"]) {
      const action = workflow.jobs?.[job]?.steps?.find(
        (step) => step.id === backend,
      );
      expect(action?.uses).toBe(
        "cityofstars-UniApp/claude-code-action@2f80332534d910c8fc8ea3373cceb23ac5a45670",
      );
      expect(action?.with?.flow_id).toBe("pr-review");
      expect(action?.with?.publication_concurrency_key).toBe(concurrencyKey);
      expect(action?.with?.diagnostic_mode).toBe(
        "${{ vars.AGENT_DIAGNOSTIC_MODE || 'summary' }}",
      );
      expect(action?.with?.timeout_seconds).toBe(
        "${{ vars.AGENT_TIMEOUT_SECONDS }}",
      );
    }
  }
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
