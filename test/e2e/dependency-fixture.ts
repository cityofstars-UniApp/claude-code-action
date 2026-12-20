import { createHash } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function createDependencyFixture(
  root: string,
  escapingLink?: string,
) {
  const archiveRoot = await mkdtemp(join(root, "dependency-fixture-"));
  const packageRoot = join(archiveRoot, "package");
  const bin = { "fixture-check": "index.js" };
  await mkdir(packageRoot, { recursive: true });
  if (escapingLink !== undefined)
    await symlink(escapingLink, join(packageRoot, "fixture-link"));
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: "fixture-check",
      version: "1.0.0",
      main: "index.js",
      bin,
      scripts: { postinstall: "touch lifecycle-executed" },
    }),
  );
  await writeFile(
    join(packageRoot, "index.js"),
    "#!/usr/bin/env node\nmodule.exports = 42;\n",
    { mode: 0o755 },
  );
  const tarball = (await Bun.$`tar -czf - -C ${archiveRoot} package`.quiet())
    .stdout;
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  const dependencies = { "fixture-check": "1.0.0" };
  const name = "fixture-worktree";
  return {
    files: [
      { path: "AGENTS.md", content: "# Local implementation fixture\n" },
      {
        path: "package.json",
        content: JSON.stringify({
          name,
          dependencies,
          trustedDependencies: ["fixture-check"],
          scripts: {
            postinstall: "touch lifecycle-executed",
            typecheck: "fixture-check",
            "format:check": "fixture-check",
          },
        }),
      },
      {
        path: "bun.lock",
        content: JSON.stringify({
          lockfileVersion: 1,
          configVersion: 0,
          workspaces: { "": { name, dependencies } },
          packages: {
            "fixture-check": ["fixture-check@1.0.0", "", { bin }, integrity],
          },
        }),
      },
      {
        path: "dependency-check.test.ts",
        content:
          'import {expect, test} from "bun:test"; import value from "fixture-check"; test("locked dependency", () => expect(value).toBe(42));\n',
      },
    ],
    fetchTarball: (async (url, init) => {
      if (
        url !==
          "https://registry.npmjs.org/fixture-check/-/fixture-check-1.0.0.tgz" ||
        init?.redirect !== "error" ||
        init.headers !== undefined
      )
        throw new Error("Unexpected registry request");
      return new Response(tarball);
    }) as typeof fetch,
  };
}
