import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

/**
 * Offline checks for the reusable agent workflow and its caller example.
 *
 * The backend selector is inline Python in the workflow file, because a script
 * in this repository does not exist in the caller's checkout. The tests below
 * extract that block from the YAML and run it, so the workflow and its table
 * tests share one implementation instead of a copy.
 */

type Step = {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly env?: Record<string, unknown>;
  readonly run?: string;
};

type Job = {
  readonly if?: string;
  readonly needs?: string;
  readonly "runs-on"?: string;
  readonly permissions?: Record<string, unknown>;
  readonly outputs?: Record<string, string>;
  readonly steps?: Step[];
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly secrets?: Record<string, unknown>;
};

type CallInput = {
  readonly type?: string;
  readonly required?: boolean;
  readonly default?: string | boolean;
  readonly description?: unknown;
};

type CallContract = {
  readonly inputs?: Record<string, CallInput>;
  readonly secrets?: Record<string, unknown>;
  readonly outputs?: Record<string, { readonly value?: string }>;
};

type Workflow = {
  readonly on?: Record<string, unknown>;
  readonly permissions?: Record<string, unknown>;
  readonly jobs?: Record<string, Job>;
};

const ENGINE_PATH = ".github/workflows/agent-run.yml";
const COMMENT_WORKFLOW_PATH = ".github/workflows/claude.yml";
const REVIEW_WORKFLOW_PATH = ".github/workflows/claude-review.yml";
const EXAMPLE_PATH = "examples/agent-run.yml";
const EGRESS_POLICY_PATH = ".github/egress-firewall.yaml";
const CONTINUATION = /^cityofstars-UniApp\/claude-code-action@[0-9a-f]{40}$/;
const REUSABLE =
  /^cityofstars-UniApp\/claude-code-action\/\.github\/workflows\/agent-run\.yml@[0-9a-f]{40}$/;

const SOURCE_INPUTS = [
  "agent_args",
  "agent_backend",
  "agent_config",
  "claude_main_model",
  "claude_subagent_model",
  "codebuddy_internet_environment",
  "codebuddy_model",
  "codex_main_model",
  "codex_subagent_model",
  "diagnostic_mode",
  "install_policy",
  "prompt",
  "repository_default_backend",
  "timeout_seconds",
] as const;

const SOURCE_SECRETS = [
  "claude_main_api_key",
  "claude_subagent_api_key",
  "codebuddy_api_key",
  "codex_main_api_key",
  "codex_subagent_api_key",
] as const;

// The example maps the Claude gateway separately from standard model auth.
// GitHub access needs no caller secret.
const EXAMPLE_SECRETS = [
  "claude_main_api_key",
  "claude_subagent_api_key",
  "codebuddy_api_key",
  "codex_main_api_key",
  "codex_subagent_api_key",
] as const;

const SOURCE_OUTPUTS = [
  "backend",
  "branch_name",
  "conclusion",
  "run_status",
  "session_id",
] as const;

function defined<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`missing ${what}`);
  }
  return value;
}

