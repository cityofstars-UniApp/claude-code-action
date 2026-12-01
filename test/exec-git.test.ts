import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execGit } from "../src/github/operations/branch";

const originalCwd = process.cwd();
let dir: string;
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "exec-git-"));
  process.chdir(dir);
  const git = (...args: string[]) => execFileSync("git", args);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-q", "--detach");
  git("commit", "-q", "--allow-empty", "-m", "a subject");
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});

test("execGit logs git's output, which can hold a commit's subject, through console", () => {
  execGit(["checkout", "main", "--"]);
  expect(String(logSpy.mock.calls)).toContain("a subject");
});

test("execGit throws when git fails, and logs why", () => {
  expect(() => execGit(["checkout", "no-such-branch", "--"])).toThrow(
    "Command failed: git checkout no-such-branch --",
  );
  expect(String(logSpy.mock.calls)).toContain("no-such-branch");
});

test("execGit doesn't wait for a process that a hook leaves running", () => {
  mkdirSync(join(dir, ".git/hooks"), { recursive: true });
  const hook = join(dir, ".git/hooks/post-checkout");
  const nodeExecutable = execFileSync("node", ["-p", "process.execPath"], {
    encoding: "utf8",
  }).trim();
  const childScript = join(dir, "linger.cjs");
  const launcherScript = join(dir, "launch.cjs");
  writeFileSync(childScript, "setTimeout(() => {}, 20_000);\n");
  // ChildProcess.pid is a native PID; Git Bash's $! is an MSYS PID on Windows.
  // Keep the output descriptors inherited so this still detects pipe draining.
  writeFileSync(
    launcherScript,
    `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, [${JSON.stringify(childScript)}], {
  stdio: "inherit",
  detached: true,
});
child.once("spawn", () => {
  writeFileSync("pid", String(child.pid));
  child.unref();
});
`,
  );
  const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    hook,
    `#!/bin/sh\nexec ${shellQuote(nodeExecutable.replaceAll("\\", "/"))} ${shellQuote(launcherScript.replaceAll("\\", "/"))}\n`,
    { mode: 0o755 },
  );
  const start = Date.now();
  let childPid: number | undefined;
  try {
    execGit(["checkout", "main", "--"]);
    const duration = Date.now() - start;
    childPid = Number(readFileSync(join(dir, "pid"), "utf8"));
    expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
    expect(process.kill(childPid, 0)).toBe(true);
    expect(duration).toBeLessThan(10_000);
  } finally {
    if (childPid === undefined) {
      try {
        childPid = Number(readFileSync(join(dir, "pid"), "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (
      childPid !== undefined &&
      Number.isSafeInteger(childPid) &&
      childPid > 0
    ) {
      try {
        process.kill(childPid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }
}, 30_000);
