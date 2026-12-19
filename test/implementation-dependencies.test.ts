import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { probeIsolatedCli } from "../base-action/src/runtime/isolated-cli";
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

test.skipIf(!isolatedLinux && process.env.REQUIRE_LINUX_ISOLATION !== "1")(
  "locked Bun installation succeeds in an isolated worktree and fails closed before a partial checkout can be used",
  async () => {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "implement-deps-test-"),
    );
    try {
      const fixture = await createDependencyFixture(root);
      const secret = "secret-from-host-token-or-error-output";
      const prepare = async (name: string) => {
        const workspace = join(root, name, "worktree");
        await mkdir(workspace, { recursive: true });
        if (name !== "missing-lockfile") {
          for (const { path, content } of fixture.files)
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
        const run = prepareImplementationDependencies({
          workspace,
          workflowSignal: abort.signal,
          timeoutMs: name === "timeout" ? 1000 : undefined,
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
            return fixture.fetchTarball(url, init);
          }) as typeof fetch,
        });
        if (name === "success") {
          await run;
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
                : name;
          await expect(run).rejects.toThrow(`(${category})`);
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
