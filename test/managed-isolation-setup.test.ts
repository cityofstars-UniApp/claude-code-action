import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("managed isolation prepares bwrap and Ubuntu user namespaces before execution", () => {
  const action = readFileSync(join(root, "action.yml"), "utf8");
  const prepare = action.indexOf("Prepare managed CLI isolation");
  const run = action.indexOf("Run Claude Code Action", prepare);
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
