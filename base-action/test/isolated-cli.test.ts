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
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  probeIsolatedCli,
  spawnIsolatedCli,
} from "../src/runtime/isolated-cli";
import {
  RESULT_IPC_DIRECTORY_NAME,
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
  RESULT_SOCKET_NAME,
  RESULT_SOCKET_TARGET,
} from "../src/runtime/result-ipc-contract";
import { linuxIsolationRequired } from "../../test/linux-isolation";

const isolationRequired = linuxIsolationRequired();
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
const isolatedTest = test.skipIf(!isolatedAvailable && !isolationRequired);

if (process.platform === "linux") {
  test.skipIf(!isolatedAvailable && !isolationRequired)(
    "bwrap probe is mandatory when Linux isolation is required",
    async () => {
      await expect(probeIsolatedCli()).resolves.toBeUndefined();
    },
  );
}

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
  "mounts head, base and review as independently read-only entries",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "isolated-cli-context-"));
    roots.push(root);
    const taskRoot = join(root, "task");
    const head = join(taskRoot, "head");
    const base = join(taskRoot, "base");
    const review = join(taskRoot, "review");
    const home = join(taskRoot, "home");
    const runtimeDir = join(taskRoot, "runtime");
    mkdirSync(head, { recursive: true });
    mkdirSync(base, { recursive: true });
    mkdirSync(review, { recursive: true });
    mkdirSync(join(head, ".git"), { recursive: true });
    mkdirSync(home);
    mkdirSync(runtimeDir);
    writeFileSync(join(head, "file.txt"), "head\n");
    writeFileSync(join(base, "file.txt"), "base\n");
    writeFileSync(join(review, "changes.diff"), "+head\n");
    writeFileSync(join(head, ".git", "HEAD"), "host-secret\n");
    const command = join(runtimeDir, "context-check.sh");
    writeFileSync(
      command,
      `#!/bin/sh
set -eu
[ "$PWD" = "/agent/head" ]
[ "$(cat /agent/head/file.txt)" = "head" ]
[ "$(cat /agent/base/file.txt)" = "base" ]
grep -q '^+head$' /agent/review/changes.diff
[ ! -e /agent/head/.git/HEAD ]
[ ! -e /agent/unselected ]
if (printf no > /agent/head/write-fail) 2>/dev/null; then exit 41; fi
if (printf no > /agent/base/write-fail) 2>/dev/null; then exit 42; fi
if (printf no > /agent/review/write-fail) 2>/dev/null; then exit 43; fi
printf context-ok
`,
      { mode: 0o755 },
    );
    chmodSync(command, 0o755);

    const child = spawnIsolatedCli({
      taskRoot,
      mounts: [
        { scope: "head", source: head, target: "/agent/head", readOnly: true },
        { scope: "base", source: base, target: "/agent/base", readOnly: true },
        {
          scope: "review",
          source: review,
          target: "/agent/review",
          readOnly: true,
        },
      ],
      cwdTarget: "/agent/head",
      home,
      runtimeDir,
      command,
      args: [],
      env: {},
    });
    const stdout = text(child.process.stdout);
    const stderr = text(child.process.stderr);
    expect(await child.exited).toEqual({ code: 0, signal: null });
    expect(await stdout).toBe("context-ok");
    expect(await stderr).toBe("");
    expect(existsSync(join(head, "write-fail"))).toBe(false);
    expect(existsSync(join(base, "write-fail"))).toBe(false);
    expect(existsSync(join(review, "write-fail"))).toBe(false);
  },
);

isolatedTest(
  "mounts declared context result files read-only under /agent/context",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "isolated-cli-result-files-"));
    roots.push(root);
    const taskRoot = join(root, "task");
    const snapshotRoot = join(root, "snapshot");
    const contextRoot = join(root, "context");
    const head = join(snapshotRoot, "workspace");
    const first = join(contextRoot, "nodes", "router", "selection.json");
    const second = join(contextRoot, "nodes", "normalize", "candidates.json");
    const home = join(taskRoot, "home");
    const runtimeDir = join(taskRoot, "runtime");
    mkdirSync(taskRoot, { recursive: true });
    mkdirSync(head, { recursive: true });
    mkdirSync(join(first, ".."), { recursive: true });
    mkdirSync(join(second, ".."), { recursive: true });
    mkdirSync(home);
    mkdirSync(runtimeDir);
    writeFileSync(first, '{"selected":true}');
    writeFileSync(second, '{"candidates":[]}');
    const command = join(runtimeDir, "result-files-check.sh");
    writeFileSync(
      command,
      `#!/bin/sh
set -eu
[ "$(cat /agent/context/nodes/router/selection.json)" = '{"selected":true}' ]
[ "$(cat /agent/context/nodes/normalize/candidates.json)" = '{"candidates":[]}' ]
if (printf no > /agent/context/nodes/router/selection.json) 2>/dev/null; then exit 41; fi
if (printf no > /agent/context/nodes/normalize/candidates.json) 2>/dev/null; then exit 42; fi
printf result-files-ok
`,
      { mode: 0o755 },
    );
    chmodSync(command, 0o755);

    const child = spawnIsolatedCli({
      taskRoot,
      sharedRoots: [snapshotRoot, contextRoot],
      mounts: [
        {
          scope: "head",
          source: head,
          target: "/agent/workspace",
          readOnly: true,
        },
        {
          scope: "context",
          kind: "file",
          source: first,
          target: "/agent/context/nodes/router/selection.json",
          readOnly: true,
        },
        {
          scope: "context",
          kind: "file",
          source: second,
          target: "/agent/context/nodes/normalize/candidates.json",
          readOnly: true,
        },
      ],
      cwdTarget: "/agent/workspace",
      home,
      runtimeDir,
      command,
      args: [],
      env: {},
    });
    const stdout = text(child.process.stdout);
    const stderr = text(child.process.stderr);
    expect(await child.exited).toEqual({ code: 0, signal: null });
    expect(await stdout).toBe("result-files-ok");
    expect(await stderr).toBe("");
  },
);

