import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { probeIsolatedCli } from "../base-action/src/runtime/isolated-cli";
import { lockedBunInstallArgs } from "../src/flows/dependency-install-sandbox";
import {
  prepareImplementationDependencies,
  type DependencyPreparationEvidence,
} from "../src/flows/implementation-dependencies";
import { createDependencyFixture } from "./e2e/dependency-fixture";

const isolatedLinux =
  process.platform === "linux" &&
  (await probeIsolatedCli().then(
    () => true,
    () => false,
  ));

test("the fixed Bun install invocation explicitly disables lifecycle scripts", () => {
  expect(lockedBunInstallArgs(1234)).toEqual([
    "--no-env-file",
    "install",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--backend=copyfile",
    "--linker=hoisted",
    "--network-concurrency=16",
    "--registry=http://127.0.0.1:1234",
  ]);
});

test.skipIf(!isolatedLinux && process.env.REQUIRE_LINUX_ISOLATION !== "1")(
  "locked Bun installation succeeds in an isolated worktree and fails closed before a partial checkout can be used",
  async () => {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "implement-deps-test-"),
    );
    try {
      const fixture = await createDependencyFixture(root);
      const escapingLink = "../../package.json";
      const escapingFixture = await createDependencyFixture(root, escapingLink);
      const secret = "secret-from-host-token-or-error-output";
      const prepare = async (name: string) => {
        const escaping = name === "escaping-installed-link";
        const dependency = escaping ? escapingFixture : fixture;
        const workspace = join(root, name, "worktree");
        await mkdir(workspace, { recursive: true });
        if (name !== "missing-lockfile") {
          for (const { path, content } of dependency.files)
            await writeFile(join(workspace, path), content);
        }
        if (name === "unsupported-lockfile")
          await writeFile(join(workspace, "yarn.lock"), secret);
        if (name === "symlink-lockfile") {
          const target = join(root, "outside-lock");
          await writeFile(
            target,
            fixture.files.find(({ path }) => path === "bun.lock")!.content,
          );
          await rm(join(workspace, "bun.lock"));
          await symlink(target, join(workspace, "bun.lock"));
        }
        if (name === "unsafe-tree")
          await symlink(root, join(workspace, "node_modules"));
        const abort = new AbortController();
        let evidence: DependencyPreparationEvidence | undefined;
        let observedInstalledEscape = false;
        const run = prepareImplementationDependencies({
          workspace,
          workflowSignal: abort.signal,
          timeoutMs: name === "timeout" ? 1000 : undefined,
          beforeValidateInstalledTree: escaping
            ? async (installed) => {
                const link = join(installed, "fixture-check", "fixture-link");
                try {
                  expect(await readlink(link)).toBe(escapingLink);
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
                  // Bun 1.4.4 drops the tarball's link. Materialize it at
                  // the validation boundary to exercise the Host check.
                  await symlink(escapingLink, link);
                }
                observedInstalledEscape = true;
              }
            : undefined,
          removeScratch:
            name === "cleanup-failed"
              ? async () => {
                  throw new Error(secret);
                }
              : undefined,
          record: (result) => {
            evidence = result;
          },
          fetchTarball: (async (url, init) => {
            if (name === "install-failed") throw new Error(secret);
            if (name === "bad-integrity")
              return new Response("invalid archive");
            if (name === "cancelled") abort.abort(new Error(secret));
            if (name === "timeout") {
              const signal = init?.signal;
              await new Promise<void>((resolve) => {
                if (signal?.aborted) resolve();
                else
                  signal?.addEventListener("abort", () => resolve(), {
                    once: true,
                  });
              });
            }
            return dependency.fetchTarball(url, init);
          }) as typeof fetch,
        });
        if (name === "success") {
          await run;
          expect(
            await readlink(
              join(workspace, "node_modules", ".bin", "fixture-check"),
            ),
          ).toBe("../fixture-check/index.js");
          expect(
            await Bun.file(
              join(workspace, "node_modules", "fixture-check", "index.js"),
            ).exists(),
          ).toBe(true);
          expect(
            await Bun.file(
              join(
                workspace,
                "node_modules",
                "fixture-check",
                "lifecycle-executed",
              ),
            ).exists(),
          ).toBe(false);
          expect(
            await Bun.file(join(workspace, "lifecycle-executed")).exists(),
          ).toBe(false);
          expect((await readdir(dirname(workspace))).sort()).toEqual([
            "dependency-tools",
            "worktree",
          ]);
          expect(evidence).toMatchObject({
            status: "installed",
            manager: "bun",
            lockfile: "bun.lock",
            cleanup: "succeeded",
          });
          expect(evidence?.lockfileSha256).toMatch(/^[a-f0-9]{64}$/);
        } else {
          const category =
            name === "symlink-lockfile"
              ? "unsupported-lockfile"
              : name === "bad-integrity"
                ? "install-failed"
                : name === "escaping-installed-link"
                  ? "unsafe-tree"
                  : name;
          await expect(run).rejects.toThrow(`(${category})`);
          if (escaping) expect(observedInstalledEscape).toBe(true);
          const remnants = await readdir(dirname(workspace));
          if (name === "cleanup-failed") {
            expect(remnants).toHaveLength(1);
            expect(remnants[0]).toMatch(/^deps-/);
          } else {
            expect(remnants).toEqual([]);
          }
          expect(evidence).toMatchObject({
            status: "failed",
            failure: category,
            cleanup: name === "cleanup-failed" ? "failed" : "succeeded",
          });
        }
        expect(JSON.stringify(evidence)).not.toContain(secret);
      };
      await prepare("success");
      for (const name of [
        "missing-lockfile",
        "unsupported-lockfile",
        "symlink-lockfile",
        "unsafe-tree",
        "escaping-installed-link",
        "install-failed",
        "bad-integrity",
        "timeout",
        "cancelled",
        "cleanup-failed",
      ]) {
        await prepare(name);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
