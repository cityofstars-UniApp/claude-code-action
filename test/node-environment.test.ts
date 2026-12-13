import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WorkflowContextMaterializer,
  type NodeContextViewPlan,
} from "../src/flows/context-materializer";
import {
  compileNodeExecutionContextPlan,
  NODE_ENVIRONMENT_MARKER,
  prepareNodeEnvironment,
} from "../src/flows/node-environment";
import {
  finalizeWorkflowPlan,
  type WorkflowPlan,
} from "../src/flows/workflow-plan";
import type { WorkflowScope, WorkflowTool } from "../src/flows/workflow-schema";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function planFixture(
  options: {
    scopes?: readonly WorkflowScope[];
    skills?: readonly { id: string; path: string }[];
    tools?: readonly WorkflowTool[];
  } = {},
): WorkflowPlan {
  const scopes = options.scopes ?? ["head"];
  return finalizeWorkflowPlan({
    format: "workflow-plan@1",
    schemaVersion: 2,
    workflowId: "environment-test",
    workflowVersion: 1,
    runtime: "linux-bubblewrap",
    scope: [...scopes],
    snapshotPolicy: "once",
    execution: {
      mode: "serial-topological",
      order: "declaration",
      failFast: true,
    },
    nodes: [
      {
        id: "worker",
        type: "agent",
        outputs: {
          result: {
            name: "result",
            contractId: "test-result@1",
            canonical: true,
            rootType: "object",
            pathTypes: {},
          },
        },
        dependencies: [],
        timeoutSeconds: 123,
        agent: {
          agentName: "worker-agent",
          prompt: { id: "worker", path: "config/prompts/worker.md" },
          modelRole: "main",
          skills: [...(options.skills ?? [])],
          context: { scopes: [...scopes], results: [] },
          tools: [...(options.tools ?? ["read"])],
          sandbox: scopes.includes("worktree")
            ? "workspace-write"
            : "read-only",
        },
      },
    ],
    evaluationOrder: ["worker"],
    publications: [],
    limits: {
      maxNodes: 32,
      maxEdges: 256,
      maxOutputsPerNode: 16,
      maxContextBytes: 2 * 1024 * 1024,
      workflowTimeoutSeconds: 7200,
      agentTimeoutSeconds: 1800,
      reduceTimeoutSeconds: 120,
      publishTimeoutSeconds: 120,
    },
  });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "node-environment-"));
  roots.push(root);
  const runRoot = join(root, "run");
  const runtimeRoot = join(root, "runtime");
  const skillRoot = join(root, "resources");
  mkdirSync(runRoot);
  mkdirSync(runtimeRoot);
  mkdirSync(skillRoot);
  return { root, runRoot, runtimeRoot, skillRoot };
}

