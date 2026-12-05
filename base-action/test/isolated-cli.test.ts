import { afterEach, expect, test } from "bun:test";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  probeIsolatedCli,
  spawnIsolatedCli,
} from "../src/runtime/isolated-cli";

const hasBwrap =
  process.platform === "linux" &&
  existsSync("/usr/bin/bwrap") &&
  (() => {
    try {
      accessSync("/usr/bin/bwrap", constants.X_OK);
      return true;
    } catch {
      return false;
    }
  })();
const isolatedAvailable = hasBwrap
  ? await probeIsolatedCli().then(
      () => true,
      () => false,
    )
  : false;
const isolatedTest = test.skipIf(!isolatedAvailable);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

async function text(stream: NodeJS.ReadableStream): Promise<string> {
  let output = "";
  for await (const chunk of stream) output += chunk.toString();
  return output;
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "isolated-cli-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const runtimeDir = join(root, "runtime");
  mkdirSync(workspace);
  mkdirSync(home);
  mkdirSync(runtimeDir);
  mkdirSync(join(workspace, ".git"));
  writeFileSync(join(workspace, ".git", "HEAD"), "host-secret\n");

  const hostTempMarker = join(root, "host-temp-marker");
  writeFileSync(hostTempMarker, "host-only\n");

  const command = join(runtimeDir, "check.sh");
  writeFileSync(
    command,
    `#!/bin/sh
set -eu
[ "$PWD" = "$EXPECTED_WORKSPACE" ]
[ "$HOME" = "$EXPECTED_HOME" ]
[ "$TMPDIR" = "/tmp" ]
[ ! -e "$EXPECTED_WORKSPACE/.git/HEAD" ]
[ ! -e "$HOST_TEMP_MARKER" ]
[ ! -e /var/run/docker.sock ]
[ -z "\${GITHUB_TOKEN+x}" ]
[ -z "\${HOST_AMBIENT_TOKEN+x}" ]
[ "$1" = "literal; argument" ]
printf ok > "$HOME/write-ok"
if (printf no > "$EXPECTED_RUNTIME/write-fail") 2>/dev/null; then exit 41; fi
if (printf no > "$EXPECTED_WORKSPACE/write-fail") 2>/dev/null; then exit 42; fi
printf isolated
`,
    { mode: 0o755 },
  );
  chmodSync(command, 0o755);

  return {
    root,
    workspace,
    home,
    runtimeDir,
    command,
    hostTempMarker,
  };
}

isolatedTest(
  "runs the staged CLI with private mounts, environment and temp",
  async () => {
    const fixture = setup();
    const previousAmbient = process.env.HOST_AMBIENT_TOKEN;
    process.env.HOST_AMBIENT_TOKEN = "host-secret";
    try {
      const child = spawnIsolatedCli({
        workspace: fixture.workspace,
        home: fixture.home,
        runtimeDir: fixture.runtimeDir,
        command: fixture.command,
        args: ["literal; argument"],
        env: {
          EXPECTED_WORKSPACE: fixture.workspace,
          EXPECTED_HOME: fixture.home,
          EXPECTED_RUNTIME: fixture.runtimeDir,
          HOST_TEMP_MARKER: fixture.hostTempMarker,
          GITHUB_TOKEN: "must-not-reach-cli",
        },
        readOnly: true,
      });
      const stdout = text(child.process.stdout);
      const stderr = text(child.process.stderr);
      expect(await child.exited).toEqual({ code: 0, signal: null });
      expect(await stdout).toBe("isolated");
      expect(await stderr).toBe("");
      expect(existsSync(join(fixture.home, "write-ok"))).toBe(true);
      expect(existsSync(join(fixture.workspace, "write-fail"))).toBe(false);
      expect(existsSync(join(fixture.runtimeDir, "write-fail"))).toBe(false);
    } finally {
      if (previousAmbient === undefined) delete process.env.HOST_AMBIENT_TOKEN;
      else process.env.HOST_AMBIENT_TOKEN = previousAmbient;
    }
  },
);

isolatedTest("termination is bounded and idempotent", async () => {
  const fixture = setup();
  const command = join(fixture.runtimeDir, "wait.sh");
  writeFileSync(command, "#!/bin/sh\nwhile :; do sleep 1; done\n", {
    mode: 0o755,
  });
  chmodSync(command, 0o755);
  const child = spawnIsolatedCli({
    workspace: fixture.workspace,
    home: fixture.home,
    runtimeDir: fixture.runtimeDir,
    command,
    args: [],
    env: {},
    readOnly: true,
  });
  const first = child.terminate();
  expect(child.terminate()).toBe(first);
  await first;
  const result = await child.exited;
  expect(result.code !== null || result.signal !== null).toBe(true);
});

isolatedTest(
  "mounts repository review roots at stable read-only paths",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "isolated-cli-context-"));
    roots.push(root);
    const sandboxRoot = join(root, "sandbox");
    const home = join(root, "home");
    const runtimeDir = join(root, "runtime");
    mkdirSync(join(sandboxRoot, "workspace"), { recursive: true });
    mkdirSync(join(sandboxRoot, "base"), { recursive: true });
    mkdirSync(join(sandboxRoot, "review"), { recursive: true });
    mkdirSync(home);
    mkdirSync(runtimeDir);
    writeFileSync(join(sandboxRoot, "workspace", "file.txt"), "head\n");
    writeFileSync(join(sandboxRoot, "base", "file.txt"), "base\n");
    writeFileSync(join(sandboxRoot, "review", "changes.diff"), "+head\n");
    const command = join(runtimeDir, "context-check.sh");
    writeFileSync(
      command,
      `#!/bin/sh
set -eu
[ "$PWD" = "/agent/workspace" ]
[ "$(cat /agent/workspace/file.txt)" = "head" ]
[ "$(cat /agent/base/file.txt)" = "base" ]
grep -q '^+head$' /agent/review/changes.diff
if (printf no > /agent/base/write-fail) 2>/dev/null; then exit 41; fi
if (printf no > /agent/review/write-fail) 2>/dev/null; then exit 42; fi
printf context-ok
`,
      { mode: 0o755 },
    );
    chmodSync(command, 0o755);

    const child = spawnIsolatedCli({
      workspace: sandboxRoot,
      workspaceTarget: "/agent",
      cwdTarget: "/agent/workspace",
      home,
      runtimeDir,
      command,
      args: [],
      env: {},
      readOnly: true,
    });
    const stdout = text(child.process.stdout);
    const stderr = text(child.process.stderr);
    expect(await child.exited).toEqual({ code: 0, signal: null });
    expect(await stdout).toBe("context-ok");
    expect(await stderr).toBe("");
    expect(existsSync(join(sandboxRoot, "base", "write-fail"))).toBe(false);
    expect(existsSync(join(sandboxRoot, "review", "write-fail"))).toBe(false);
  },
);
