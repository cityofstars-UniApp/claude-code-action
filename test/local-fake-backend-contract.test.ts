import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { YAML } from "bun";

const root = join(import.meta.dir, "..");
const activeRoots = [
  "config",
  "src",
  "test",
  ".github",
  "docs",
  "README.md",
  "CONTRIBUTING.md",
  "AGENTS.md",
] as const;
const ignoredDirectories = new Set([
  ".git",
  ".artifacts",
  "node_modules",
  "history",
]);

test("hosted backend selectors do not expose the local fake backend", () => {
  const workflow = YAML.parse(
    readFileSync(join(root, ".github/workflows/agent-smoke-test.yml"), "utf8"),
  ) as {
    on?: {
      workflow_dispatch?: {
        inputs?: {
          backend?: { options?: unknown };
        };
      };
    };
  };
  expect(
    workflow.on?.workflow_dispatch?.inputs?.backend?.options,
  ).not.toContain("fake");
});

test("fake E2E is wired into deterministic CI", () => {
  const workflow = YAML.parse(
    readFileSync(
      join(root, ".github/workflows/managed-agent-tests.yml"),
      "utf8",
    ),
  ) as {
    jobs?: Record<string, { steps?: readonly { run?: unknown }[] }>;
  };
  const job = workflow.jobs?.["fake-e2e"];
  expect(job).toBeDefined();
  const commands = (job?.steps ?? [])
    .map((step) => step.run)
    .filter((value): value is string => typeof value === "string")
    .join("\n");
  expect(commands).toContain(
    "install -y --no-install-recommends bubblewrap ripgrep",
  );
  expect(commands).toContain("bun run e2e:local --flow comment --case success");
  expect(commands).toContain(
    "bun run e2e:local --flow pr-review --case one-finding",
  );
  expect(commands).toContain(
    "bun run e2e:local --flow pr-review --case invalid-result",
  );
  expect(commands).toContain(
    "bun run e2e:local --flow pr-review --case resume",
  );
  expect(commands).toContain(
    "bun run e2e:local --flow pr-review --case stale-head",
  );
  expect(commands).toContain(
    "bun run e2e:local --flow pr-review --case one-finding --max-parallel-nodes 2",
  );
  expect(commands).toContain(
    "bun run e2e:local --flow pr-review --case one-finding --max-parallel-nodes 3",
  );
});

test("active code and documentation use the flow/node prompt layout", () => {
  const files = activeRoots.flatMap((entry) => collectFiles(join(root, entry)));
  const oldPath = ["config", "prompts", "review"].join("/");
  const offenders = files.filter((file) =>
    readFileSync(file, "utf8").includes(oldPath),
  );
  expect(offenders.map((file) => relative(root, file))).toEqual([]);
});

function collectFiles(path: string): string[] {
  const name = path.split(/[\\/]/).at(-1) ?? path;
  if (ignoredDirectories.has(name)) return [];
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return [path];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (ignoredDirectories.has(entry.name)) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(child));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}