function readWorkflow(path: string): Workflow {
  const text = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  return Bun.YAML.parse(text) as Workflow;
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Reads a file from a commit in this repository's object database. A shallow
 * checkout only carries the commit it checked out, so an object it does not
 * have returns undefined instead of throwing.
 */
function commitFile(commit: string, path: string): string | undefined {
  const result = spawnSync("git", ["show", `${commit}:${path}`], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return result.status === 0 ? result.stdout : undefined;
}

/** A shallow checkout cannot read a pinned commit it did not check out. */
function isShallowRepository(): boolean {
  const result = spawnSync("git", ["rev-parse", "--is-shallow-repository"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return result.stdout.trim() === "true";
}

const SHALLOW_CHECKOUT = isShallowRepository();

const engine = readWorkflow(ENGINE_PATH);
const commentWorkflow = readWorkflow(COMMENT_WORKFLOW_PATH);
const example = readWorkflow(EXAMPLE_PATH);
const engineText = readFileSync(
  new URL(`../${ENGINE_PATH}`, import.meta.url),
  "utf8",
);
const commentWorkflowText = readFileSync(
  new URL(`../${COMMENT_WORKFLOW_PATH}`, import.meta.url),
  "utf8",
);
const exampleText = readFileSync(
  new URL(`../${EXAMPLE_PATH}`, import.meta.url),
  "utf8",
);
const egressPolicyText = readFileSync(
  new URL(`../${EGRESS_POLICY_PATH}`, import.meta.url),
  "utf8",
);

/**
 * Whether a commit in this repository already carries the engine workflow.
 * Until one does, no revision can satisfy a caller that pins it, so the pin's
 * target is only checkable once the workflow is committed.
 */
const ENGINE_COMMITTED = commitFile("HEAD", ENGINE_PATH) !== undefined;

const call = defined(
  engine.on?.["workflow_call"] as CallContract | undefined,
  "workflow_call",
);

function engineJob(): Job {
  return defined(defined(engine.jobs, "jobs")["agent-run"], "job agent-run");
}

function engineSteps(): Step[] {
  return defined(engineJob().steps, "job steps");
}

function step(id: string): Step {
  return defined(
    engineSteps().find((candidate) => candidate.id === id),
    `step '${id}'`,
  );
}

function commentStep(id: string): Step {
  const job = defined(
    defined(commentWorkflow.jobs, "comment workflow jobs")["claude"],
    "comment workflow job 'claude'",
  );
  return defined(
    defined(job.steps, "comment workflow steps").find(
      (candidate) => candidate.id === id,
    ),
    `comment workflow step '${id}'`,
  );
}

function exampleJob(): Job {
  return defined(
    defined(example.jobs, "example jobs")["agent"],
    "example job 'agent'",
  );
}

function exampleRevision(): string {
  const uses = defined(exampleJob().uses, "example uses");
  const separator = uses.indexOf("@");
  return separator === -1 ? "" : uses.slice(separator + 1);
}

function stringWith(target: Step, name: string): string | undefined {
  const value = target.with?.[name];
  return typeof value === "string" ? value : undefined;
}

function stringEnv(target: Step, name: string): string | undefined {
  const value = target.env?.[name];
  return typeof value === "string" ? value : undefined;
}

const ACTION_STEP_IDS = ["claude", "codex", "codebuddy"] as const;

/** The same commit pins every action step in the engine workflow. */
function pinnedRevision(): string {
  const refs = ACTION_STEP_IDS.map((id) =>
    defined(step(id).uses, `'uses' of step '${id}'`),
  );
  for (const ref of refs) {
    expect(ref).toMatch(CONTINUATION);
  }
  expect(new Set(refs).size).toBe(1);
  return defined(refs[0], "pinned revision").split("@")[1] as string;
}

// ---------------------------------------------------------------------------
// The inline selector
// ---------------------------------------------------------------------------

let cachedSelector: string | undefined;

function selectorSource(): string {
  if (cachedSelector !== undefined) {
    return cachedSelector;
  }
  const run = defined(step("select").run, "run script of step 'select'");
  const match = run.match(/^python3 - <<'PY'\n([\s\S]*?)\nPY\n?$/);
  if (match === null) {
    throw new Error(
      "the 'select' step must be a single inline 'python3 - <<PY' block",
    );
  }
  cachedSelector = defined(match[1], "python body of step 'select'");
  return cachedSelector;
}

/**
 * Environment names the selector reads. The harness removes them from the
 * inherited environment so a host value cannot change a case.
 */
const SELECTOR_ENV = [
  "AGENT_BACKEND_CHOICE",
  "REPOSITORY_DEFAULT_BACKEND",
  "INSTALL_POLICY",
  "AGENT_CONFIG",
  "AGENT_ARGS",
  "PROMPT",
  "CLAUDE_MAIN_MODEL",
  "CLAUDE_SUBAGENT_MODEL",
  "CODEX_MAIN_MODEL",
  "CODEX_SUBAGENT_MODEL",
  "CODEBUDDY_MODEL",
  "CODEBUDDY_INTERNET_ENVIRONMENT",
] as const;

type SelectorResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputs: Record<string, string>;
};

function parseOutputs(text: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    const separator = line.indexOf("=");
    if (separator <= 0) {
      throw new Error(`unexpected GITHUB_OUTPUT line: ${line}`);
    }
    entries[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return entries;
}

/** Runs the selector exactly as the workflow step does, in a temp directory. */
function runSelector(values: Record<string, string>): SelectorResult {
  const interpreter = Bun.which("python3") ?? Bun.which("python");
  if (interpreter === null) {
    throw new Error("testing the selector needs a python3 interpreter");
  }
  const dir = mkdtempSync(join(tmpdir(), "agent-select-"));
  try {
    const script = join(dir, "select.py");
    writeFileSync(script, selectorSource());
    const outputFile = join(dir, "github-output.txt");
    writeFileSync(outputFile, "");

    const hostEnvironment = new Set<string>([...SELECTOR_ENV, "GITHUB_OUTPUT"]);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value === undefined || hostEnvironment.has(name)) continue;
      env[name] = value;
    }
    env.GITHUB_OUTPUT = outputFile;
    env.PROMPT = "Summarize the repository README.";
    env.INSTALL_POLICY = "auto";
    env.AGENT_ARGS = "[]";
    env.CODEBUDDY_INTERNET_ENVIRONMENT = "internal";
    Object.assign(env, values);

    const result = spawnSync(interpreter, [script], {
      cwd: dir,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    if (result.error) throw result.error;
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      outputs: parseOutputs(readFileSync(outputFile, "utf8")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Selector behaviour: precedence, defaults and per-backend isolation
// ---------------------------------------------------------------------------

const SELECTED_CASES: ReadonlyArray<{
  readonly name: string;
  readonly env: Record<string, string>;
  readonly expected: Record<string, string>;
}> = [
  {
    name: "selects equal Codex main and subagent models",
    env: {
      AGENT_BACKEND_CHOICE: "codex",
      CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
      CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
    },
    expected: {
      backend: "codex",
      model: "",
      main_model: "opencode/deepseek-v4.1-flash",
      subagent_model: "opencode/deepseek-v4.1-flash",
    },
  },
  {
    name: "selects distinct codex main and subagent models",
    env: {
      AGENT_BACKEND_CHOICE: "codex",
      CODEX_MAIN_MODEL: "allin-ai/gpt-6.2-sol",
      CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
    },
    expected: {
      backend: "codex",
      model: "",
      main_model: "allin-ai/gpt-6.2-sol",
      subagent_model: "opencode/deepseek-v4.1-flash",
    },
  },
  {
    name: "selects equal Claude main and subagent models",
    env: {
      AGENT_BACKEND_CHOICE: "claude",
      CLAUDE_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
      CLAUDE_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
    },
    expected: {
      backend: "claude",
      model: "",
      main_model: "opencode/deepseek-v4.1-flash",
      subagent_model: "opencode/deepseek-v4.1-flash",
    },
  },
  {
    name: "resolves repository-default to CodeBuddy and keeps its native model",
    env: {
      AGENT_BACKEND_CHOICE: "repository-default",
      REPOSITORY_DEFAULT_BACKEND: "codebuddy",
      CODEBUDDY_MODEL: "codebuddy-model",
    },
    expected: {
      backend: "codebuddy",
      model: "codebuddy-model",
      main_model: "",
      subagent_model: "",
      codebuddy_internet_environment: "internal",
    },
  },
];

describe("reusable workflow backend selector", () => {
  for (const { name, env, expected } of SELECTED_CASES) {
    test(name, () => {
      const result = runSelector(env);

      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.outputs).toEqual({
        ...expected,
        install_policy: "auto",
      });
      expect(result.stdout).toContain(`Selected backend: ${expected.backend}`);
    });
  }

  test("never echoes the prompt, which reaches the action as an input", () => {
    const prompt = "S3CR3T-prompt-value";
    const selected = runSelector({ PROMPT: prompt });
    const rejected = runSelector({
      PROMPT: prompt,
      AGENT_BACKEND_CHOICE: "gpt",
    });

    for (const result of [selected, rejected]) {
      expect(result.stdout).not.toContain(prompt);
      expect(result.stderr).not.toContain(prompt);
    }
  });

  test("never repeats a rejected value, which could form a log command", () => {
    const rejected = "gpt::add-mask::S3CR3T";
    const cases: ReadonlyArray<Record<string, string>> = [
      { AGENT_BACKEND_CHOICE: rejected },
      { REPOSITORY_DEFAULT_BACKEND: rejected },
    ];

    for (const env of cases) {
      const result = runSelector(env);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("::error::");
      expect(result.stderr).toContain("must be");
      expect(result.stderr).not.toContain(rejected);
      expect(result.stderr).not.toContain("S3CR3T");
    }
  });

  test("validates the repository default only when the run adopts it", () => {
    const result = runSelector({
      AGENT_BACKEND_CHOICE: "claude",
      CLAUDE_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
      CLAUDE_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      REPOSITORY_DEFAULT_BACKEND: "claude-code",
    });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.outputs).toEqual({
      backend: "claude",
      model: "",
      main_model: "opencode/deepseek-v4.1-flash",
      subagent_model: "opencode/deepseek-v4.1-flash",
      install_policy: "auto",
    });
  });

  const REJECTED_CASES: ReadonlyArray<{
    readonly name: string;
    readonly env: Record<string, string>;
    readonly message: RegExp;
  }> = [
    {
      name: "rejects an unknown single-run backend",
      env: { AGENT_BACKEND_CHOICE: "gpt" },
      message:
        /agent_backend must be 'repository-default' or one of claude, codex, codebuddy/,
    },
    {
      name: "rejects an unknown repository default backend",
      env: {
        AGENT_BACKEND_CHOICE: "repository-default",
        REPOSITORY_DEFAULT_BACKEND: "claude-code",
      },
      message: /the repository default backend must be empty or one of/,
    },
    {
      name: "rejects repository-default written into the repository variable",
      env: {
        AGENT_BACKEND_CHOICE: "repository-default",
        REPOSITORY_DEFAULT_BACKEND: "repository-default",
      },
      message: /the repository default backend must be empty or one of/,
    },
    {
      name: "requires a Codex main model",
      env: {
        AGENT_BACKEND_CHOICE: "codex",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      },
      message: /codex_main_model must be a provider\/model reference/,
    },
    {
      name: "requires a Codex subagent model",
      env: {
        AGENT_BACKEND_CHOICE: "codex",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
      },
      message: /codex_subagent_model must be a provider\/model reference/,
    },
    {
      name: "requires a Claude main model",
      env: {
        AGENT_BACKEND_CHOICE: "claude",
        CLAUDE_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      },
      message: /claude_main_model must be a provider\/model reference/,
    },
    {
      name: "requires a Claude subagent model",
      env: {
        AGENT_BACKEND_CHOICE: "claude",
        CLAUDE_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
      },
      message: /claude_subagent_model must be a provider\/model reference/,
    },
    {
      name: "rejects a caller-supplied managed Codex config",
      env: {
        AGENT_BACKEND_CHOICE: "codex",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
        AGENT_CONFIG: ".github/agent.json",
      },
      message: /agent_config is not supported for managed runs/,
    },
    {
      name: "rejects a caller-supplied managed Claude config",
      env: {
        AGENT_BACKEND_CHOICE: "claude",
        CLAUDE_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
        CLAUDE_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
        AGENT_CONFIG: ".github/agent.json",
      },
      message: /agent_config is not supported for managed runs/,
    },
    {
      name: "rejects arbitrary managed CodeBuddy arguments",
      env: {
        AGENT_BACKEND_CHOICE: "codebuddy",
        AGENT_ARGS: '["--dangerously-skip-permissions"]',
      },
      message: /agent_args is not supported for managed runs/,
    },
    {
      name: "rejects malformed managed arguments instead of falling back",
      env: {
        AGENT_BACKEND_CHOICE: "codex",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
        AGENT_ARGS: "not-json",
      },
      message: /agent_args is not supported for managed runs/,
    },
    {
      name: "rejects a preinstalled policy for the managed workflow",
      env: {
        AGENT_BACKEND_CHOICE: "codex",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
        INSTALL_POLICY: "preinstalled",
      },
      message: /install_policy must be 'auto' or 'managed'/,
    },
    {
      name: "rejects a newline in the selected main model",
      env: {
        AGENT_BACKEND_CHOICE: "codex",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash\nbackend=claude",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      },
      message: /codex_main_model must not contain NUL, CR or LF/,
    },
    {
      name: "rejects a trailing CRLF on the selected subagent model",
      env: {
        AGENT_BACKEND_CHOICE: "codex",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash\r\n",
      },
      message: /codex_subagent_model must not contain NUL, CR or LF/,
    },
    {
      name: "rejects a trailing CRLF instead of trimming it away",
      env: { AGENT_BACKEND_CHOICE: "codex\r\n" },
      message: /agent_backend must not contain NUL, CR or LF/,
    },
    {
      name: "rejects a trailing CRLF on the adopted repository default",
      env: { REPOSITORY_DEFAULT_BACKEND: "codex\r\n" },
      message: /repository_default_backend must not contain NUL, CR or LF/,
    },
    {
      name: "requires a prompt for a manual run",
      env: {
        PROMPT: "   ",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      },
      message: /prompt is required for an agent run/,
    },
    {
      name: "refuses to run outside a GitHub Actions job",
      env: {
        GITHUB_OUTPUT: "",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      },
      message: /GITHUB_OUTPUT is not set/,
    },
  ];

  test("accepts a multi-line prompt, which only the action may rewrite", () => {
    const result = runSelector({
      PROMPT: "First line.\nSecond line.\n",
      CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
      CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
    });

    expect(result.status).toBe(0);
    expect(result.outputs["backend"]).toBe("codex");
    expect(result.stdout).not.toContain("First line.");
  });

  for (const { name, env, message } of REJECTED_CASES) {
    test(name, () => {
      const result = runSelector(env);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(message);
      expect(result.stderr).toContain("::error::");
      // A rejected run publishes no backend, so every conditional step stays skipped.
      expect(result.outputs).toEqual({});
    });
  }

  test("ignores another backend's values while still validating the selected one", () => {
    const result = runSelector({
      AGENT_BACKEND_CHOICE: "claude",
      CLAUDE_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
      CLAUDE_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
      CODEX_MAIN_MODEL: "bad\nvalue",
    });

    expect(result.status).toBe(0);
    expect(result.outputs).toEqual({
      backend: "claude",
      model: "",
      main_model: "opencode/deepseek-v4.1-flash",
      subagent_model: "opencode/deepseek-v4.1-flash",
      install_policy: "auto",
    });
  });

  test("accepts auto and managed policies with an empty managed argument list", () => {
    for (const installPolicy of ["auto", "managed"]) {
      const result = runSelector({
        AGENT_BACKEND_CHOICE: "codex",
        CODEX_MAIN_MODEL: "opencode/deepseek-v4.1-flash",
        CODEX_SUBAGENT_MODEL: "opencode/deepseek-v4.1-flash",
        INSTALL_POLICY: installPolicy,
        AGENT_ARGS: " [ ] ",
      });

      expect(result.status).toBe(0);
      expect(result.outputs).toEqual({
        backend: "codex",
        model: "",
        main_model: "opencode/deepseek-v4.1-flash",
        subagent_model: "opencode/deepseek-v4.1-flash",
        install_policy: installPolicy,
      });
    }
  });

  test("does not apply the Claude model limit to a codebuddy model", () => {
    const result = runSelector({
      AGENT_BACKEND_CHOICE: "codebuddy",
      CODEBUDDY_MODEL: "gpt-4",
    });

    expect(result.status).toBe(0);
    expect(result.outputs["model"]).toBe("gpt-4");
  });
});

// ---------------------------------------------------------------------------
// Comment workflow routing
// ---------------------------------------------------------------------------

describe("comment workflow backend routing", () => {
  test("selects every ordinary Issue backend and validates the literal variable", () => {
    const select = commentStep("select");

    expect(select.if).toBe(
      "github.event_name == 'issue_comment' && github.event.issue.pull_request == null",
    );
    expect(stringEnv(select, "AGENT_BACKEND")).toBe(
      "${{ vars.AGENT_BACKEND }}",
    );
    expect(select.run).toContain('backend="${AGENT_BACKEND:-codex}"');
    expect(select.run).toContain("claude|codex|codebuddy");
    expect(select.run).toContain(
      "AGENT_BACKEND must be empty or one of claude, codex, codebuddy.",
    );
    expect(select.run).toContain(
      'echo "backend=${backend}" >> "$GITHUB_OUTPUT"',
    );
  });

  test("routes ordinary Issues through the managed Claude model roles", () => {
    const claude = commentStep("claude");
    const job = defined(
      defined(commentWorkflow.jobs, "comment workflow jobs")["claude"],
      "comment workflow job 'claude'",
    );

    expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
    expect(job.if).toContain("github.event.pull_request == null");
    expect(job.if).toContain("github.event.issue.pull_request == null");
    expect(claude.if).toBe(
      "github.event_name == 'issue_comment' && github.event.issue.pull_request == null && steps.select.outputs.backend == 'claude'",
    );
    expect(stringWith(claude, "agent_backend")).toBe("claude");
    expect(stringWith(claude, "managed_cli")).toBe("true");
    expect(stringWith(claude, "claude_main_model")).toBe(
      "${{ vars.CLAUDE_MAIN_MODEL }}",
    );
    expect(stringWith(claude, "claude_subagent_model")).toBe(
      "${{ vars.CLAUDE_SUBAGENT_MODEL }}",
    );
    expect(stringWith(claude, "claude_main_api_key")).toBe(
      "${{ secrets.CLAUDE_MAIN_API_KEY }}",
    );
    expect(stringWith(claude, "claude_subagent_api_key")).toBe(
      "${{ secrets.CLAUDE_SUBAGENT_API_KEY }}",
    );
    expect(stringWith(claude, "claude_args")).toContain(
      "--permission-mode auto",
    );
    expect(JSON.stringify(claude)).not.toMatch(/anthropic_api_key|oauth_token/);
  });

  test("keeps opened and assigned Issue events on the legacy Claude path", () => {
    const job = defined(
      defined(commentWorkflow.jobs, "comment workflow jobs")["claude"],
      "comment workflow job 'claude'",
    );
    const legacy = defined(
      defined(job.steps, "comment workflow steps").find(
        (candidate) => candidate.id === "claude-legacy",
      ),
      "legacy Claude step",
    );

    expect(legacy.if).toBe("github.event_name == 'issues'");
    expect(legacy.with).toMatchObject({
      agent_backend: "claude",
      trigger_phrase: "@agent",
      anthropic_api_key: "${{ secrets.ANTHROPIC_API_KEY }}",
      claude_code_oauth_token: "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
    });
    expect(stringWith(legacy, "managed_cli")).toBeUndefined();
    expect(stringWith(legacy, "claude_args")).toContain(
      "--permission-mode auto",
    );
  });

  for (const [mode, workflow, jobName] of [
    ["mention", commentWorkflow, "pr-mention"],
    ["review", readWorkflow(REVIEW_WORKFLOW_PATH), "review"],
  ] as const) {
    test(`routes PR ${mode} through the same-repository managed job`, () => {
      const job = defined(workflow.jobs?.[jobName], jobName);
      expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
      expect(job.permissions).toEqual({
        contents: "read",
        "pull-requests": "write",
      });
      if (mode === "mention") {
        expect(job.needs).toBe("fork-check");
        expect(job.if).toContain(
          "needs.fork-check.outputs.run-claude == 'true'",
        );
        expect(workflow.jobs?.["fork-check"]?.steps?.[0]?.run).toContain(
          ".head.repo.id == .base.repo.id",
        );
      } else {
        expect(workflow.on?.["pull_request"]).toEqual({ types: ["opened"] });
        expect(job.if).toBe(
          "github.event.pull_request.head.repo.full_name == github.repository",
        );
      }

      const steps = defined(job.steps, `${jobName} steps`);
      expect(steps.find((step) => step.id === "select")?.run).toContain(
        'backend="${AGENT_BACKEND:-codex}"',
      );
      const checkout = steps.find((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      expect(checkout?.with).toEqual({
        ref: "${{ github.event.repository.default_branch }}",
        "fetch-depth": 1,
        "persist-credentials": false,
      });
      for (const id of ["claude", "codex", "codebuddy"] as const) {
        const backend = defined(
          steps.find((step) => step.id === id),
          id,
        );
        expect(backend.if).toBe(`steps.select.outputs.backend == '${id}'`);
        expect(backend.with).toMatchObject({
          agent_backend: id,
          managed_cli: "true",
          managed_pr: mode,
        });
        expect(stringWith(backend, "prompt")).toBeUndefined();
        expect(stringWith(backend, "trigger_phrase")).toBe(
          mode === "mention" ? "@agent" : undefined,
        );
        if (id === "claude") {
          expect(backend.with).toMatchObject({
            claude_args: "--permission-mode auto",
            claude_main_model: "${{ vars.CLAUDE_MAIN_MODEL }}",
            claude_subagent_model: "${{ vars.CLAUDE_SUBAGENT_MODEL }}",
            claude_main_api_key: "${{ secrets.CLAUDE_MAIN_API_KEY }}",
            claude_subagent_api_key: "${{ secrets.CLAUDE_SUBAGENT_API_KEY }}",
          });
          expect(JSON.stringify(backend)).not.toMatch(
            /anthropic_|ANTHROPIC_|oauth_token/,
          );
        } else if (id === "codex") {
          expect(backend.with).toMatchObject({
            codex_main_model: "${{ vars.CODEX_MAIN_MODEL }}",
            codex_subagent_model: "${{ vars.CODEX_SUBAGENT_MODEL }}",
            codex_main_api_key: "${{ secrets.CODEX_MAIN_API_KEY }}",
            codex_subagent_api_key: "${{ secrets.CODEX_SUBAGENT_API_KEY }}",
          });
          expect(stringWith(backend, "model")).toBeUndefined();
          expect(JSON.stringify(backend)).not.toMatch(/claude_|CLAUDE_/);
        } else {
          expect(stringWith(backend, "model")).toBe(
            "${{ vars.CODEBUDDY_MODEL }}",
          );
          expect(stringWith(backend, "codebuddy_api_key")).toBe(
            "${{ secrets.CODEBUDDY_API_KEY }}",
          );
        }
      }
    });
  }

  test("does not expose one backend's model credentials to another step", () => {
    const claude = JSON.stringify(commentStep("claude"));
    const codex = JSON.stringify(commentStep("codex"));
    const codebuddy = JSON.stringify(commentStep("codebuddy"));

    expect(claude).not.toContain("CODEX_MAIN_API_KEY");
    expect(claude).not.toContain("CODEX_SUBAGENT_API_KEY");
    expect(claude).not.toContain("CODEBUDDY_API_KEY");
    expect(codex).not.toContain("CLAUDE_MAIN_API_KEY");
    expect(codex).not.toContain("CLAUDE_SUBAGENT_API_KEY");
    expect(codex).not.toContain("CODEBUDDY_API_KEY");
    expect(codebuddy).not.toContain("CLAUDE_MAIN_API_KEY");
    expect(codebuddy).not.toContain("CODEX_MAIN_API_KEY");
  });
  test("keeps the firewall allow list in enforce mode and allows both backend APIs", () => {
    expect(egressPolicyText).toMatch(/^mode: enforce$/m);
    expect(egressPolicyText).toContain("  - api.openai.com");
    expect(egressPolicyText).toContain("  - www.codebuddy.ai");
    expect(commentWorkflowText).toContain("ubuntu-24.04-firewall");
  });
});

// ---------------------------------------------------------------------------
// Workflow structure and hardening-relevant arguments
// ---------------------------------------------------------------------------

describe("reusable agent workflow", () => {
  test("is callable only, so it never runs on its own", () => {
    expect(Object.keys(engine.on ?? {})).toEqual(["workflow_call"]);
    expect(engine.on?.["workflow_dispatch"]).toBeUndefined();
    expect(engine.on?.["pull_request"]).toBeUndefined();
    expect(engine.on?.["pull_request_target"]).toBeUndefined();
  });

  test("declares the caller inputs, with the documented defaults", () => {
    const inputs = defined(call.inputs, "workflow_call inputs");

    expect(Object.keys(inputs).sort()).toEqual([...SOURCE_INPUTS]);
    for (const name of SOURCE_INPUTS) {
      expect(inputs[name]?.type).toBe("string");
    }
    for (const name of SOURCE_INPUTS) {
      const description = inputs[name]?.description;
      expect(typeof description).toBe("string");
      expect((description as string).trim()).not.toBe("");
      expect(description as string).not.toMatch(/[\r\n]/);
      expect((description as string).length).toBeLessThanOrEqual(300);
    }
    expect(inputs["agent_backend"]?.default).toBe("repository-default");
    expect(inputs["prompt"]?.required).toBe(true);
    expect(stringEnv(step("select"), "REPOSITORY_DEFAULT_BACKEND")).toBe(
      "${{ vars.AGENT_BACKEND || inputs.repository_default_backend }}",
    );
    for (const name of [
      "repository_default_backend",
      "agent_config",
      "install_policy",
      "agent_args",
      "timeout_seconds",
      "claude_main_model",
      "claude_subagent_model",
      "codex_main_model",
      "codex_subagent_model",
      "codebuddy_model",
    ]) {
      expect(inputs[name]?.default).toBeDefined();
      expect(inputs[name]?.required).not.toBe(true);
    }
  });
  test("maps each provider secret only to its selected Action step", () => {
    const secrets = defined(call.secrets, "workflow_call secrets");

    expect(Object.keys(secrets).sort()).toEqual([...SOURCE_SECRETS]);
    expect(JSON.stringify(engine.jobs)).not.toContain("inherit");
    for (const role of ["main", "subagent"]) {
      const key = `codex_${role}_api_key`;
      expect(stringWith(step("codex"), key)).toBe(`\${{ secrets.${key} }}`);
      expect(stringWith(step("claude"), key)).toBeUndefined();
      expect(stringWith(step("codebuddy"), key)).toBeUndefined();
    }
    for (const role of ["main", "subagent"]) {
      const key = `claude_${role}_api_key`;
      expect(stringWith(step("claude"), key)).toBe(`\${{ secrets.${key} }}`);
      expect(stringWith(step("codex"), key)).toBeUndefined();
      expect(stringWith(step("codebuddy"), key)).toBeUndefined();
    }
    expect(stringWith(step("codebuddy"), "codebuddy_api_key")).toBe(
      "${{ secrets.codebuddy_api_key }}",
    );
    expect(stringWith(step("claude"), "codebuddy_api_key")).toBeUndefined();
    expect(stringWith(step("codex"), "codebuddy_api_key")).toBeUndefined();
    for (const id of ["claude", "codex", "codebuddy"] as const) {
      expect(stringWith(step(id), "github_token")).toBeUndefined();
    }
    expect(secrets["anthropic_api_key"]).toBeUndefined();
    expect(secrets["claude_code_oauth_token"]).toBeUndefined();
    expect(secrets["codex_api_key"]).toBeUndefined();
  });
  test("publishes non-sensitive scalars only", () => {
    const outputs = defined(call.outputs, "workflow_call outputs");

    expect(Object.keys(outputs).sort()).toEqual([...SOURCE_OUTPUTS]);
    for (const name of SOURCE_OUTPUTS) {
      expect(outputs[name]?.value).toBe(
        `\${{ jobs.agent-run.outputs.${name} }}`,
      );
    }
    for (const name of [
      "github_token",
      "result_file",
      "events_file",
      "native_execution_file",
      "execution_file",
      "structured_output",
    ]) {
      expect(Object.keys(outputs)).not.toContain(name);
    }
    expect(
      Object.keys(defined(engineJob().outputs, "job outputs")).sort(),
    ).toEqual([...SOURCE_OUTPUTS]);
  });

  test("keeps the agent job on the egress-firewall runner with read-only permissions", () => {
    const job = engineJob();

    expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
    const permissions = defined(job.permissions, "job permissions");
    expect(Object.keys(permissions).sort()).toEqual([
      "contents",
      "pull-requests",
    ]);
    for (const value of Object.values(permissions)) {
      expect(value).toBe("read");
    }
    for (const text of [engineText, exampleText]) {
      expect(text).not.toMatch(/^\s+[a-z-]+: write$/m);
    }
  });

  test("checks the actor and fork status before checkout, then runs the action", () => {
    const steps = engineSteps();
    const position = (predicate: (candidate: Step) => boolean) =>
      steps.findIndex(predicate);

    const gate = position(
      (candidate) => candidate.name === "Check the actor and the fork status",
    );
    const select = position((candidate) => candidate.id === "select");
    const checkout = position((candidate) =>
      (candidate.uses ?? "").startsWith("actions/checkout@"),
    );
    const firstBackend = position((candidate) => candidate.id === "claude");

    expect(gate).toBe(0);
    expect(select).toBeGreaterThan(gate);
    expect(checkout).toBeGreaterThan(select);
    expect(firstBackend).toBeGreaterThan(checkout);
    expect(steps.length).toBe(7);

    const gateRun = defined(steps[gate]?.run, "run script of the gate step");
    expect(gateRun).toContain("pull requests from forks");
    expect(gateRun).toContain("--jq '.head.repo.id == .base.repo.id'");
    expect(gateRun).toContain("collaborators/${ACTOR}/permission");
    expect(gateRun).toContain("write access is required");
    expect(gateRun).toContain("exit 1");

    const checkoutStep = defined(steps[checkout], "checkout step");
    expect(checkoutStep.with?.["persist-credentials"]).toBe(false);
    expect(checkoutStep.with?.["repository"]).toBeUndefined();
  });

  test("runs the fork's action at one pinned commit and never a local path", () => {
    const revision = pinnedRevision();

    expect(revision).toHaveLength(40);
    for (const candidate of engineSteps()) {
      if (candidate.uses === undefined) continue;
      expect(candidate.uses.startsWith("./")).toBe(false);
      if (candidate.id === undefined) continue;
      expect(candidate.uses).toBe(
        `cityofstars-UniApp/claude-code-action@${revision}`,
      );
    }
  });

  test.skipIf(SHALLOW_CHECKOUT)(
    "pins the action to a commit that declares every input its steps pass",
    () => {
      const implementation = commitFile(pinnedRevision(), "action.yml");

      expect(implementation).toBeDefined();
      const source = defined(implementation, "action.yml at the pinned commit");
      const metadata = Bun.YAML.parse(source) as {
        inputs?: Record<string, unknown>;
      };
      const declared = new Set(Object.keys(metadata.inputs ?? {}));
      expect(declared.has("github_token")).toBe(false);
      expect(source).toContain("DEFAULT_WORKFLOW_TOKEN: ${{ github.token }}");

      for (const id of ACTION_STEP_IDS) {
        for (const name of Object.keys(step(id).with ?? {})) {
          expect(declared.has(name)).toBe(true);
        }
      }

      for (const name of [
        "managed_cli",
        "codex_main_model",
        "codex_subagent_model",
        "claude_main_model",
        "claude_subagent_model",
        "codebuddy_api_key",
      ]) {
        expect(declared.has(name)).toBe(true);
      }
    },
  );

  test("runs one conditional action step per backend", () => {
    for (const id of ACTION_STEP_IDS) {
      const backendStep = step(id);
      expect(backendStep.if).toBe(`steps.select.outputs.backend == '${id}'`);
      expect(stringWith(backendStep, "agent_backend")).toBe(id);
      expect(stringWith(backendStep, "prompt")).toBe("${{ inputs.prompt }}");
      expect(stringWith(backendStep, "github_token")).toBeUndefined();
    }
  });

  test.skipIf(SHALLOW_CHECKOUT)(
    "allows both gateway upstreams from the pinned Action under the repository firewall",
    () => {
      const profilePath = "src/providers/model-catalog.json";
      const profile = JSON.parse(
        defined(commitFile(pinnedRevision(), profilePath), profilePath),
      ) as {
        providers: Record<
          string,
          { protocols: { responses: { baseUrl: string } } }
        >;
      };
      const policy = Bun.YAML.parse(egressPolicyText) as {
        mode: string;
        allow: string[];
      };

      expect(policy.mode).toBe("enforce");
      expect(policy.allow).toContain(
        new URL(profile.providers["allin-ai"]!.protocols.responses.baseUrl)
          .hostname,
      );
      expect(policy.allow).toContain(
        new URL(profile.providers["opencode"]!.protocols.responses.baseUrl)
          .hostname,
      );
    },
  );

  test("gates the reusable Claude model roles and keeps auto permission mode", () => {
    const claude = step("claude");
    const args = defined(stringWith(claude, "claude_args"), "claude_args");
    const lines = args
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));

    expect(lines).toEqual(["--permission-mode auto"]);
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(claude.with).toMatchObject({
      claude_main_model: "${{ steps.select.outputs.main_model }}",
      claude_subagent_model: "${{ steps.select.outputs.subagent_model }}",
      claude_main_api_key: "${{ secrets.claude_main_api_key }}",
      claude_subagent_api_key: "${{ secrets.claude_subagent_api_key }}",
    });
    for (const name of [
      "anthropic_api_key",
      "claude_code_oauth_token",
      "claude_gateway_enabled",
      "claude_gateway_main_model",
      "model",
    ]) {
      expect(stringWith(claude, name)).toBeUndefined();
    }
  });

  test("never passes one backend's models or credentials to another backend", () => {
    const codex = step("codex");
    const claude = step("claude");
    const codebuddy = step("codebuddy");

    expect(codex.with).toMatchObject({
      codex_main_model: "${{ steps.select.outputs.main_model }}",
      codex_subagent_model: "${{ steps.select.outputs.subagent_model }}",
      codex_main_api_key: "${{ secrets.codex_main_api_key }}",
      codex_subagent_api_key: "${{ secrets.codex_subagent_api_key }}",
    });
    expect(stringWith(codex, "model")).toBeUndefined();
    expect(stringWith(codebuddy, "model")).toBe(
      "${{ steps.select.outputs.model }}",
    );
    expect(stringWith(codebuddy, "codebuddy_api_key")).toBe(
      "${{ secrets.codebuddy_api_key }}",
    );
    expect(JSON.stringify(codex)).not.toMatch(/claude_|CLAUDE_/);
    expect(JSON.stringify(claude)).not.toMatch(/codex_|CODEX_/);
    expect(JSON.stringify(codebuddy)).not.toMatch(
      /claude_|codex_|CLAUDE_|CODEX_/,
    );
    for (const backendStep of [claude, codex, codebuddy]) {
      expect(stringWith(backendStep, "agent_config")).toBeUndefined();
      expect(stringWith(backendStep, "agent_args")).toBeUndefined();
    }
  });
  test("never interpolates inputs, secrets or step outputs into a shell", () => {
    for (const candidate of engineSteps()) {
      if (typeof candidate.run !== "string") continue;
      expect(candidate.run).not.toMatch(
        /\$\{\{\s*(?:inputs|secrets|steps|needs)\./,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Caller example
// ---------------------------------------------------------------------------

describe("caller example workflow", () => {
  const callerJob = exampleJob();

  test("is a manual agent run with the documented backend choice", () => {
    expect(Object.keys(example.on ?? {})).toEqual(["workflow_dispatch"]);
    const dispatch = defined(
      example.on?.["workflow_dispatch"] as
        | { inputs?: Record<string, CallInput & { options?: string[] }> }
        | undefined,
      "workflow_dispatch",
    );
    const inputs = defined(dispatch.inputs, "workflow_dispatch inputs");

    expect(Object.keys(inputs).sort()).toEqual(["agent_backend", "prompt"]);
    expect(inputs["agent_backend"]?.type).toBe("choice");
    expect(inputs["agent_backend"]?.options).toEqual([
      "repository-default",
      "claude",
      "codex",
      "codebuddy",
    ]);
    expect(inputs["agent_backend"]?.default).toBe("repository-default");
    expect(inputs["prompt"]?.type).toBe("string");
    expect(inputs["prompt"]?.required).toBe(true);
  });

  test("pins the reusable workflow to a full commit SHA of its own", () => {
    const uses = defined(callerJob.uses, "example uses");

    expect(uses).toMatch(REUSABLE);
    // A workflow cannot pin the commit that adds itself, so the caller's
    // revision is reviewed on its own: full 40 hex, with no requirement that
    // it equal the revision the engine workflow pins its action to.
    expect(exampleRevision()).toMatch(/^[0-9a-f]{40}$/);
    expect(callerJob["runs-on"]).toBeUndefined();
  });

  test.skipIf(!ENGINE_COMMITTED)(
    "pins the reusable workflow at a commit that contains it",
    () => {
      const target = commitFile(exampleRevision(), ENGINE_PATH);
      expect(target).toBeDefined();
      const pinnedEngine = Bun.YAML.parse(
        defined(target, "engine workflow at the example's commit"),
      ) as Workflow;
      const pinnedCall = defined(
        pinnedEngine.on?.["workflow_call"] as CallContract | undefined,
        "pinned workflow_call",
      );
      expect(pinnedCall.secrets?.github_token).toBeUndefined();
      for (const name of Object.keys(
        defined(callerJob.secrets, "example secrets"),
      )) {
        expect(pinnedCall.secrets?.[name]).toBeDefined();
      }
    },
  );

  test("passes the repository variables explicitly", () => {
    const mapped = defined(callerJob.with, "example with");
    const values = mapped as Record<string, unknown>;
    const expected: Record<string, string> = {
      agent_backend: "${{ inputs.agent_backend }}",
      prompt: "${{ inputs.prompt }}",
      repository_default_backend: "${{ vars.AGENT_BACKEND }}",
      claude_main_model: "${{ vars.CLAUDE_MAIN_MODEL }}",
      claude_subagent_model: "${{ vars.CLAUDE_SUBAGENT_MODEL }}",
      codex_main_model: "${{ vars.CODEX_MAIN_MODEL }}",
      codex_subagent_model: "${{ vars.CODEX_SUBAGENT_MODEL }}",
      codebuddy_internet_environment:
        "${{ vars.CODEBUDDY_INTERNET_ENVIRONMENT || 'internal' }}",
      codebuddy_model: "${{ vars.CODEBUDDY_MODEL }}",
      agent_config: "${{ vars.AGENT_CONFIG }}",
      diagnostic_mode: "${{ vars.AGENT_DIAGNOSTIC_MODE || 'summary' }}",
    };

    for (const [name, value] of Object.entries(expected)) {
      expect(values[name]).toBe(value);
    }
    expect(Object.keys(values).sort()).toEqual(
      Object.keys({
        ...expected,
        install_policy: "",
        agent_args: "",
        timeout_seconds: "",
      }).sort(),
    );
  });

  test("maps only the declared secrets, without inheriting all of them", () => {
    const secrets = defined(callerJob.secrets, "example secrets") as Record<
      string,
      unknown
    >;

    expect(Object.keys(secrets).sort()).toEqual([...EXAMPLE_SECRETS]);
    for (const name of [
      "claude_main_api_key",
      "claude_subagent_api_key",
      "codex_main_api_key",
      "codex_subagent_api_key",
      "codebuddy_api_key",
    ]) {
      expect(secrets[name]).toBe(`\${{ secrets.${name.toUpperCase()} }}`);
    }
    expect(secrets["anthropic_api_key"]).toBeUndefined();
    expect(secrets["claude_code_oauth_token"]).toBeUndefined();
    expect(secrets["codex_api_key"]).toBeUndefined();
    expect(JSON.stringify(example.jobs)).not.toContain("inherit");
  });
  test("keeps read-only permissions", () => {
    expect(defined(example.permissions, "workflow permissions")).toEqual({
      contents: "read",
    });
    const jobPermissions = defined(callerJob.permissions, "job permissions");
    for (const value of Object.values(jobPermissions)) {
      expect(value).toBe("read");
    }
  });
});
