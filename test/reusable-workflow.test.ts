import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAML } from "bun";

type Step = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  env?: Record<string, unknown>;
  run?: string;
  with?: Record<string, unknown>;
};
type Workflow = {
  on?: Record<string, any>;
  concurrency?: {
    group?: string;
    "cancel-in-progress"?: boolean;
  };
  jobs?: Record<string, any>;
};

const root = join(import.meta.dir, "..");
const bridgeRuntimePin = "1825af7fc22d099aed875ce4c423eedd80b24762";
const finalCallerPin = "12e2e526c3b405731c17cf1cb4fbb5eb8be49538";
const parse = (path: string): Workflow =>
  YAML.parse(readFileSync(join(root, path), "utf8")) as Workflow;

const reusable = parse(".github/workflows/agent-run.yml");
const caller = parse("examples/agent-run.yml");
const comment = parse(".github/workflows/claude.yml");
const review = parse(".github/workflows/pr-review-multi.yml");

const reusableInputs = reusable.on?.workflow_call?.inputs ?? {};
const reusableSecrets = reusable.on?.workflow_call?.secrets ?? {};
const reusableJob = reusable.jobs?.["agent-run"];
const reusableSteps = (reusableJob?.steps ?? []) as Step[];
const backendSteps = reusableSteps.filter((step) =>
  ["codex", "codebuddy"].includes(step.id ?? ""),
);

function routeStep(): Step {
  const value = reusableSteps.find((step) => step.id === "route");
  if (value === undefined) throw new Error("missing reusable route step");
  return value;
}

function routeScript(): string {
  const run = routeStep().run ?? "";
  const match = run.match(/node - <<'NODE'\n([\s\S]*?)\nNODE\s*$/);
  if (match === null) throw new Error("missing inline Node route script");
  return match[1]!;
}

