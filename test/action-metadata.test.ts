import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

const readMetadata = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const splitSteps = (path: string) => readMetadata(path).split(/^    - name: /m);

const stepsRunningScripts = (path: string) =>
  splitSteps(path).filter((step) =>
    step.includes("${GITHUB_ACTION_PATH}/src/"),
  );

/**
 * The step that runs the action's own entry point. The preflight step also
 * runs a script, so selecting by script alone could test the wrong step.
 */
const stepsRunningEntrypoint = (path: string) =>
  stepsRunningScripts(path).filter(
    (step) =>
      /^ {6}id: (?:run|run_claude)$/m.test(step) &&
      /\/src\/(?:index\.ts|entrypoints\/)/.test(step),
  );

/** Reads the top-level entries of a metadata `inputs:` or `outputs:` block. */
function readSection(
  path: string,
  section: "inputs" | "outputs",
): Record<string, string> {
  const entries: Record<string, string> = {};
  let inSection = false;
  let current: string | undefined;
  for (const line of readMetadata(path).split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (trimmed === line) {
      // A top-level key such as `runs:` ends the section.
      inSection = line === `${section}:`;
      current = undefined;
      continue;
    }
    if (!inSection) continue;
    const entry = line.match(/^ {2}([A-Za-z0-9_-]+):/);
    if (entry) {
      current = entry[1]!;
      entries[current] = line;
      continue;
    }
    if (current) {
      entries[current] += `\n${line}`;
    }
  }
  return entries;
}

/** The `steps.<step>.outputs.<name>` each output reads, without the wrapper. */
function outputTargets(path: string): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(readSection(path, "outputs")).map(([name, body]) => {
      const target = body.match(
        /^\s+value: \$\{\{ steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+) \}\}$/m,
      );
      return [name, target ? `${target[1]}.${target[2]}` : undefined];
    }),
  );
}

const hasDefault = (body: string | undefined, value: string) =>
  body !== undefined &&
  new RegExp(
    `^ {4}default: "${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"$`,
    "m",
  ).test(body);

// Inputs the action and the standalone base action had before the multi-backend work.
const LEGACY_INPUTS = [
  "prompt",
  "settings",
  "claude_args",
  "anthropic_api_key",
  "claude_code_oauth_token",
  "show_full_output",
  "plugins",
  "plugin_marketplaces",
];

/** Backend-neutral inputs declared by the base action (candidate contract). */
const ROOT_MODEL_INPUTS = [
  "claude_main_model",
  "claude_subagent_model",
  "codex_main_model",
  "codex_subagent_model",
] as const;

const NEUTRAL_INPUTS = [
  "agent_backend",
  "install_policy",
  "agent_args",
  "agent_config",
  "working_directory",
  "model",
  "timeout_seconds",
  "output_schema_file",
  "resume_session",
  "execution_format",
  "capture_native_output",
];

/** Non-empty defaults the contract relies on; every other neutral input is empty. */
const NEUTRAL_DEFAULTS: Record<string, string> = {
  agent_backend: "claude",
  install_policy: "auto",
  agent_args: "[]",
  execution_format: "auto",
  capture_native_output: "false",
};

const BASE_LEGACY_OUTPUTS = {
  conclusion: "run_claude.conclusion",
  execution_file: "run_claude.execution_file",
  structured_output: "run_claude.structured_output",
  session_id: "run_claude.session_id",
} as const;

