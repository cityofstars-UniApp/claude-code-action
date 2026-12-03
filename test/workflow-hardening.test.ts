import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

/**
 * Offline checks for .github/scripts/check_workflow_hardening.py.
 *
 * Every case runs the real script in a temporary directory with real YAML
 * files. The Bun cases hide PyYAML and yq, so the script has to parse the files
 * through its local Bun bridge. The pinned-reusable-workflow cases put the
 * content in a real local Git object and remove it from the working tree, so a
 * check that reads the working tree cannot pass. Nothing here contacts GitHub, a
 * model or the network.
 */

const ROOT = resolve(import.meta.dir, "..");
const SCRIPT = join(ROOT, ".github/scripts/check_workflow_hardening.py");
const BUN_DIR = dirname(process.execPath);
// An action reference, not a reusable-workflow pin: this check only matches the
// action's repository/path, so the ref is never read from Git.
const ACTION_REF = "fac100feac6fa598ad04990b92606def26b3e369";
const FORK = "cityofstars-UniApp/claude-code-action";
const PYTHON = Bun.which("python3") ?? Bun.which("python");

const FIREWALL = `mode: enforce
allow:
  - api.github.com
`;

type Fixture = {
  readonly workflows: Record<string, string>;
  readonly actions?: Record<string, string>;
  readonly policy?: boolean;
};

type CheckResult = {
  readonly status: number | null;
  readonly output: string;
};

function requirePython(): string {
  if (PYTHON === null) {
    throw new Error("testing the hardening check needs a python3 interpreter");
  }
  return PYTHON;
}

function requireGit(): string {
  const git = Bun.which("git");
  if (git === null) {
    throw new Error("testing pinned reusable workflows needs a git executable");
  }
  return git;
}

function environmentKey(
  environment: NodeJS.ProcessEnv,
  wanted: string,
): string {
  return (
    Object.keys(environment).find(
      (name) => name.toUpperCase() === wanted.toUpperCase(),
    ) ?? wanted
  );
}

function testEnvironment(forceBun: boolean): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ["PYTHONHOME", "PYTHONPATH"]) {
    delete environment[environmentKey(environment, name)];
  }
  const key = environmentKey(environment, "PATH");
  const inherited = environment[key] ?? "";
  environment[key] = forceBun
    ? BUN_DIR
    : [BUN_DIR, inherited]
        .filter((part) => part !== "")
        .join(process.platform === "win32" ? ";" : ":");
  return environment;
}