function route(environment: Record<string, string>): Record<string, string> {
  const directory = mkdtempSync(join(tmpdir(), "reusable-route-"));
  const output = join(directory, "output");
  writeFileSync(output, "", "utf8");
  try {
    execFileSync("node", ["-e", routeScript()], {
      env: { ...process.env, ...environment, GITHUB_OUTPUT: output },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const legacyInputs = [
  "claude_main_model",
  "claude_subagent_model",
  "agent_config",
  "install_policy",
  "agent_args",
  "managed_cli",
  "claude_args",
  ["anthropic", "api", "key"].join("_"),
  ["claude", "code", "oauth", "token"].join("_"),
];

describe("reusable managed workflow", () => {
  test("declares only the managed caller contract", () => {
    for (const name of legacyInputs) {
      expect(reusableInputs[name]).toBeUndefined();
    }
    for (const name of [
      "agent_backend",
      "prompt",
      "flow_id",
      "publication_concurrency_key",
      "repository_default_backend",
      "timeout_seconds",
      "max_parallel_nodes",
      "codex_main_model",
      "codex_subagent_model",
      "codebuddy_model",
      "codebuddy_internet_environment",
      "diagnostic_mode",
    ]) {
      expect(reusableInputs[name]).toBeDefined();
    }
    expect(reusableInputs.prompt).toMatchObject({
      required: false,
      default: "",
    });
  });

  test("uses one literal Action step per backend and the bridge runtime pin", () => {
    expect(backendSteps.map((step) => step.id)).toEqual(["codex", "codebuddy"]);
    const pins = backendSteps.map((step) => step.uses);
    expect(new Set(pins).size).toBe(1);
    expect(pins[0]).toBe(
      `cityofstars-UniApp/claude-code-action@${bridgeRuntimePin}`,
    );
    for (const step of backendSteps) {
      expect(step.with?.agent_backend).toBe(step.id);
      expect(step.if).toContain("steps.route.outputs.run == 'true'");
      expect(step.with?.flow_id).toBe("${{ steps.route.outputs.flow }}");
      expect(step.with?.publication_concurrency_key).toBe(
        "${{ inputs.publication_concurrency_key }}",
      );
      expect(step.with?.max_parallel_nodes).toBe(
        "${{ inputs.max_parallel_nodes }}",
      );
      expect(step.with?.prompt).toBeUndefined();
      for (const name of legacyInputs) {
        expect(step.with?.[name]).toBeUndefined();
      }
    }
  });

  test("maps role secrets explicitly", () => {
    expect(Object.keys(reusableSecrets).sort()).toEqual([
      "codebuddy_api_key",
      "codex_main_api_key",
      "codex_subagent_api_key",
    ]);
  });

  test("keeps every backend step on the firewall runner", () => {
    expect(reusableJob?.["runs-on"]).toBe("ubuntu-24.04-firewall");
    expect(reusableJob?.permissions).toMatchObject({
      contents: "read",
      issues: "write",
      "pull-requests": "write",
    });
  });

  test("preserves the prompt input while event routing owns the actual prompt", () => {
    const select = reusableSteps.find((step) => step.id === "select");
    expect(routeStep().env?.PROMPT).toBeUndefined();
    expect(select?.env?.PROMPT).toBeUndefined();
    expect(select?.run).not.toContain("prompt is required");
    for (const step of backendSteps) expect(step.with?.prompt).toBeUndefined();
  });

  test("routes PR-opened and leading comment events to their public flows", () => {
    expect(
      route({
        EVENT_NAME: "pull_request",
        EVENT_ACTION: "opened",
        IS_PULL_REQUEST_COMMENT: "false",
        COMMENT_BODY: "",
        REQUESTED_FLOW_ID: "",
        PUBLICATION_CONCURRENCY_KEY: "publication-key",
      }),
    ).toEqual({ run: "true", flow: "pr-review" });

    expect(
      route({
        EVENT_NAME: "issue_comment",
        EVENT_ACTION: "created",
        IS_PULL_REQUEST_COMMENT: "false",
        COMMENT_BODY: "  \n@agent explain this",
        REQUESTED_FLOW_ID: "",
        PUBLICATION_CONCURRENCY_KEY: "",
      }),
    ).toEqual({ run: "true", flow: "comment" });

    expect(
      route({
        EVENT_NAME: "issue_comment",
        EVENT_ACTION: "created",
        IS_PULL_REQUEST_COMMENT: "true",
        COMMENT_BODY: "@agent review-pr focus on security",
        REQUESTED_FLOW_ID: "",
        PUBLICATION_CONCURRENCY_KEY: "publication-key",
      }),
    ).toEqual({ run: "true", flow: "pr-review" });

    expect(
      route({
        EVENT_NAME: "issue_comment",
        EVENT_ACTION: "created",
        IS_PULL_REQUEST_COMMENT: "true",
        COMMENT_BODY: "please ask @agent",
        REQUESTED_FLOW_ID: "",
        PUBLICATION_CONCURRENCY_KEY: "",
      }),
    ).toEqual({ run: "false" });

    for (const body of [
      "@agentic explain",
      "@Agent explain",
      "`@agent explain`",
    ]) {
      expect(
        route({
          EVENT_NAME: "issue_comment",
          EVENT_ACTION: "created",
          IS_PULL_REQUEST_COMMENT: "true",
          COMMENT_BODY: body,
          REQUESTED_FLOW_ID: "",
          PUBLICATION_CONCURRENCY_KEY: "",
        }),
      ).toEqual({ run: "false" });
    }

    for (const body of ["@agent review-pr maybe", "@agent /review-pr"]) {
      expect(
        route({
          EVENT_NAME: "issue_comment",
          EVENT_ACTION: "created",
          IS_PULL_REQUEST_COMMENT: "false",
          COMMENT_BODY: body,
          REQUESTED_FLOW_ID: "",
          PUBLICATION_CONCURRENCY_KEY: "",
        }),
      ).toEqual({ run: "true", flow: "comment" });
    }

    expect(
      route({
        EVENT_NAME: "workflow_dispatch",
        EVENT_ACTION: "",
        IS_PULL_REQUEST_COMMENT: "false",
        COMMENT_BODY: "",
        REQUESTED_FLOW_ID: "",
        PUBLICATION_CONCURRENCY_KEY: "",
      }),
    ).toEqual({ run: "false" });
  });

  test("validates requested flow and PR-review publication concurrency", () => {
    const base = {
      EVENT_NAME: "issue_comment",
      EVENT_ACTION: "created",
      IS_PULL_REQUEST_COMMENT: "false",
      COMMENT_BODY: "@agent explain this",
      PUBLICATION_CONCURRENCY_KEY: "",
    };
    expect(route({ ...base, REQUESTED_FLOW_ID: "comment" })).toEqual({
      run: "true",
      flow: "comment",
    });
    expect(() => route({ ...base, REQUESTED_FLOW_ID: "pr-review" })).toThrow();
    expect(() => route({ ...base, REQUESTED_FLOW_ID: "legacy" })).toThrow();
    expect(() =>
      route({
        ...base,
        EVENT_NAME: "pull_request",
        EVENT_ACTION: "opened",
        REQUESTED_FLOW_ID: "",
      }),
    ).toThrow();
  });
});

describe("repository Agent entry points", () => {
  test("ordinary Issue comments have no legacy direct step", () => {
    expect(comment.on?.issues).toBeUndefined();
    const steps = (comment.jobs?.["issue-comment"]?.steps ?? []) as Step[];
    expect(steps.some((step) => step.id === "claude-legacy")).toBe(false);
    for (const step of steps) {
      for (const name of legacyInputs) {
        expect(step.with?.[name]).toBeUndefined();
      }
    }
  });

  test("PR review uses the read-only managed path", () => {
    const steps = (review.jobs?.["review-ci-success"]?.steps ?? []) as Step[];
    const agents = steps.filter((step) => step.with?.flow_id === "pr-review");
    expect(agents.map((step) => step.with?.agent_backend)).toEqual([
      "codex",
      "codebuddy",
    ]);
    for (const agent of agents) {
      expect(agent.with?.managed_cli).toBeUndefined();
      expect(agent.with?.claude_args).toBeUndefined();
    }
  });
});

describe("caller example", () => {
  test("uses the event-routed interface with matching publication concurrency", () => {
    expect(caller.on).toMatchObject({
      pull_request: { types: ["opened"] },
      issue_comment: { types: ["created"] },
    });
    expect(caller.concurrency?.["cancel-in-progress"]).toBe(false);
    const withValues = caller.jobs?.agent?.with ?? {};
    expect(caller.jobs?.agent?.uses).toBe(
      `cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@${finalCallerPin}`,
    );
    expect(withValues.prompt).toBeUndefined();
    expect(withValues.flow_id).toBeUndefined();
    expect(withValues.publication_concurrency_key).toBe(
      caller.concurrency?.group,
    );
  });

  test("passes only managed inputs and secrets", () => {
    const withValues = caller.jobs?.agent?.with ?? {};
    for (const name of legacyInputs) {
      expect(withValues[name]).toBeUndefined();
    }
    const secrets = caller.jobs?.agent?.secrets ?? {};
    expect(Object.keys(secrets).sort()).toEqual([
      "codebuddy_api_key",
      "codex_main_api_key",
      "codex_subagent_api_key",
    ]);
  });
});

function selectBackend(overrides: Partial<Record<string, string>>) {
  const run = reusableSteps.find((step) => step.id === "select")?.run;
  const python = run?.match(/python3 - <<'PY'\n([\s\S]*?)\nPY\s*$/)?.[1];
  if (!python) throw new Error("missing inline Python backend selector");
  const directory = mkdtempSync(join(tmpdir(), "reusable-backend-"));
  const output = join(directory, "output");
  writeFileSync(output, "", "utf8");
  try {
    const result = spawnSync(
      process.platform === "win32" ? "python" : "python3",
      ["-c", python],
      {
        env: {
          ...process.env,
          AGENT_BACKEND_CHOICE: "",
          REPOSITORY_DEFAULT_BACKEND: "",
          CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
          CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
          CODEBUDDY_MODEL: "codebuddy-test",
          CODEBUDDY_INTERNET_ENVIRONMENT: "external",
          ...overrides,
          GITHUB_OUTPUT: output,
        },
        encoding: "utf8",
      },
    );
    expect(result.error).toBeUndefined();
    const outputs = readFileSync(output, "utf8")
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      });
    return {
      status: result.status,
      stderr: result.stderr,
      outputs: Object.fromEntries(outputs),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("reusable backend selection", () => {
  const codexOutputs = {
    backend: "codex",
    model: "",
    main_model: "allin-ai/gpt-6.2-sol",
    subagent_model: "opencode/deepseek-v4.1-flash",
  };
  const codebuddyOutputs = {
    backend: "codebuddy",
    model: "codebuddy-test",
    main_model: "",
    subagent_model: "",
    codebuddy_internet_environment: "external",
  };

  test.each([
    ["codex", "codebuddy", codexOutputs],
    ["codebuddy", "codex", codebuddyOutputs],
    ["repository-default", "codebuddy", codebuddyOutputs],
    ["repository-default", "codex", codexOutputs],
    ["repository-default", "", codexOutputs],
    ["", "", codexOutputs],
  ] as const)(
    "accepts explicit %j and repository default %j",
    (choice, defaultBackend, outputs) => {
      const result = selectBackend({
        AGENT_BACKEND_CHOICE: choice,
        REPOSITORY_DEFAULT_BACKEND: defaultBackend,
      });
      expect(result).toEqual({ status: 0, stderr: "", outputs });
    },
  );

  test.each(["claude", "fake"])(
    "rejects %s as an explicit or repository default backend",
    (backend) => {
      for (const [choice, defaultBackend] of [
        [backend, ""],
        ["repository-default", backend],
      ]) {
        const result = selectBackend({
          AGENT_BACKEND_CHOICE: choice,
          REPOSITORY_DEFAULT_BACKEND: defaultBackend,
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("codex, codebuddy");
        expect(result.outputs).toEqual({});
      }
    },
  );
});
