import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("managed isolation prepares bwrap and Ubuntu user namespaces before execution", () => {
  const action = readFileSync(join(root, "action.yml"), "utf8");
  const prepare = action.indexOf("Prepare managed CLI isolation");
  const run = action.indexOf("Run managed Agent", prepare);
  expect(prepare).toBeGreaterThan(-1);
  expect(run).toBeGreaterThan(prepare);

  const setup = action.slice(prepare, run);
  expect(setup).toContain(
    "apt-get install -y --no-install-recommends bubblewrap",
  );
  expect(setup).toContain("kernel.unprivileged_userns_clone=1");
  expect(setup).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
  expect(setup).not.toContain("Skip the sandbox");
});

test("CI workflows require and execute Linux isolation lifecycle coverage", () => {
  const workflows = {
    ci: readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"),
    managed: readFileSync(
      join(root, ".github/workflows/managed-agent-tests.yml"),
      "utf8",
    ),
  };
  for (const [name, workflow] of Object.entries(workflows)) {
    expect(workflow, name).toContain("bubblewrap");
    expect(workflow, name).toContain("kernel.unprivileged_userns_clone=1");
    expect(workflow, name).toContain(
      "kernel.apparmor_restrict_unprivileged_userns=0",
    );
    expect(workflow, name).toContain('REQUIRE_LINUX_ISOLATION: "1"');
    expect(workflow, name).not.toContain("continue-on-error");
  }
  expect(workflows.managed).toContain("test/flows-result-ipc.test.ts");
  expect(workflows.managed).toContain("test/result-ipc-v2.test.ts");
  expect(workflows.managed).toContain("base-action/test/isolated-cli.test.ts");

  const lifecycle = readFileSync(
    join(root, "test/flows-result-ipc.test.ts"),
    "utf8",
  );
  expect(lifecycle).toContain('test.skipIf(process.platform === "win32")');
  expect(lifecycle).toContain("ResultUnixSocketBroker");

  const isolatedCli = readFileSync(
    join(root, "base-action/test/isolated-cli.test.ts"),
    "utf8",
  );
  expect(isolatedCli).toContain(
    "test.skipIf(!isolatedAvailable && !isolationRequired)",
  );
  expect(isolatedCli).toContain("probeIsolatedCli()");
  expect(isolatedCli).toContain("spawnIsolatedCli({");
});
