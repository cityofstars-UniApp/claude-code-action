export function lockedBunInstallArgs(port: number): string[] {
  return [
    "--no-env-file",
    "install",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--backend=copyfile",
    "--linker=hoisted",
    "--network-concurrency=16",
    `--registry=http://127.0.0.1:${port}`,
  ];
}

if (import.meta.main) {
  // Loopback in the installer's network namespace connects only to the
  // Host's restricted Unix broker.
  const broker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const { pathname, search } = new URL(request.url);
      return fetch(`http://registry.invalid${pathname}${search}`, {
        unix: "/agent/install/registry.sock",
      });
    },
  });

  try {
    const install = Bun.spawn(
      [process.execPath, ...lockedBunInstallArgs(broker.port!)],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    process.exitCode = await install.exited;
  } finally {
    await broker.stop(true);
  }
}
