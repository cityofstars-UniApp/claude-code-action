import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const readMetadata = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const stepsRunningScripts = (path: string) =>
  readMetadata(path)
    .split(/^    - name: /m)
    .filter((step) => step.includes("${GITHUB_ACTION_PATH}/src/"));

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
  body !== undefined && new RegExp(`^ {4}default: "${value}"$`, "m").test(body);

// Inputs the action and the standalone base action had before the multi-backend work.
const LEGACY_INPUTS = [
  "prompt",
  "settings",
  "claude_args",
  "anthropic_api_key",
  "claude_code_oauth_token",
  "anthropic_federation_rule_id",
  "anthropic_organization_id",
  "show_full_output",
  "path_to_claude_code_executable",
  "path_to_bun_executable",
  "plugins",
  "plugin_marketplaces",
];

/** Runs the first step that starts Bun, with a shell script in place of Bun. */
async function runStep(path: string, fakeBun: string, interrupt = false) {
  const step = stepsRunningScripts(path)[0]!;
  const script = step
    .match(/^      run: \|\n((?: {8}.*\n|\n)+)/m)![1]!
    .replace(/^ {8}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "action-step-"));
  try {
    writeFileSync(join(dir, "step.sh"), script);
    writeFileSync(join(dir, "bun"), `#!/bin/bash\n${fakeBun}\n`, {
      mode: 0o755,
    });
    const child = spawn(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", join(dir, "step.sh")],
      {
        env: {
          PATH: `${dir}:${process.env.PATH}`,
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
    expect(outputTargets("base-action/action.yml")).toEqual({
      conclusion: "run_claude.conclusion",
      execution_file: "run_claude.execution_file",
      structured_output: "run_claude.structured_output",
      session_id: "run_claude.session_id",
    });
  });

  test("should keep the base action's run_claude step that publishes them", () => {
    expect(readMetadata("base-action/action.yml")).toMatch(
      /^    - name: Run Claude Code Action\n      shell: bash\n      id: run_claude\n/m,
    );
  });

  test("should keep the root action's six outputs on the run step", () => {
    expect(outputTargets("action.yml")).toEqual({
      conclusion: "run.conclusion",
      execution_file: "run.execution_file",
      branch_name: "run.branch_name",
      github_token: "run.github_token",
      structured_output: "run.structured_output",
      session_id: "run.session_id",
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
      "path_to_claude_code_executable",
      "path_to_bun_executable",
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
      "path_to_claude_code_executable",
      "path_to_bun_executable",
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
    expect(metadata).toContain(
      "        INPUT_PATH_TO_CLAUDE_CODE_EXECUTABLE: ${{ inputs.path_to_claude_code_executable }}",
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
      if (body.includes("outputs.github_token")) {
        expect(step).toContain("inputs.github_token == ''");
      }
    }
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

      expect(steps).toHaveLength(path === "action.yml" ? 2 : 1);
      for (const step of steps) {
        expect(step).toMatch(
          /^      env:\n(?: {8}.*\n|\n)*? {8}BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0"$/m,
        );
      }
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
