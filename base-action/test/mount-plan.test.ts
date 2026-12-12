import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import {
  CONTEXT_MOUNT_SCOPE,
  CONTEXT_MOUNT_TARGET,
} from "../src/runtime/context-mount";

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
  for (const scope of [
    "head",
    "base",
    "review",
    "worktree",
    "context",
    "ipc",
  ] as const) {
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

test("mounts shared snapshot and context roots into an isolated stage root", () => {
  const { root, taskRoot } = fixture();
  const snapshotRoot = join(root, "snapshot");
  const contextRoot = join(root, "context");
  mkdirSync(join(snapshotRoot, "workspace"), { recursive: true });
  mkdirSync(join(snapshotRoot, "review"), { recursive: true });
  mkdirSync(contextRoot);
  const plan = resolveMountPlan({
    taskRoot,
    cwdTarget: "/agent/workspace",
    sharedRoots: [snapshotRoot, contextRoot],
    mounts: [
      {
        scope: "head",
        source: join(snapshotRoot, "workspace"),
        target: "/agent/workspace",
        readOnly: true,
      },
      {
        scope: "review",
        source: join(snapshotRoot, "review"),
        target: "/agent/review",
        readOnly: true,
      },
      {
        scope: CONTEXT_MOUNT_SCOPE,
        source: contextRoot,
        target: CONTEXT_MOUNT_TARGET,
        readOnly: true,
      },
      mount(RESULT_IPC_SCOPE, join(taskRoot, "ipc")),
    ],
  });
  expect(plan.mounts.map(({ scope, target }) => ({ scope, target }))).toEqual([
    { scope: "head", target: "/agent/workspace" },
    { scope: "review", target: "/agent/review" },
    { scope: CONTEXT_MOUNT_SCOPE, target: CONTEXT_MOUNT_TARGET },
    { scope: RESULT_IPC_SCOPE, target: RESULT_IPC_MOUNT_TARGET },
  ]);
});

test("resolves multiple read-only context file mounts without creating file targets as directories", () => {
  const { root, taskRoot } = fixture();
  const snapshotRoot = join(root, "snapshot-files");
  const contextRoot = join(root, "context-files");
  const head = join(snapshotRoot, "workspace");
  const first = join(contextRoot, "nodes", "router", "selection.json");
  const second = join(contextRoot, "nodes", "normalize", "candidates.json");
  mkdirSync(head, { recursive: true });
  mkdirSync(join(first, ".."), { recursive: true });
  mkdirSync(join(second, ".."), { recursive: true });
  writeFileSync(first, '{"selected":true}');
  writeFileSync(second, '{"candidates":[]}');

  const plan = resolveMountPlan({
    taskRoot,
    cwdTarget: "/agent/workspace",
    sharedRoots: [snapshotRoot, contextRoot],
    mounts: [
      {
        scope: "head",
        source: head,
        target: "/agent/workspace",
        readOnly: true,
      },
      {
        scope: CONTEXT_MOUNT_SCOPE,
        kind: "file",
        source: first,
        target: "/agent/context/nodes/router/selection.json",
        readOnly: true,
      },
      {
        scope: CONTEXT_MOUNT_SCOPE,
        kind: "file",
        source: second,
        target: "/agent/context/nodes/normalize/candidates.json",
        readOnly: true,
      },
      mount(RESULT_IPC_SCOPE, join(taskRoot, "ipc")),
    ],
  });

  expect(plan.mounts.map(({ kind, target }) => ({ kind, target }))).toEqual([
    { kind: "directory", target: "/agent/workspace" },
    { kind: "file", target: "/agent/context/nodes/router/selection.json" },
    {
      kind: "file",
      target: "/agent/context/nodes/normalize/candidates.json",
    },
    { kind: "directory", target: RESULT_IPC_MOUNT_TARGET },
  ]);
  const directories = mountTargetDirectories(plan);
  expect(directories).toContain("/agent/context/nodes/router");
  expect(directories).toContain("/agent/context/nodes/normalize");
  expect(directories).not.toContain(
    "/agent/context/nodes/router/selection.json",
  );
  expect(directories).not.toContain(
    "/agent/context/nodes/normalize/candidates.json",
  );
});

test("rejects shared sources outside declared roots and overlapping shared roots", () => {
  const { root, taskRoot } = fixture();
  const snapshotRoot = join(root, "snapshot");
  const outside = join(root, "outside");
  mkdirSync(snapshotRoot);
  mkdirSync(outside);
  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      sharedRoots: [snapshotRoot],
      mounts: [mount("head", outside)],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
  expect(() =>
    resolveMountPlan({
      taskRoot,
      cwdTarget: "/agent/head",
      sharedRoots: [root],
      mounts: [mount("head", join(taskRoot, "head"))],
    }),
  ).toThrow("Invalid isolated CLI mount plan");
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
    { ...ipc, kind: "directory" },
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
    { ...ipc, kind: "directory" },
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
