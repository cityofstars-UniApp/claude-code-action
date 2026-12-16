import { mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { ScenarioFile } from "./scenario";

export async function fixtureGit(
  cwd: string,
  ...args: string[]
): Promise<string> {
  const trustedPaths =
    process.platform === "win32"
      ? [
          await realpath(cwd),
          ...args.filter((arg) => isAbsolute(arg) && arg.endsWith(".git")),
        ]
      : [];
  const safeDirectories = trustedPaths.flatMap((path) => [
    "-c",
    `safe.directory=${path.replaceAll("\\", "/")}`,
  ]);
  const child = Bun.spawn(["git", ...safeDirectories, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(`Fixture git ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trimEnd();
}

export async function prepareLocalGitFixture(input: {
  readonly root: string;
  readonly baseBranch: string;
  readonly files: readonly ScenarioFile[];
}) {
  const { root, baseBranch } = input;
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  await mkdir(seed, { recursive: true });
  await fixtureGit(
    root,
    "init",
    "--bare",
    "--initial-branch",
    baseBranch,
    remote,
  );
  await fixtureGit(seed, "init", "--initial-branch", baseBranch);
  for (const file of input.files) {
    const target = join(seed, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, { mode: file.mode ?? 0o600 });
  }
  await fixtureGit(seed, "add", "--all");
  await fixtureGit(
    seed,
    "-c",
    "user.name=Fake Agent",
    "-c",
    "user.email=fake@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "Seed local implementation fixture",
  );
  const baseSha = await fixtureGit(seed, "rev-parse", "HEAD");
  await fixtureGit(
    seed,
    "push",
    "--no-force",
    remote,
    `HEAD:refs/heads/${baseBranch}`,
  );
  return {
    remote,
    baseBranch,
    baseSha,
    async checkout(path: string, branch: string) {
      await fixtureGit(
        root,
        "clone",
        "--no-local",
        "--no-checkout",
        "--",
        remote,
        path,
      );
      await fixtureGit(path, "remote", "remove", "origin");
      await fixtureGit(path, "switch", "-c", branch, baseSha);
      await fixtureGit(path, "config", "user.name", "Fake Agent");
      await fixtureGit(path, "config", "user.email", "fake@example.invalid");
    },
    async readBranch(branch: string): Promise<string | undefined> {
      await fixtureGit(root, "check-ref-format", `refs/heads/${branch}`);
      const refs = await fixtureGit(
        remote,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/heads",
      );
      const prefix = `refs/heads/${branch} `;
      return refs
        .split("\n")
        .find((line) => line.startsWith(prefix))
        ?.slice(prefix.length);
    },
  };
}