/** Runs the step that starts the action entrypoint, with a shell script in place of Bun. */
async function runStep(path: string, fakeBun: string, interrupt = false) {
  const step = stepsRunningEntrypoint(path)[0];
  if (step === undefined) {
    throw new Error(`no entrypoint step runs Bun in ${path}`);
  }
  const script = step
    .match(/^      run: \|\n((?: {8}.*\n|\n)+)/m)![1]!
    .replace(/^ {8}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "action-step-"));
  try {
    writeFileSync(join(dir, "step.sh"), script);
    writeFileSync(join(dir, "bun"), `#!/bin/bash\n${fakeBun}\n`, {
      mode: 0o755,
    });
    const shell = Bun.which("bash");
    if (shell === null) throw new Error("metadata harness requires Git Bash");
    const shellDir = shell.replace(/[\\/][^\\/]+$/, "");
    const child = spawn(
      shell,
      ["--noprofile", "--norc", "-e", "-o", "pipefail", join(dir, "step.sh")],
      {
        env: {
          PATH: [dir, shellDir, process.env.PATH ?? ""].join(
            process.platform === "win32" ? ";" : ":",
          ),
          STEP: join(dir, "step.sh"),
        },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    if (interrupt) child.stdout.once("data", () => child.kill("SIGINT"));
    const exitCode = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    return { output, exitCode };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("action metadata", () => {
  test("should expose the conclusion output from the run step", () => {
    const metadata = readMetadata("action.yml");

    expect(metadata).toMatch(
      /^  conclusion:\n    description: .+\n    value: \$\{\{ steps\.run\.outputs\.conclusion \}\}$/m,
    );
  });

  test("should keep the base action's four outputs on the run_claude step", () => {
    expect(outputTargets("base-action/action.yml")).toMatchObject(
      BASE_LEGACY_OUTPUTS,
    );
  });

  test("should add the backend-neutral outputs on the same run_claude step", () => {
    expect(outputTargets("base-action/action.yml")).toEqual({
      ...BASE_LEGACY_OUTPUTS,
      backend: "run_claude.backend",
      run_status: "run_claude.run_status",
      result_file: "run_claude.result_file",
      events_file: "run_claude.events_file",
      native_execution_file: "run_claude.native_execution_file",
    });
  });

  test("should keep the base action's run_claude step that publishes them", () => {
    expect(readMetadata("base-action/action.yml")).toMatch(
      /^    - name: Run Claude Code Action\n      shell: bash\n      id: run_claude\n/m,
    );
  });

  test("should keep the root action's outputs on the run step without exposing a token", () => {
    expect(outputTargets("action.yml")).toEqual({
      conclusion: "run.conclusion",
      execution_file: "run.execution_file",
      branch_name: "run.branch_name",
      structured_output: "run.structured_output",
      session_id: "run.session_id",
      backend: "run.backend",
      run_status: "run.run_status",
      result_file: "run.result_file",
      events_file: "run.events_file",
      native_execution_file: "run.native_execution_file",
      diagnostic_dir: "run.diagnostic_dir",
    });
  });

  test("should keep the base action's legacy inputs and pass them to the run step", () => {
    const inputs = readSection("base-action/action.yml", "inputs");
    const metadata = readMetadata("base-action/action.yml");

    for (const name of [...LEGACY_INPUTS, "prompt_file"]) {
      expect(inputs[name]).toBeDefined();
    }
    for (const name of [
      "prompt",
      "prompt_file",
      "settings",
      "claude_args",
      "plugins",
      "plugin_marketplaces",
    ]) {
      expect(hasDefault(inputs[name], "")).toBe(true);
    }
    expect(hasDefault(inputs["show_full_output"], "false")).toBe(true);
    expect(metadata).toContain(
      "        INPUT_CLAUDE_ARGS: ${{ inputs.claude_args }}",
    );
    expect(metadata).toContain(
      "        INPUT_PROMPT_FILE: ${{ inputs.prompt_file }}",
    );
    expect(metadata).toContain(
      "        INPUT_SHOW_FULL_OUTPUT: ${{ inputs.show_full_output }}",
    );
  });

  test("should declare the backend-neutral inputs with contract-safe defaults", () => {
    const inputs = readSection("base-action/action.yml", "inputs");

    for (const name of NEUTRAL_INPUTS) {
      expect(inputs[name]).toBeDefined();
      expect(hasDefault(inputs[name], NEUTRAL_DEFAULTS[name] ?? "")).toBe(true);
    }
  });

  test("should pass the backend-neutral inputs to the preflight and run steps", () => {
    const steps = splitSteps("base-action/action.yml");
    const preflight = steps.find((step) => /^ {6}id: preflight$/m.test(step));
    const run = steps.find((step) => /^ {6}id: run_claude$/m.test(step));

    expect(preflight).toBeDefined();
    expect(run).toBeDefined();
    for (const name of NEUTRAL_INPUTS) {
      const mapping = `INPUT_${name.toUpperCase()}: \${{ inputs.${name} }}`;
      expect(preflight).toContain(mapping);
      expect(run).toContain(mapping);
    }
  });

  test("should preflight the inputs after dependencies and before installing Claude", () => {
    const order = readMetadata("base-action/action.yml")
      .split(/^    - name: /m)
      .map((step) => step.split("\n")[0]);
    const position = (name: string) => order.indexOf(name);

    expect(position("Install Dependencies")).toBeGreaterThanOrEqual(0);
    expect(position("Preflight agent inputs")).toBeGreaterThan(
      position("Install Dependencies"),
    );
    expect(position("Install Claude Code")).toBeGreaterThan(
      position("Preflight agent inputs"),
    );
    expect(position("Run Claude Code Action")).toBeGreaterThan(
      position("Install Claude Code"),
    );
  });

  test("should declare the provider/model role inputs and no gateway flags", () => {
    const inputs = readSection("action.yml", "inputs");
    const metadata = readMetadata("action.yml");

    expect(inputs["diagnostic_mode"]).toBeDefined();
    expect(hasDefault(inputs["diagnostic_mode"], "summary")).toBe(true);
    expect(metadata).toContain(
      "        INPUT_DIAGNOSTIC_MODE: ${{ inputs.diagnostic_mode }}",
    );
    for (const name of ROOT_MODEL_INPUTS) {
      expect(inputs[name]).toBeDefined();
      expect(hasDefault(inputs[name], "")).toBe(true);
      expect(metadata).toContain(
        `        INPUT_${name.toUpperCase()}: \${{ inputs.${name} }}`,
      );
    }
    for (const name of [
      "codex_api_key",
      "codex_gateway_enabled",
      "claude_gateway_enabled",
      "claude_gateway_main_model",
    ]) {
      expect(inputs[name]).toBeUndefined();
      expect(metadata).not.toContain(`inputs.${name}`);
    }
  });

  test("should keep the root action's legacy inputs and pass them to the run step", () => {
    const inputs = readSection("action.yml", "inputs");
    const metadata = readMetadata("action.yml");

    for (const name of LEGACY_INPUTS) {
      expect(inputs[name]).toBeDefined();
    }
    for (const name of [
      "prompt",
      "settings",
      "claude_args",
      "plugins",
      "plugin_marketplaces",
    ]) {
      expect(hasDefault(inputs[name], "")).toBe(true);
    }
    expect(hasDefault(inputs["show_full_output"], "false")).toBe(true);
    expect(metadata).toContain(
      "        CLAUDE_ARGS: ${{ inputs.claude_args }}",
    );
    expect(metadata).toContain(
      "        INPUT_SHOW_FULL_OUTPUT: ${{ inputs.show_full_output }}",
    );
  });

  test("should not pass credentials from inputs to steps after the run step", () => {
    const steps = readMetadata("action.yml").split(/^    - name: /m);
    const later = steps.slice(
      steps.findIndex((step) => step.startsWith("Run Claude Code Action")) + 1,
    );

    expect(later.length).toBeGreaterThan(0);
    for (const step of later) {
      const body = step.replace(/^      if: .+$/m, "");
      expect(body).not.toMatch(
        /inputs\.|env\.|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN/,
      );
    }
  });

  test("the root action uses only the job token for GitHub and does not revoke it", () => {
    const metadata = readMetadata("action.yml");
    const inputs = readSection("action.yml", "inputs");
    expect(inputs.github_token).toBeUndefined();
    expect(inputs.additional_permissions).toBeUndefined();
    expect(metadata).toContain("DEFAULT_WORKFLOW_TOKEN: ${{ github.token }}");
    expect(metadata).toContain("token: ${{ github.token }}");
    expect(metadata).not.toMatch(
      /\/installation\/token|APP_TOKEN|OVERRIDE_GITHUB_TOKEN/,
    );
  });

  test("should keep restrict_untrusted_prs on by default and pass it to the run step", () => {
    const metadata = readMetadata("action.yml");

    expect(metadata).toMatch(
      /^  restrict_untrusted_prs:\n    description: .+\n    required: false\n    default: "true"$/m,
    );
    expect(metadata).toMatch(
      /^        RESTRICT_UNTRUSTED_PRS: \$\{\{ inputs\.restrict_untrusted_prs \}\}$/m,
    );
  });

  test("should refuse fork pull requests by default and pass the input to the run step", () => {
    const metadata = readMetadata("action.yml");

    expect(metadata).toMatch(
      /^  allow_fork_prs:\n    description: .+\n    required: false\n    default: "false"$/m,
    );
    expect(metadata).toMatch(
      /^        ALLOW_FORK_PRS: \$\{\{ inputs\.allow_fork_prs \}\}$/m,
    );
  });

  test("should start each of the action's scripts with the same Bun options", () => {
    const commands = readMetadata("action.yml")
      .replace(/\\\n\s*/g, "")
      .split("\n")
      .filter((line) => line.includes("${GITHUB_ACTION_PATH}/src/"));

    expect(commands).toHaveLength(2);
    for (const command of commands) {
      expect(command).toContain(
        ' --no-env-file --config="${GITHUB_ACTION_PATH}/bunfig.toml"' +
          ' --tsconfig-override="${GITHUB_ACTION_PATH}/tsconfig.json"' +
          " run ${GITHUB_ACTION_PATH}/src/entrypoints/",
      );
    }
  });

  describe.each(["action.yml", "base-action/action.yml"])("%s", (path) => {
    test("should turn off Bun's transpiler cache for the action's scripts", () => {
      const steps = stepsRunningScripts(path);

      // Both metadata files run two scripts: the root run/cleanup entrypoints
      // and the base action's input preflight plus run entrypoint.
      expect(steps).toHaveLength(2);
      for (const step of steps) {
        expect(step).toMatch(
          /^      env:\n(?: {8}.*\n|\n)*? {8}BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0"$/m,
        );
      }
    });

    test("should exec exactly one entrypoint step", () => {
      const steps = stepsRunningEntrypoint(path);

      expect(steps).toHaveLength(1);
      expect(steps[0]).toMatch(
        /^      run: \|\n(?: {8}.*\n|\n)*? {8}exec bun /m,
      );
    });

    test.each([0, 3])(
      "should not run what is added to the script meanwhile (exit %i)",
      async (code) => {
        const { output, exitCode } = await runStep(
          path,
          `printf '\\necho added\\n' >> "$STEP"; echo ran; exit ${code}`,
        );

        expect(output).toBe("ran\n");
        expect(exitCode).toBe(code);
      },
    );

    test("should let Bun clean up when the step is interrupted", async () => {
      const { output, exitCode } = await runStep(
        path,
        `exec "${process.execPath}" -e 'process.once("SIGINT", () => { console.log("cleaned up"); process.exit(130) }); setTimeout(() => {}, 5000); console.log("started")'`,
        true,
      );

      expect(output).toBe("started\ncleaned up\n");
      expect(exitCode).toBe(130);
    });
  });

  test("should not put step outputs into shell scripts", () => {
    // A session can write step outputs, so an expression in a script could run
    // its commands. Scripts have to read these values from the environment.
    const lines = readMetadata("action.yml").split("\n");
    const inScripts: string[] = [];
    let scriptIndent: number | null = null;
    for (const line of lines) {
      const indent = line.search(/\S/);
      if (scriptIndent !== null && indent !== -1 && indent <= scriptIndent) {
        scriptIndent = null;
      }
      if (scriptIndent !== null && line.includes("${{ steps.")) {
        inScripts.push(line.trim());
      }
      const run = line.match(/^(\s*)run: \|/);
      if (run) scriptIndent = run[1]!.length;
    }
    expect(inScripts).toEqual([]);
  });
});

const preflightScript = fileURLToPath(
  new URL("../base-action/src/input-preflight.ts", import.meta.url),
);

/** Environment names the preflight reads verbatim; each test sets its own. */
const PREFLIGHT_OWNED_ENV = new Set([
  "GITHUB_OUTPUT",
  "GITHUB_WORKSPACE",
  "CLAUDE_WORKING_DIR",
  "ANTHROPIC_MODEL",
]);

interface PreflightResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
}

/** Runs the real offline preflight script against a temp workspace. */
function runInputPreflight(
  inputs: Readonly<Record<string, string>>,
  workspace: string,
): PreflightResult {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value === undefined ||
      key.startsWith("INPUT_") ||
      PREFLIGHT_OWNED_ENV.has(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  env.GITHUB_WORKSPACE = workspace;
  env.RUNNER_TEMP = workspace;
  env.GITHUB_OUTPUT = join(workspace, "github-output.txt");
  // The runner creates the outputs file; `core.setOutput` requires it to exist.
  writeFileSync(env.GITHUB_OUTPUT, "");
  for (const [name, value] of Object.entries(inputs)) {
    env[`INPUT_${name.toUpperCase()}`] = value;
  }

  const result = spawnSync(process.execPath, [preflightScript], {
    cwd: workspace,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: existsSync(env.GITHUB_OUTPUT)
      ? readFileSync(env.GITHUB_OUTPUT, "utf8")
      : "",
  };
}

/**
 * Reads the mode the preflight published. `@actions/core` writes step outputs
 * with a heredoc delimiter, so the value is the line after the `mode<<` marker.
 */
const publishedMode = (output: string) => {
  const lines = output.split("\n").map((line) => line.trim());
  const marker = lines.findIndex((line) => line.startsWith("mode<<"));
  const value = marker === -1 ? undefined : lines[marker + 1];
  return value !== undefined && /^[a-z-]+$/.test(value) ? value : undefined;
};

describe("base action input preflight", () => {
  const installStep = splitSteps("base-action/action.yml").find((step) =>
    step.startsWith("Install Claude Code\n"),
  );
  const installCondition = installStep?.match(/^      if: (.+)$/m)?.[1];
  const installerMode = installCondition?.match(
    /^steps\.preflight\.outputs\.mode == '([a-z-]+)'$/,
  )?.[1];

  test("should install Claude only for the legacy contract", () => {
    expect(installerMode).toBe("legacy-claude");
  });

  test("should keep the default inputs legacy and let the Claude install run", () => {
    const workspace = mkdtempSync(join(tmpdir(), "preflight-"));
    try {
      const result = runInputPreflight(
        {
          prompt: "hello",
          // A legacy workflow may pass Claude arguments; the default `agent_args`
          // is an empty array, so it must not be treated as a conflict.
          claude_args: "--max-turns 3",
          agent_backend: "claude",
          install_policy: "auto",
          agent_args: "[]",
          execution_format: "auto",
          capture_native_output: "false",
        },
        workspace,
      );

      const mode = publishedMode(result.output);
      expect(result.status).toBe(0);
      expect(mode).toBe("legacy-claude");
      // The installer condition accepts exactly this mode.
      expect(mode).toBe(installerMode);
      // The preflight offers a candidate prompt path but creates nothing.
      expect(existsSync(join(workspace, "claude-action", "prompt.txt"))).toBe(
        false,
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("should preflight legacy credentials without writing or echoing them", () => {
    const workspace = mkdtempSync(join(tmpdir(), "preflight-"));
    try {
      const result = runInputPreflight(
        { prompt: "hello", anthropic_api_key: "sk-ant-preflight-not-real" },
        workspace,
      );

      expect(result.status).toBe(0);
      expect(publishedMode(result.output)).toBe("legacy-claude");
      expect(result.output).not.toContain("sk-ant");
      expect(result.stdout).not.toContain("sk-ant");
      expect(result.stderr).not.toContain("sk-ant");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("should select the agent contract for new inputs and skip the Claude install", () => {
    const workspace = mkdtempSync(join(tmpdir(), "preflight-"));
    try {
      writeFileSync(
        join(workspace, "agent-config.json"),
        JSON.stringify({
          schemaVersion: 1,
          policy: { profile: "workspace-write" },
        }),
      );

      const result = runInputPreflight(
        {
          prompt: "hello",
          agent_backend: "codex",
          agent_config: "agent-config.json",
        },
        workspace,
      );

      const mode = publishedMode(result.output);
      expect(result.status).toBe(0);
      expect(mode).toBe("agent");
      // The installer condition does not accept the agent mode.
      expect(mode).not.toBe(installerMode);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("should refuse the agent contract without an explicit policy profile", () => {
    const workspace = mkdtempSync(join(tmpdir(), "preflight-"));
    try {
      const result = runInputPreflight(
        { prompt: "hello", agent_backend: "codex" },
        workspace,
      );

      expect(result.status).not.toBe(0);
      expect(publishedMode(result.output)).toBeUndefined();
      // The step must fail closed instead of publishing a mode, so the Claude
      // installer stays skipped rather than being guessed.
      expect(result.stdout).toContain("agent_config");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("should reject a Claude credential collected for another backend", () => {
    const workspace = mkdtempSync(join(tmpdir(), "preflight-"));
    try {
      const result = runInputPreflight(
        {
          prompt: "hello",
          agent_backend: "codex",
          anthropic_api_key: "sk-ant-preflight-not-real",
        },
        workspace,
      );

      expect(result.status).not.toBe(0);
      expect(publishedMode(result.output)).toBeUndefined();
      // The conflicting input is named, but its value is never echoed.
      expect(result.stdout).toContain("anthropic_api_key");
      expect(result.stdout).not.toContain("sk-ant");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