isolatedTest("mounts a worktree as the sole writable entry", async () => {
  const root = mkdtempSync(join(tmpdir(), "isolated-cli-worktree-"));
  roots.push(root);
  const taskRoot = join(root, "task");
  const worktree = join(taskRoot, "worktree");
  const home = join(taskRoot, "home");
  const runtimeDir = join(taskRoot, "runtime");
  mkdirSync(join(worktree, ".git"), { recursive: true });
  mkdirSync(home);
  mkdirSync(runtimeDir);
  const command = join(runtimeDir, "worktree-check.sh");
  writeFileSync(
    command,
    `#!/bin/sh
set -eu
[ "$PWD" = "/agent/worktree" ]
printf sandbox-write > /agent/worktree/write-ok
printf git-write > /agent/worktree/.git/index.lock
[ ! -e /agent/base ]
[ ! -e /agent/review ]
printf worktree-ok
`,
    { mode: 0o755 },
  );
  chmodSync(command, 0o755);

  const child = spawnIsolatedCli({
    taskRoot,
    mounts: [
      {
        scope: "worktree",
        source: worktree,
        target: "/agent/worktree",
        readOnly: false,
      },
    ],
    cwdTarget: "/agent/worktree",
    home,
    runtimeDir,
    command,
    args: [],
    env: {},
  });
  const stdout = text(child.process.stdout);
  const stderr = text(child.process.stderr);
  expect(await child.exited).toEqual({ code: 0, signal: null });
  expect(await stdout).toBe("worktree-ok");
  expect(await stderr).toBe("");
  expect(existsSync(join(worktree, "write-ok"))).toBe(true);
  expect(existsSync(join(worktree, ".git", "index.lock"))).toBe(true);
});

isolatedTest(
  "mounts the fixed host-owned result IPC directory read-only",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "isolated-cli-ipc-"));
    roots.push(root);
    const taskRoot = join(root, "task");
    const head = join(taskRoot, "head");
    const ipc = join(taskRoot, RESULT_IPC_DIRECTORY_NAME);
    const home = join(taskRoot, "home");
    const runtimeDir = join(taskRoot, "runtime");
    mkdirSync(join(head, ".agent-ipc"), { recursive: true });
    mkdirSync(ipc, { recursive: true });
    mkdirSync(home);
    mkdirSync(runtimeDir);
    writeFileSync(
      join(head, ".agent-ipc", RESULT_SOCKET_NAME),
      "snapshot file\n",
    );

    const server = createServer((socket) => socket.end("connected\n"));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(join(ipc, RESULT_SOCKET_NAME), resolve);
    });

    try {
      const command = join(runtimeDir, "ipc-check.sh");
      writeFileSync(
        command,
        `#!/bin/sh
set -eu
[ "$PWD" = "/agent/head" ]
[ -S ${RESULT_SOCKET_TARGET} ]
python3 -c 'import socket; s=socket.socket(socket.AF_UNIX); s.connect("${RESULT_SOCKET_TARGET}"); assert s.recv(16)==b"connected\\n"'
[ ! -S /agent/head/.agent-ipc/${RESULT_SOCKET_NAME} ]
[ ! -e ${RESULT_IPC_MOUNT_TARGET}/extra ]
if (printf no > ${RESULT_IPC_MOUNT_TARGET}/write-fail) 2>/dev/null; then exit 41; fi
printf ipc-ok
`,
        { mode: 0o755 },
      );
      chmodSync(command, 0o755);

      const child = spawnIsolatedCli({
        taskRoot,
        mounts: [
          {
            scope: "head",
            source: head,
            target: "/agent/head",
            readOnly: true,
          },
          {
            scope: RESULT_IPC_SCOPE,
            source: ipc,
            target: RESULT_IPC_MOUNT_TARGET,
            readOnly: true,
          },
        ],
        cwdTarget: "/agent/head",
        home,
        runtimeDir,
        command,
        args: [],
        env: {},
      });
      const stdout = text(child.process.stdout);
      const stderr = text(child.process.stderr);
      const exited = await child.exited;
      const [receivedStdout, receivedStderr] = await Promise.all([
        stdout,
        stderr,
      ]);
      expect(exited, receivedStderr).toEqual({ code: 0, signal: null });
      expect(receivedStdout).toBe("ipc-ok");
      expect(receivedStderr).toBe("");
      expect(existsSync(join(ipc, "write-fail"))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