function createDirectoryLinkOrReportUnsupported(
  target: string,
  path: string,
): boolean {
  try {
    symlinkSync(
      target,
      path,
      process.platform === "win32" ? "junction" : "dir",
    );
    return true;
  } catch (error) {
    if (
      process.platform === "win32" &&
      ["EACCES", "ENOTSUP", "EPERM"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return false;
    throw error;
  }
}

function contextView(
  scopes: readonly Exclude<WorkflowScope, "worktree">[] = ["head"],
): NodeContextViewPlan {
  const mounts = scopes.map((scope) =>
    Object.freeze({
      kind: "directory" as const,
      scope,
      source: `/source/${scope}`,
      target:
        scope === "head"
          ? "/agent/workspace"
          : scope === "base"
            ? "/agent/base"
            : "/agent/review",
      readOnly: true as const,
    }),
  );
  return Object.freeze({
    scopes: Object.freeze([...scopes]),
    mounts: Object.freeze(mounts),
    resultFiles: Object.freeze([]),
  });
}

function environmentOptions(
  f: ReturnType<typeof fixture>,
  plan = planFixture(),
  attempt = 1,
) {
  return {
    plan,
    nodeId: "worker",
    attempt,
    backend: "codex" as const,
    activation: { evaluated: true, result: true },
    runRoot: f.runRoot,
    runtimeRoot: f.runtimeRoot,
    context: contextView(
      plan.nodes[0]!.type === "agent"
        ? plan.nodes[0]!.agent.context.scopes.filter(
            (scope): scope is Exclude<WorkflowScope, "worktree"> =>
              scope !== "worktree",
          ).length > 0
          ? plan.nodes[0]!.agent.context.scopes.filter(
              (scope): scope is Exclude<WorkflowScope, "worktree"> =>
                scope !== "worktree",
            )
          : ["head"]
        : ["head"],
    ),
    skillSourceRoot: f.skillRoot,
    skillSuffix: () => "abcd",
    ownershipId: () => `owner-${attempt}`,
  };
}

test("creates independent attempt resources and cleans only owned state", async () => {
  const f = fixture();
  const plan = planFixture({ tools: ["read", "grep"] });
  const first = await prepareNodeEnvironment(environmentOptions(f, plan, 1));
  expect(first.status).toBe("ready");
  if (first.status !== "ready") return;
  const retry = await prepareNodeEnvironment(environmentOptions(f, plan, 2));
  expect(retry.status).toBe("ready");
  if (retry.status !== "ready") return;
  await expect(
    prepareNodeEnvironment({
      ...environmentOptions(f, plan, 1),
      ownershipId: () => "owner-other",
    }),
  ).rejects.toMatchObject({ code: "WF_MOUNT_CONFLICT" });

  expect(retry.stageRoot).not.toBe(first.stageRoot);
  expect(retry.runtimeRoot.toLowerCase()).toBe(f.runtimeRoot.toLowerCase());
  for (const path of [
    retry.homeRoot,
    retry.tempRoot,
    retry.ipcDirectory,
    retry.worktreeRoot,
    retry.diagnosticsDirectory,
  ]) {
    expect(existsSync(path)).toBe(true);
    if (process.platform !== "win32")
      expect(lstatSync(path).mode & 0o777).toBe(0o700);
  }
  expect(retry.cwd).toBe("/agent/workspace");
  expect(retry.tools).toEqual(["read", "grep"]);
  expect(retry.timeoutMs).toBe(123_000);
  expect(retry.resultSocket).toBe(join(retry.ipcDirectory, "result.sock"));
  expect(retry.envAllowlist.HOME).toBe(retry.homeRoot);
  expect(retry.envAllowlist.TMPDIR).toBe(retry.tempRoot);
  expect(retry.envAllowlist.PWD).toBe("/agent/workspace");

  await first.cleanup();
  expect(existsSync(first.stageRoot)).toBe(false);
  expect(existsSync(retry.stageRoot)).toBe(true);
  await retry.cleanup();
  await retry.cleanup();
  expect(existsSync(retry.stageRoot)).toBe(false);
  expect(existsSync(f.runtimeRoot)).toBe(true);
});

test("copies only declared agent skills into the isolated .agents view", async () => {
  const f = fixture();
  const skillPath = join(f.skillRoot, "skills", "review", "SKILL.md");
  mkdirSync(join(skillPath, ".."), { recursive: true });
  writeFileSync(skillPath, "# Declared skill\n", { mode: 0o600 });
  const resourcePath = join(
    f.skillRoot,
    "skills",
    "review",
    "references",
    "checklist.md",
  );
  mkdirSync(join(resourcePath, ".."), { recursive: true });
  writeFileSync(resourcePath, "- verify the result\n", { mode: 0o600 });
  const plan = planFixture({
    skills: [{ id: "review-skill", path: "skills/review/SKILL.md" }],
  });
  const prepared = await prepareNodeEnvironment(environmentOptions(f, plan));
  expect(prepared.status).toBe("ready");
  if (prepared.status !== "ready") return;

  expect(prepared.skills).toEqual([
    expect.objectContaining({
      id: "review-skill",
      agentName: "worker-agent",
      installedName: "worker-agent-review-skill-abcd",
      relativePath: ".agents/skills/worker-agent-review-skill-abcd/SKILL.md",
    }),
  ]);
  const installed = join(prepared.homeRoot, prepared.skills[0]!.relativePath);
  expect(readFileSync(installed, "utf8")).toBe("# Declared skill\n");
  const installedResource = join(
    prepared.homeRoot,
    ".agents",
    "skills",
    "worker-agent-review-skill-abcd",
    "references",
    "checklist.md",
  );
  expect(readFileSync(installedResource, "utf8")).toBe("- verify the result\n");
  if (process.platform !== "win32") {
    expect(lstatSync(installed).mode & 0o777).toBe(0o400);
    expect(lstatSync(installedResource).mode & 0o777).toBe(0o400);
  }
  const allHomeFiles = readdirSync(prepared.homeRoot, { recursive: true }).map(
    String,
  );
  expect(
    allHomeFiles.some((name) => /memory|claude\.md|agents\.md/i.test(name)),
  ).toBe(false);
  expect(readdirSync(join(prepared.homeRoot, ".agents", "skills"))).toEqual([
    "worker-agent-review-skill-abcd",
  ]);

  await prepared.cleanup();
  const noSkillPlan = planFixture();
  const noSkillPrepared = await prepareNodeEnvironment({
    ...environmentOptions(f, noSkillPlan),
    ownershipId: () => "owner-no-skill",
  });
  expect(noSkillPrepared.status).toBe("ready");
  if (noSkillPrepared.status === "ready") {
    expect(noSkillPrepared.skills).toEqual([]);
    expect(
      existsSync(join(noSkillPrepared.homeRoot, ".agents", "skills")),
    ).toBe(false);
  }
});

test("environment allowlist keeps only current-backend runtime values and credentials", async () => {
  for (const backend of ["codex", "claude", "codebuddy", "fake"] as const) {
    const f = fixture();
    const plan = planFixture();
    const options = environmentOptions(f, plan);
    const required =
      backend === "codex"
        ? { CODEX_GATEWAY_TOKEN: "codex-gateway-secret" }
        : backend === "claude"
          ? {
              ANTHROPIC_AUTH_TOKEN: "anthropic-secret",
              ANTHROPIC_BASE_URL: "http://127.0.0.1:4100",
            }
          : backend === "codebuddy"
            ? {
                CODEBUDDY_API_KEY: "codebuddy-secret",
                CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
              }
            : {};
    const prepared = await prepareNodeEnvironment({
      ...options,
      backend,
      safeEnvironment: {
        PATH: "/safe/bin",
        CI: "true",
        GITHUB_TOKEN: "must-not-leak",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "must-not-leak",
        ANTHROPIC_AUTH_TOKEN: "other-backend-secret",
        CODEBUDDY_API_KEY: "other-backend-secret",
      },
      credentials: {
        ...required,
        CLAUDE_MAIN_API_KEY: "other-backend-secret",
        CODEX_MAIN_API_KEY: "other-backend-secret",
        GITHUB_TOKEN: "must-not-leak",
      },
    });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") continue;
    expect(prepared.envAllowlist.PATH).toBe(
      [
        join(prepared.runtimeRoot, "bin"),
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ].join(":"),
    );
    expect(prepared.envAllowlist.PATH).not.toContain("/safe/bin");
    for (const [name, value] of Object.entries(required))
      expect(prepared.envAllowlist[name]).toBe(value);
    expect(
      prepared.envAllowlist[
        backend === "codex"
          ? "CODEX_HOME"
          : backend === "claude"
            ? "CLAUDE_CONFIG_DIR"
            : backend === "codebuddy"
              ? "CODEBUDDY_CONFIG_DIR"
              : "FAKE_HOME"
      ],
    ).toBe(prepared.homeRoot);
    expect(JSON.stringify(prepared.envAllowlist)).not.toContain(
      "must-not-leak",
    );
    expect(prepared.envAllowlist).not.toHaveProperty("GITHUB_TOKEN");
    expect(prepared.envAllowlist).not.toHaveProperty("CLAUDE_MAIN_API_KEY");
    expect(prepared.envAllowlist).not.toHaveProperty("CODEX_MAIN_API_KEY");
    if (backend !== "claude")
      expect(prepared.envAllowlist).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    if (backend !== "codebuddy")
      expect(prepared.envAllowlist).not.toHaveProperty("CODEBUDDY_API_KEY");
  }
});

test("activation false and unsupported worktree create no attempt resources", async () => {
  const f = fixture();
  const inactive = await prepareNodeEnvironment({
    ...environmentOptions(f),
    activation: { evaluated: true, result: false },
  });
  expect(inactive).toEqual({ status: "skipped", nodeId: "worker" });
  expect(existsSync(join(f.runRoot, "stages"))).toBe(false);

  const worktreePlan = planFixture({ scopes: ["worktree"] });
  await expect(
    prepareNodeEnvironment(environmentOptions(f, worktreePlan)),
  ).rejects.toMatchObject({ code: "WF_UNSUPPORTED_SCOPE" });
  expect(existsSync(join(f.runRoot, "stages", "worker"))).toBe(false);
});

test("rejects unsafe skill paths, symlinked roots and non-directory roots", async () => {
  const f = fixture();
  const traversalPlan = planFixture({
    skills: [{ id: "escape", path: "../escape/SKILL.md" }],
  });
  await expect(
    prepareNodeEnvironment(environmentOptions(f, traversalPlan)),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
  expect(existsSync(join(f.runRoot, "stages", "worker", "attempt-1"))).toBe(
    false,
  );

  if (process.platform !== "win32") {
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    const runLink = join(f.root, "run-link");
    symlinkSync(outside, runLink, "dir");
    await expect(
      prepareNodeEnvironment({ ...environmentOptions(f), runRoot: runLink }),
    ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
  }

  const fileRuntime = join(f.root, "runtime-file");
  writeFileSync(fileRuntime, "file");
  await expect(
    prepareNodeEnvironment({
      ...environmentOptions(f),
      runtimeRoot: fileRuntime,
    }),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
  await expect(
    prepareNodeEnvironment({
      ...environmentOptions(f),
      runtimeRoot: join(f.root, "missing"),
    }),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
});

test("rejects skill paths traversing an internal symlinked parent", async () => {
  const f = fixture();
  const realSkillDirectory = join(f.skillRoot, "skills", "review-real");
  mkdirSync(realSkillDirectory, { recursive: true });
  writeFileSync(join(realSkillDirectory, "SKILL.md"), "# Linked parent\n");
  const linkedSkillDirectory = join(f.skillRoot, "skills", "review-link");
  if (
    !createDirectoryLinkOrReportUnsupported(
      realSkillDirectory,
      linkedSkillDirectory,
    )
  )
    return;
  const plan = planFixture({
    skills: [{ id: "linked-parent", path: "skills/review-link/SKILL.md" }],
  });

  await expect(
    prepareNodeEnvironment(environmentOptions(f, plan)),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
  expect(existsSync(join(f.runRoot, "stages", "worker", "attempt-1"))).toBe(
    false,
  );
});

test("rejects symlinks in a declared skill resource tree before copying", async () => {
  const f = fixture();
  const skillDirectory = join(f.skillRoot, "skills", "review");
  mkdirSync(join(skillDirectory, "references"), { recursive: true });
  writeFileSync(join(skillDirectory, "SKILL.md"), "# Resource tree\n");
  if (process.platform === "win32") {
    const outsideDirectory = join(f.root, "outside-resources");
    mkdirSync(outsideDirectory);
    writeFileSync(join(outsideDirectory, "secret.md"), "must not be copied");
    if (
      !createDirectoryLinkOrReportUnsupported(
        outsideDirectory,
        join(skillDirectory, "linked-resources"),
      )
    )
      return;
  } else {
    const outsideFile = join(f.root, "outside-resource.md");
    writeFileSync(outsideFile, "must not be copied");
    symlinkSync(
      outsideFile,
      join(skillDirectory, "references", "leak.md"),
      "file",
    );
  }
  const plan = planFixture({
    skills: [{ id: "linked-resource", path: "skills/review/SKILL.md" }],
  });

  await expect(
    prepareNodeEnvironment(environmentOptions(f, plan)),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
  expect(existsSync(join(f.runRoot, "stages", "worker", "attempt-1"))).toBe(
    false,
  );
});

test("same-attempt creation is exclusive and leaves existing ownership intact", async () => {
  const f = fixture();
  const first = await prepareNodeEnvironment(environmentOptions(f));
  expect(first.status).toBe("ready");
  const markerBefore =
    first.status === "ready"
      ? readFileSync(join(first.stageRoot, NODE_ENVIRONMENT_MARKER), "utf8")
      : "";
  await expect(
    prepareNodeEnvironment({
      ...environmentOptions(f),
      ownershipId: () => "different-owner",
    }),
  ).rejects.toMatchObject({ code: "WF_MOUNT_CONFLICT" });
  if (first.status === "ready") {
    expect(
      readFileSync(join(first.stageRoot, NODE_ENVIRONMENT_MARKER), "utf8"),
    ).toBe(markerBefore);
    await first.cleanup();
  }
});
test("reduce and publish nodes never receive skill or attempt resources", async () => {
  for (const type of ["reduce", "publish"] as const) {
    const f = fixture();
    const base = planFixture();
    const node =
      type === "reduce"
        ? {
            id: "worker",
            type,
            outputs: {
              result: {
                name: "result",
                contractId: "test-result@1",
                canonical: true,
                rootType: "object" as const,
                pathTypes: {},
              },
            },
            dependencies: [],
            timeoutSeconds: 120,
            reduce: { handler: "test-handler@1", inputs: {} },
          }
        : {
            id: "worker",
            type,
            outputs: {
              result: {
                name: "result",
                contractId: "test-result@1",
                canonical: true,
                rootType: "object" as const,
                pathTypes: {},
              },
            },
            dependencies: [],
            timeoutSeconds: 120,
            publish: {
              handler: "test-publisher",
              input: {
                raw: "results.source.value",
                nodeId: "source",
                outputName: "value",
                path: [],
                contractId: "test-value@1",
                valueType: "object" as const,
              },
            },
          };
    const plan = finalizeWorkflowPlan({
      ...structuredClone(base),
      nodes: [node],
      evaluationOrder: ["worker"],
      publications: [],
    } as never);
    await expect(
      prepareNodeEnvironment(environmentOptions(f, plan)),
    ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
    expect(existsSync(join(f.runRoot, "stages", "worker"))).toBe(false);
  }
});
test("high-level compile skips context and attempt creation on activation false", async () => {
  const f = fixture();
  const headPath = join(f.root, "snapshot", "head");
  mkdirSync(headPath, { recursive: true });
  const contextRoot = join(f.root, "context");
  const options = environmentOptions(f);
  const result = await compileNodeExecutionContextPlan({
    ...options,
    contextMaterializer: new WorkflowContextMaterializer({
      runRoot: f.runRoot,
      contextRoot,
    }),
    snapshot: { id: "snapshot", headPath },
    resolvedOutputs: [],
    activation: { evaluated: true, result: false },
  });
  expect(result).toEqual({ status: "skipped", nodeId: "worker" });
  expect(existsSync(contextRoot)).toBe(false);
  expect(existsSync(join(f.runRoot, "stages"))).toBe(false);
});
test("high-level compile reuses the run context and prepares an active attempt", async () => {
  const f = fixture();
  const headPath = join(f.root, "snapshot", "head");
  mkdirSync(headPath, { recursive: true });
  const contextRoot = join(f.root, "context-active");
  const materializer = new WorkflowContextMaterializer({
    runRoot: f.runRoot,
    contextRoot,
  });
  const plan = planFixture();
  const options = environmentOptions(f, plan);
  const first = await compileNodeExecutionContextPlan({
    ...options,
    contextMaterializer: materializer,
    snapshot: { id: "snapshot-active", headPath },
    resolvedOutputs: [],
  });
  expect(first.status).toBe("ready");
  if (first.status !== "ready") return;
  expect(existsSync(contextRoot)).toBe(true);
  expect(first.context.mounts).toEqual([
    expect.objectContaining({
      scope: "head",
      target: "/agent/workspace",
      readOnly: true,
    }),
  ]);
  await first.cleanup();
  expect(existsSync(contextRoot)).toBe(true);
});