function runScript(cwd: string, forceBun = false): CheckResult {
  const argumentsForPython = forceBun ? ["-S", SCRIPT] : [SCRIPT];
  const result = spawnSync(requirePython(), argumentsForPython, {
    cwd,
    env: testEnvironment(forceBun),
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
  };
}

function writeFileTree(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

function writeWorkflows(dir: string, workflows: Record<string, string>): void {
  for (const [name, text] of Object.entries(workflows)) {
    writeFileTree(dir, { [join(".github/workflows", name)]: text });
  }
}

function writeFixture(fixture: Fixture): string {
  const dir = mkdtempSync(join(tmpdir(), "workflow-hardening-"));
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeWorkflows(dir, fixture.workflows);
  if (fixture.policy !== false) {
    writeFileSync(join(dir, ".github/egress-firewall.yaml"), FIREWALL);
  }
  writeFileTree(dir, fixture.actions ?? {});
  return dir;
}

function runFixture(fixture: Fixture, forceBun = false): CheckResult {
  const dir = writeFixture(fixture);
  try {
    return runScript(dir, forceBun);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function git(dir: string, ...commandArguments: string[]): string {
  const result = spawnSync(
    requireGit(),
    [
      "-c",
      "user.email=workflow-hardening@example.com",
      "-c",
      "user.name=Workflow Hardening",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.autocrlf=false",
      ...commandArguments,
    ],
    { cwd: dir, encoding: "utf8", timeout: 60_000 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `git ${commandArguments.join(" ")} failed (${result.status}): ${result.stderr}${result.stdout}`,
    );
  }
  return result.stdout.trim();
}

function initGitRepository(dir: string): void {
  git(dir, "init", "-q");
}

function commitWorkflows(dir: string, message: string): string {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

function removeFile(dir: string, name: string): void {
  rmSync(join(dir, name), { force: true });
}

/**
 * Run the check in a temporary Git repository. The build callback writes,
 * commits and edits files; the directory is removed afterwards.
 */
function runRepository(build: (dir: string) => void): CheckResult {
  const dir = mkdtempSync(join(tmpdir(), "workflow-hardening-"));
  try {
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    writeFileSync(join(dir, ".github/egress-firewall.yaml"), FIREWALL);
    build(dir);
    return runScript(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function upstreamJob(
  runsOn: string,
  claudeArgs = "with:\n          claude_args: --permission-mode auto",
): string {
  return `name: Fixture
on: workflow_dispatch
jobs:
  claude:
    runs-on: ${runsOn}
    steps:
      - uses: anthropics/claude-code-action@v1
        ${claudeArgs}
`;
}

function localAction(): string {
  return `name: Local action
inputs:
  claude_args:
    description: Claude arguments
runs:
  using: composite
  steps: []
`;
}

function reusableAgentRun(runsOn = "ubuntu-24.04-firewall"): string {
  return `name: Agent run
on: workflow_call
jobs:
  agent:
    runs-on: ${runsOn}
    steps:
      - uses: anthropics/claude-code-action@v1
        with:
          claude_args: --permission-mode auto
`;
}

function reusableCaller(reference: string): string {
  return `name: Caller
on: workflow_dispatch
jobs:
  call:
    uses: ${reference}
`;
}

// A reusable workflow whose only job runs a local composite action, ./wrapper.
function reusableLocalAction(runsOn = "ubuntu-24.04-firewall"): string {
  return `name: Agent run
on: workflow_call
jobs:
  agent:
    runs-on: ${runsOn}
    steps:
      - uses: ./wrapper
`;
}

// A local composite action that runs one upstream Claude step with the given
// 'with:' arguments. The arguments are indented to sit under that step's 'with:'.
function wrapperComposite(withArguments: string): string {
  return `name: Wrapper
runs:
  using: composite
  steps:
    - uses: anthropics/claude-code-action@v1
      ${withArguments}
`;
}

const SAFE_WRAPPER = wrapperComposite(
  "with:\n          claude_args: --permission-mode auto",
);
const BAD_WRAPPER = wrapperComposite(
  "with:\n          prompt: Review this pull request",
);

// Settings files, used to prove a pinned workflow is audited against the file at
// its own commit instead of whatever the working tree holds.
const SAFE_SETTINGS = '{"permissions":{"allow":["Bash(echo:*)"]}}\n';
const BAD_DEFAULT_MODE_SETTINGS =
  '{"permissions":{"defaultMode":"bypassPermissions"}}\n';
const OLD_MODEL_SETTINGS = '{"model":"claude-3-5-sonnet-latest"}\n';

// A reusable workflow whose only job runs one Claude step with the given lines
// under its 'with:'. The lines after the first must carry their own indentation.
function pinnedAgentRun(
  withLines: string,
  runsOn = "ubuntu-24.04-firewall",
): string {
  return `name: Agent run
on: workflow_call
jobs:
  agent:
    runs-on: ${runsOn}
    steps:
      - uses: anthropics/claude-code-action@v1
        with:
          ${withLines}
`;
}

function pinnedAgentRunWithSettings(settingsPath: string): string {
  return pinnedAgentRun(
    `claude_args: --permission-mode auto\n          settings: "${settingsPath}"`,
  );
}

function pinnedAgentRunWithSettingsFlag(settingsPath: string): string {
  return pinnedAgentRun(
    `claude_args: --permission-mode auto --settings ${settingsPath}`,
  );
}

// ---------------------------------------------------------------------------
// Bun YAML bridge
// ---------------------------------------------------------------------------

describe("Bun YAML bridge", () => {
  test("parses a passing workflow when PyYAML and yq are unavailable", () => {
    const result = runFixture(
      { workflows: { "ok.yml": upstreamJob("ubuntu-24.04-firewall") } },
      true,
    );

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("parses a failing workflow when PyYAML and yq are unavailable", () => {
    const result = runFixture(
      { workflows: { "bad.yml": upstreamJob("ubuntu-latest") } },
      true,
    );

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "must have 'runs-on: ubuntu-24.04-firewall'",
    );
  });
});

// ---------------------------------------------------------------------------
// Action and reusable-workflow discovery
// ---------------------------------------------------------------------------

describe("Claude action discovery", () => {
  test("checks an upstream Claude action on the wrong runner", () => {
    const result = runFixture({
      workflows: { "upstream.yml": upstreamJob("ubuntu-latest") },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "job 'claude' calls Claude, so it must have 'runs-on: ubuntu-24.04-firewall'",
    );
  });

  test("checks a local action that accepts claude_args", () => {
    const result = runFixture({
      workflows: {
        "local.yml": `name: Local
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-latest
    steps:
      - uses: ./base-action
        with:
          claude_args: --permission-mode auto
`,
      },
      actions: { "base-action/action.yml": localAction() },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("calls Claude, so it must have");
  });

  test("checks the fork's full root and base-action references", () => {
    const result = runFixture({
      workflows: {
        "fork-root.yml": `name: Fork root
on: workflow_dispatch
jobs:
  root:
    runs-on: ubuntu-latest
    steps:
      - uses: ${FORK}@${ACTION_REF}
        with:
          claude_args: --permission-mode auto
`,
        "fork-base.yml": `name: Fork base
on: workflow_dispatch
jobs:
  base:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ${FORK}/base-action@${ACTION_REF}
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("job 'root' calls Claude");
    expect(result.output).toContain("job 'base', step 1");
    expect(result.output).toContain("add '--permission-mode auto'");
  });

  test("fails a Claude step without auto permission mode", () => {
    const result = runFixture({
      workflows: {
        "review.yml": upstreamJob(
          "ubuntu-24.04-firewall",
          "with:\n          prompt: Review this pull request",
        ),
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("add '--permission-mode auto'");
  });
});

// ---------------------------------------------------------------------------
// Local composite actions
// ---------------------------------------------------------------------------

describe("local composite actions", () => {
  test("detects a Claude action nested inside a local composite", () => {
    const result = runFixture({
      workflows: {
        "nested.yml": `name: Nested
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-latest
    steps:
      - uses: ./wrapper
`,
      },
      actions: {
        "wrapper/action.yml": `name: Wrapper
runs:
  using: composite
  steps:
    - uses: anthropics/claude-code-action@v1
      with:
        claude_args: --permission-mode auto
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("calls Claude, so it must have");
    expect(result.output).toContain("runs-on: ubuntu-24.04-firewall");
  });

  test("passes a safe Claude action nested inside a local composite", () => {
    const result = runFixture({
      workflows: {
        "nested.yml": `name: Nested
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./wrapper
`,
      },
      actions: {
        "wrapper/action.yml": `name: Wrapper
runs:
  using: composite
  steps:
    - uses: anthropics/claude-code-action@v1
      with:
        claude_args: --permission-mode auto
`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("checks the nested arguments instead of a fake outer claude_args", () => {
    const result = runFixture({
      workflows: {
        "fake.yml": `name: Fake
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./wrapper
        with:
          claude_args: --permission-mode auto
`,
      },
      actions: {
        "wrapper/action.yml": `name: Wrapper
runs:
  using: composite
  steps:
    - uses: anthropics/claude-code-action@v1
      with:
        prompt: Review this pull request
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("add '--permission-mode auto'");
    expect(result.output).toContain("of local action './wrapper'");
  });

  test("rejects a nested Claude step that forwards claude_args dynamically", () => {
    const result = runFixture({
      workflows: {
        "forward.yml": `name: Forward
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./wrapper
        with:
          claude_args: --permission-mode auto
`,
      },
      actions: {
        "wrapper/action.yml": `name: Wrapper
inputs:
  claude_args:
    description: Claude arguments
runs:
  using: composite
  steps:
    - uses: anthropics/claude-code-action@v1
      with:
        claude_args: \${{ inputs.claude_args }}
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("dynamic expression");
    expect(result.output).toContain("cannot prove");
  });

  test("rejects a cycle between local composite actions", () => {
    const result = runFixture({
      workflows: {
        "cycle.yml": `name: Cycle
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./first
`,
      },
      actions: {
        "first/action.yml": `name: First
runs:
  using: composite
  steps:
    - uses: ./second
`,
        "second/action.yml": `name: Second
runs:
  using: composite
  steps:
    - uses: ./first
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("reaches itself through local actions");
  });

  test("rejects a local composite step whose action path leaves the repository", () => {
    const result = runFixture({
      workflows: {
        "escape.yml": `name: Escape
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./first
`,
      },
      actions: {
        "first/action.yml": `name: First
runs:
  using: composite
  steps:
    - uses: ./../outside
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("path leaves the repository");
  });

  test("applies inherited environment isolation to a nested codex step", () => {
    const result = runFixture({
      workflows: {
        "isolate.yml": `name: Isolate
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    env:
      ANTHROPIC_MODEL: claude-opus-4-6
    steps:
      - uses: ./wrapper
`,
      },
      actions: {
        "wrapper/action.yml": `name: Wrapper
runs:
  using: composite
  steps:
    - uses: ${FORK}@${ACTION_REF}
      with:
        agent_backend: codex
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("must not reach codex or codebuddy");
    expect(result.output).toContain("'ANTHROPIC_MODEL'");
  });

  test("allows a nested codex step without Claude environment", () => {
    const result = runFixture({
      workflows: {
        "clean.yml": `name: Clean
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./wrapper
`,
      },
      actions: {
        "wrapper/action.yml": `name: Wrapper
runs:
  using: composite
  steps:
    - uses: ${FORK}@${ACTION_REF}
      with:
        agent_backend: codex
`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("fails closed on a local action with no action file", () => {
    const result = runFixture({
      workflows: {
        "absent-action.yml": `name: Absent
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./absent
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "no action.yml or action.yaml exists in the working tree",
    );
    expect(result.output).toContain("cannot audit what it runs");
    expect(result.output).toContain("'./absent'");
  });
});

// ---------------------------------------------------------------------------
// Local actions whose 'runs.using' cannot be read
// ---------------------------------------------------------------------------

describe("local actions that cannot be audited", () => {
  test("fails closed on a local action file with no runs.using", () => {
    const result = runFixture({
      workflows: {
        "no-runs.yml": `name: No runs
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./wrapper
`,
      },
      actions: {
        "wrapper/action.yml": `name: Wrapper
inputs:
  claude_args:
    description: Claude arguments
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("has no 'runs.using'");
    expect(result.output).toContain("cannot audit what it runs");
    expect(result.output).toContain("'./wrapper'");
  });

  test("fails closed on an empty local action file", () => {
    const result = runFixture({
      workflows: {
        "empty.yml": `name: Empty
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./wrapper
`,
      },
      actions: { "wrapper/action.yml": "" },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("has no 'runs.using'");
    expect(result.output).toContain("cannot audit what it runs");
  });

  test("fails closed on a local action file that is not a mapping", () => {
    const result = runFixture({
      workflows: {
        "list.yml": `name: List
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ./wrapper
`,
      },
      actions: { "wrapper/action.yml": "- composite\n- not a mapping\n" },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("has no 'runs.using'");
    expect(result.output).toContain("cannot audit what it runs");
  });
});

// ---------------------------------------------------------------------------
// Reusable workflows
// ---------------------------------------------------------------------------

describe("reusable workflows", () => {
  test("follows a same-repository reusable workflow to the jobs that run", () => {
    const result = runFixture({
      workflows: {
        "caller.yml": `name: Caller
on: workflow_dispatch
jobs:
  call:
    uses: ./.github/workflows/child.yml
`,
        "child.yml": `name: Child
on: workflow_call
jobs:
  child:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: anthropics/claude-code-action@v1
        with:
          claude_args: --permission-mode auto
`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("checks the actual job inside a same-repository reusable workflow", () => {
    const result = runFixture({
      workflows: {
        "caller.yml": `name: Caller
on: workflow_dispatch
jobs:
  call:
    uses: ./.github/workflows/child.yml
`,
        "child.yml": `name: Child
on: workflow_call
jobs:
  child:
    runs-on: ubuntu-latest
    steps:
      - uses: anthropics/claude-code-action@v1
        with:
          claude_args: --permission-mode auto
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("child.yml: job 'child' calls Claude");
  });

  test("follows the fork's full reusable-workflow reference from local Git objects", () => {
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": reusableAgentRun(),
      });
      const sha = commitWorkflows(dir, "add agent-run");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${sha}`,
        ),
      });
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("audits the pinned revision instead of a safe file in the working tree", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": reusableAgentRun("ubuntu-latest"),
      });
      pinned = commitWorkflows(dir, "unsafe agent-run");
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": reusableAgentRun(),
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(`agent-run.yml@${pinned}`);
    expect(result.output).toContain(
      "must have 'runs-on: ubuntu-24.04-firewall'",
    );
  });

  test("fails closed when the pinned commit has no local Git object", () => {
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/placeholder.yml": `name: Placeholder
on: workflow_dispatch
jobs: {}
`,
      });
      commitWorkflows(dir, "placeholder");
      writeFileTree(dir, {
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${"f".repeat(40)}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("local Git objects");
    expect(result.output).toContain("never used as a stand-in");
  });

  test("rejects a fork reusable workflow pinned to a branch", () => {
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@main`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("is not a 40-character commit SHA");
    expect(result.output).toContain("branch or tag");
  });

  test("reads a nested local reusable workflow at the pinned revision", () => {
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": `name: Agent run
on: workflow_call
jobs:
  dispatch:
    uses: ./.github/workflows/agent-run-child.yml
`,
        ".github/workflows/agent-run-child.yml": reusableAgentRun(),
      });
      const sha = commitWorkflows(dir, "pinned chain");
      removeFile(dir, ".github/workflows/agent-run.yml");
      removeFile(dir, ".github/workflows/agent-run-child.yml");
      writeFileTree(dir, {
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${sha}`,
        ),
      });
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("audits a nested local reusable workflow at the pinned revision", () => {
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": `name: Agent run
on: workflow_call
jobs:
  dispatch:
    uses: ./.github/workflows/agent-run-child.yml
`,
        ".github/workflows/agent-run-child.yml":
          reusableAgentRun("ubuntu-latest"),
      });
      const sha = commitWorkflows(dir, "unsafe child");
      removeFile(dir, ".github/workflows/agent-run.yml");
      removeFile(dir, ".github/workflows/agent-run-child.yml");
      writeFileTree(dir, {
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${sha}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("agent-run-child.yml@");
    expect(result.output).toContain(
      "must have 'runs-on: ubuntu-24.04-firewall'",
    );
  });

  test("rejects runs-on on the job that calls a reusable workflow", () => {
    const result = runFixture({
      workflows: {
        "caller.yml": `name: Caller
on: workflow_dispatch
jobs:
  call:
    runs-on: ubuntu-latest
    uses: ./.github/workflows/child.yml
`,
        "child.yml": `name: Child
on: workflow_call
jobs:
  child:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: anthropics/claude-code-action@v1
        with:
          claude_args: --permission-mode auto
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "calls a reusable workflow, so it must not set 'runs-on'",
    );
  });

  test("fails closed on an external reusable workflow it cannot read", () => {
    const result = runFixture({
      workflows: {
        "external.yml": `name: External
on: workflow_dispatch
jobs:
  call:
    uses: someone/unknown/.github/workflows/agent.yml@v1
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("which this offline check cannot read");
  });

  test("rejects a reusable workflow path outside .github/workflows", () => {
    const result = runFixture({
      workflows: {
        "traversal.yml": `name: Traversal
on: workflow_dispatch
jobs:
  call:
    uses: ./.github/workflows/../../outside.yml
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("path leaves .github/workflows");
  });

  test("rejects a missing local reusable workflow", () => {
    const result = runFixture({
      workflows: {
        "missing.yml": `name: Missing
on: workflow_dispatch
jobs:
  call:
    uses: ./.github/workflows/absent.yml
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "that file is missing from .github/workflows",
    );
  });

  test("rejects a reusable-workflow cycle", () => {
    const result = runFixture({
      workflows: {
        "cycle-a.yml": `name: A
on: workflow_call
jobs:
  a:
    uses: ./.github/workflows/cycle-b.yml
`,
        "cycle-b.yml": `name: B
on: workflow_call
jobs:
  b:
    uses: ./.github/workflows/cycle-a.yml
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(
      /already being checked|reachable from itself/,
    );
  });
});

// ---------------------------------------------------------------------------
// Pinned local actions
// ---------------------------------------------------------------------------

describe("pinned local actions", () => {
  test("audits a pinned local composite step instead of a safe working-tree copy", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": reusableLocalAction(),
        "wrapper/action.yml": BAD_WRAPPER,
      });
      pinned = commitWorkflows(dir, "unsafe wrapper");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        "wrapper/action.yml": SAFE_WRAPPER,
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      `.github/workflows/agent-run.yml@${pinned}`,
    );
    expect(result.output).toContain("of local action './wrapper'");
    expect(result.output).toContain("add '--permission-mode auto'");
  });

  test("fails closed when a pinned local action is missing, even if the working tree has one", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": reusableLocalAction(),
      });
      pinned = commitWorkflows(dir, "no wrapper action file");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        "wrapper/action.yml": SAFE_WRAPPER,
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("no action.yml or action.yaml exists");
    expect(result.output).toContain(`at the pinned revision ${pinned}`);
    expect(result.output).toContain("cannot audit what it runs");
  });

  test("passes a pinned local composite step read at the pinned revision", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": reusableLocalAction(),
        "wrapper/action.yml": SAFE_WRAPPER,
      });
      pinned = commitWorkflows(dir, "safe wrapper");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        "wrapper/action.yml": BAD_WRAPPER,
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });
});

// ---------------------------------------------------------------------------
// Settings files, read at the commit a pinned workflow names
// ---------------------------------------------------------------------------

describe("settings files", () => {
  test("fails on historical settings that set a permission mode, not the safe working tree", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": pinnedAgentRunWithSettings(
          ".github/historical-settings.json",
        ),
        ".github/historical-settings.json": BAD_DEFAULT_MODE_SETTINGS,
      });
      pinned = commitWorkflows(dir, "bad settings");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        ".github/historical-settings.json": SAFE_SETTINGS,
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(`agent-run.yml@${pinned}`);
    expect(result.output).toContain(
      "remove 'defaultMode' from the step's 'settings'",
    );
  });

  test("fails on historical settings reached through '--settings' in claude_args", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": pinnedAgentRunWithSettingsFlag(
          ".github/historical-settings.json",
        ),
        ".github/historical-settings.json": BAD_DEFAULT_MODE_SETTINGS,
      });
      pinned = commitWorkflows(dir, "bad --settings file");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        ".github/historical-settings.json": SAFE_SETTINGS,
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "remove 'defaultMode' from '--settings' in 'claude_args'",
    );
  });

  test("fails when a historical settings file names a model that predates auto mode", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": pinnedAgentRunWithSettings(
          ".github/historical-settings.json",
        ),
        ".github/historical-settings.json": OLD_MODEL_SETTINGS,
      });
      pinned = commitWorkflows(dir, "old model settings");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        ".github/historical-settings.json": SAFE_SETTINGS,
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(`agent-run.yml@${pinned}`);
    expect(result.output).toContain("'model' in the step's 'settings'");
    expect(result.output).toContain("does not run in auto mode");
  });

  test("passes historical settings that are safe even when the working tree is unsafe", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": pinnedAgentRunWithSettings(
          ".github/historical-settings.json",
        ),
        ".github/historical-settings.json": SAFE_SETTINGS,
      });
      pinned = commitWorkflows(dir, "safe settings");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        ".github/historical-settings.json": BAD_DEFAULT_MODE_SETTINGS,
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("fails closed when the pinned revision has no settings file, even if the working tree does", () => {
    let pinned = "";
    const result = runRepository((dir) => {
      initGitRepository(dir);
      writeFileTree(dir, {
        ".github/workflows/agent-run.yml": pinnedAgentRunWithSettings(
          ".github/historical-settings.json",
        ),
      });
      pinned = commitWorkflows(dir, "no settings file");
      removeFile(dir, ".github/workflows/agent-run.yml");
      writeFileTree(dir, {
        ".github/historical-settings.json": SAFE_SETTINGS,
        ".github/workflows/caller.yml": reusableCaller(
          `${FORK}/.github/workflows/agent-run.yml@${pinned}`,
        ),
      });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(`agent-run.yml@${pinned}`);
    expect(result.output).toContain("not present at the pinned revision");
    expect(result.output).toContain("will not read the working tree instead");
  });

  test("passes a current settings file that sets no permission mode or old model", () => {
    const result = runFixture({
      workflows: {
        "safe.yml": upstreamJob(
          "ubuntu-24.04-firewall",
          'with:\n          claude_args: --permission-mode auto\n          settings: ".github/safe-settings.json"',
        ),
      },
      actions: { ".github/safe-settings.json": SAFE_SETTINGS },
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("fails a current settings file that sets a permission mode", () => {
    const result = runFixture({
      workflows: {
        "bad.yml": upstreamJob(
          "ubuntu-24.04-firewall",
          'with:\n          claude_args: --permission-mode auto\n          settings: ".github/bad-settings.json"',
        ),
      },
      actions: { ".github/bad-settings.json": BAD_DEFAULT_MODE_SETTINGS },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "remove 'defaultMode' from the step's 'settings'",
    );
  });
});

// ---------------------------------------------------------------------------
// Backend selection and Claude-only arguments
// ---------------------------------------------------------------------------

describe("backend-specific action steps", () => {
  test("rejects a dynamic backend instead of exempting the step", () => {
    const result = runFixture({
      workflows: {
        "dynamic.yml": `name: Dynamic
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ${FORK}@${ACTION_REF}
        with:
          agent_backend: \${{ inputs.agent_backend }}
          claude_args: --permission-mode auto
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "cannot audit when it is dynamic or unknown",
    );
    expect(result.output).toContain("separate step for each backend");
  });

  test("rejects an unknown literal backend", () => {
    const result = runFixture({
      workflows: {
        "unknown.yml": `name: Unknown
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ${FORK}@${ACTION_REF}
        with:
          agent_backend: gpt
          claude_args: --permission-mode auto
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("'agent_backend' is 'gpt'");
  });

  test("allows literal codex and codebuddy steps without Claude arguments", () => {
    const result = runFixture({
      workflows: {
        "backends.yml": `name: Backends
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ${FORK}@${ACTION_REF}
        if: \${{ inputs.backend == 'codex' }}
        with:
          agent_backend: codex
          model: gpt-5-codex
      - uses: ${FORK}@${ACTION_REF}
        if: \${{ inputs.backend == 'codebuddy' }}
        with:
          agent_backend: codebuddy
          model: codebuddy-model
`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain("checked 1 job(s)");
  });

  test("rejects Claude arguments on a codex step", () => {
    const result = runFixture({
      workflows: {
        "codex-claude-args.yml": `name: Codex
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ${FORK}@${ACTION_REF}
        with:
          agent_backend: codex
          claude_args: --permission-mode auto
          anthropic_api_key: \${{ secrets.ANTHROPIC_API_KEY }}
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("must not be passed to codex or codebuddy");
    expect(result.output).toContain("'claude_args'");
    expect(result.output).toContain("'anthropic_api_key'");
  });

  test("rejects Claude environment on a codebuddy step", () => {
    const result = runFixture({
      workflows: {
        "codebuddy-env.yml": `name: CodeBuddy
on: workflow_dispatch
jobs:
  claude:
    runs-on: ubuntu-24.04-firewall
    steps:
      - uses: ${FORK}@${ACTION_REF}
        with:
          agent_backend: codebuddy
        env:
          ANTHROPIC_MODEL: claude-opus-4-6
`,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("must not reach codex or codebuddy");
    expect(result.output).toContain("'ANTHROPIC_MODEL'");
  });
});

// ---------------------------------------------------------------------------
// This repository, including the existing job checks
// ---------------------------------------------------------------------------

describe("repository workflows", () => {
  test("keeps the existing job checks and checks the fork's agent-run job", () => {
    const result = runScript(ROOT);

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "OK: checked 17 job(s) that call Claude and found no problems.",
    );
  });

  test("parses and checks the repository through the Bun bridge", () => {
    const result = runScript(ROOT, true);

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "OK: checked 17 job(s) that call Claude and found no problems.",
    );
  });
});
