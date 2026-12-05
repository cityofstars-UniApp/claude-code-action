#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

const WINDOWS_ENVIRONMENT_NAMES = [
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "PATHEXT",
  "PATH",
  "TEMP",
  "TMP",
] as const;

function launcherEnvironment(): NodeJS.ProcessEnv {
  if (process.platform !== "win32") {
    // The repository-context server needs no home directory or credentials.
    return { PATH: "/usr/bin:/bin", TMPDIR: "/tmp" };
  }
  const env: NodeJS.ProcessEnv = {};
  for (const name of WINDOWS_ENVIRONMENT_NAMES) {
    const value = process.env[name];
    if (value !== undefined && !value.includes("\0")) env[name] = value;
  }
  return env;
}

const [server, bunfigPath, tsconfigPath, ...args] = process.argv.slice(2);
if (
  !server ||
  !bunfigPath ||
  !tsconfigPath ||
  !isAbsolute(server) ||
  !isAbsolute(bunfigPath) ||
  !isAbsolute(tsconfigPath) ||
  server.includes("\0") ||
  bunfigPath.includes("\0") ||
  tsconfigPath.includes("\0") ||
  args.some((arg) => arg.includes("\0"))
) {
  process.stderr.write(
    "repository context launcher requires absolute server and trusted config paths\n",
  );
  process.exit(1);
}

const child = spawn(
  process.execPath,
  [
    "--no-env-file",
    `--config=${bunfigPath}`,
    `--tsconfig-override=${tsconfigPath}`,
    server,
    ...args,
  ],
  {
    env: launcherEnvironment(),
    stdio: "inherit",
    windowsHide: true,
  },
);
child.on("error", () => {
  process.stderr.write("repository context server could not be started\n");
  process.exitCode = 1;
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
