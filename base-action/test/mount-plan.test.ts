import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mountTargetDirectories,
  resolveMountPlan,
  type IsolatedCliMount,
  type IsolatedCliMountScope,
} from "../src/runtime/mount-plan";
import {
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
} from "../src/runtime/result-ipc-contract";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(): { root: string; taskRoot: string } {
  const root = mkdtempSync(join(tmpdir(), "mount-plan-"));
  roots.push(root);
  const taskRoot = join(root, "task");
  mkdirSync(taskRoot);
  for (const scope of ["head", "base", "review", "worktree", "ipc"] as const) {
    mkdirSync(join(taskRoot, scope));
  }
  return { root, taskRoot };
}

function mount(
  scope: IsolatedCliMountScope,
  source: string,
  target = `/agent/${scope}`,
): IsolatedCliMount {
  return {
    scope,
    source,
    target,
    readOnly: scope !== "worktree",
  };
}

test("resolves immutable read-only head, base and review mounts", () => {
  const { taskRoot } = fixture();
  const plan = resolveMountPlan({
    taskRoot,
    cwdTarget: "/agent/head",
    mounts: [
      mount("head", join(taskRoot, "head")),
      mount("base", join(taskRoot, "base")),
      mount("review", join(taskRoot, "review")),
    ],
  });

  expect(plan.taskRoot).toBe(taskRoot);
  expect(plan.cwdTarget).toBe("/agent/head");
  expect(plan.mounts.map((entry) => entry.scope)).toEqual([
    "head",
    "base",
    "review",
  ]);
  expect(plan.mounts.every((entry) => entry.readOnly)).toBe(true);
  expect(Object.isFrozen(plan)).toBe(true);
  expect(Object.isFrozen(plan.mounts)).toBe(true);
  expect(plan.mounts.every(Object.isFrozen)).toBe(true);
  expect(mountTargetDirectories(plan)).toEqual([
    "/agent",
    "/agent/base",
    "/agent/head",
    "/agent/review",
  ]);
});

test("accepts one writable worktree mount", () => {
  const { taskRoot } = fixture();
  const plan = resolveMountPlan({
    taskRoot,
    cwdTarget: "/agent/worktree",
    mounts: [mount("worktree", join(taskRoot, "worktree"))],
  });

  expect(plan.mounts).toHaveLength(1);
  expect(plan.mounts[0]?.readOnly).toBe(false);
});

test("rejects sources outside the task root and the task root itself", () => {
  const { root, taskRoot } = fixture();

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      mounts: [mount("head", root)],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      mounts: [mount("head", taskRoot)],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
});

test("rejects duplicate and overlapping sources or targets", () => {
  const { taskRoot } = fixture();
  const head = join(taskRoot, "head");
  const nested = join(head, "nested");
  mkdirSync(nested);

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      mounts: [mount("head", head), mount("review", head)],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      mounts: [mount("head", head), mount("review", nested)],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      mounts: [
        mount("head", head, "/agent/head"),
        mount("base", join(taskRoot, "base"), "/agent/head"),
      ],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      mounts: [
        mount("head", head, "/agent/head"),
        mount("base", join(taskRoot, "base"), "/agent/head/base"),
      ],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
});

test("rejects a source symlink that escapes the task root", () => {
  const { root, taskRoot } = fixture();
  const outside = join(root, "outside");
  const link = join(taskRoot, "escaped");
  mkdirSync(outside);
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      mounts: [mount("head", link)],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
});

test("rejects protected host paths and filesystem roots", () => {
  const { taskRoot } = fixture();
  const protectedPath = join(taskRoot, "protected");
  mkdirSync(protectedPath);

  expect(() =>
    resolveMountPlan(
      {
        taskRoot,
        cwdTarget: "/agent/head",
        mounts: [mount("head", join(taskRoot, "head"))],
      },
      { protectedPaths: [protectedPath] },
    ),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot: join(taskRoot, "does-not-exist"),
      cwdTarget: "/agent/head",
      mounts: [mount("head", join(taskRoot, "head"))],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
});

test("requires cwd to exactly match a mount target", () => {
  const { taskRoot } = fixture();

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head/nested",
      mounts: [mount("head", join(taskRoot, "head"))],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/base",
      mounts: [mount("head", join(taskRoot, "head"))],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
});

test("enforces scope permissions and worktree scope combinations", () => {
  const { taskRoot } = fixture();
  const head = mount("head", join(taskRoot, "head"));
  const worktree = mount("worktree", join(taskRoot, "worktree"));

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      mounts: [{ ...head, readOnly: false }],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/worktree",
      mounts: [{ ...worktree, readOnly: true }],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/worktree",
      mounts: [worktree, head],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/worktree",
      mounts: [worktree, mount("base", join(taskRoot, "base"))],
    }),
  ).toThrow("Invalid isolated CLI mount plan");

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/base",
      mounts: [mount("base", join(taskRoot, "base"))],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
});

test("accepts a worktree with only the fixed read-only IPC mount", () => {
  const { taskRoot } = fixture();
  const worktree = mount("worktree", join(taskRoot, "worktree"));
  const ipc = mount(RESULT_IPC_SCOPE, join(taskRoot, "ipc"));
  const plan = resolveMountPlan({
    taskRoot,
    cwdTarget: "/agent/worktree",
    mounts: [worktree, ipc],
  });

  expect(plan.mounts.map((entry) => entry.scope)).toEqual([
    "worktree",
    RESULT_IPC_SCOPE,
  ]);
  expect(plan.mounts.find((entry) => entry.scope === RESULT_IPC_SCOPE)).toEqual(
    ipc,
  );
});
test("accepts only one fixed read-only IPC mount beside head", () => {
  const { taskRoot } = fixture();
  const head = mount("head", join(taskRoot, "head"));
  const ipc = mount(RESULT_IPC_SCOPE, join(taskRoot, "ipc"));
  const plan = resolveMountPlan({
    taskRoot,
    cwdTarget: "/agent/head",
    mounts: [head, ipc],
  });

  expect(plan.mounts.find((entry) => entry.scope === RESULT_IPC_SCOPE)).toEqual(
    ipc,
  );
  expect(mountTargetDirectories(plan)).toContain(RESULT_IPC_MOUNT_TARGET);

  for (const invalidIpc of [
    // This distinct sibling is otherwise valid, so only the IPC fixed-source
    // rule can reject it.
    { ...ipc, source: join(taskRoot, "base") },
    { ...ipc, target: "/agent/result-ipc" },
    { ...ipc, readOnly: false },
  ]) {
    expect(() =>
      resolveMountPlan({
        taskRoot,
        cwdTarget: "/agent/head",
        mounts: [head, invalidIpc],
      }),
    ).toThrow("Invalid isolated CLI mount plan");
  }

  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: RESULT_IPC_MOUNT_TARGET,
      mounts: [head, ipc],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
});
test("rejects unsafe or non-canonical sandbox targets", () => {
  const { taskRoot } = fixture();

  for (const target of [
    "/",
    "/agent",
    "/etc",
    "/agent/../etc",
    "/agent/head/",
  ]) {
    expect(() =>
      resolveMountPlan({
        taskRoot,
        cwdTarget: target,
        mounts: [mount("head", join(taskRoot, "head"), target)],
      }),
    ).toThrow("Invalid isolated CLI mount plan");
  }
});
