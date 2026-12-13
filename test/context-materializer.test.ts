import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WORKFLOW_CONTEXT_MAX_BYTES,
  WorkflowContextMaterializer,
  type ContextMaterializerFsHooks,
  type ResolvedWorkflowOutput,
  type WorkflowRunSnapshot,
} from "../src/flows/context-materializer";
import {
  canonicalWorkflowPlanJson,
  finalizeWorkflowPlan,
  type WorkflowPlan,
} from "../src/flows/workflow-plan";
import type { WorkflowScope } from "../src/flows/workflow-schema";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function sha256(bytes: string | Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function planFixture(
  scopes: readonly WorkflowScope[] = ["head", "base", "diff"],
): WorkflowPlan {
  return finalizeWorkflowPlan({
    format: "workflow-plan@1",
    schemaVersion: 2,
    workflowId: "context-test",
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
        id: "source",
        type: "agent",
        outputs: {
          value: {
            name: "value",
            contractId: "test-value@1",
            canonical: true,
            rootType: "object",
            pathTypes: {},
          },
        },
        dependencies: [],
        timeoutSeconds: 1800,
        agent: {
          agentName: "source-agent",
          prompt: { id: "source", path: "config/prompts/source.md" },
          modelRole: "main",
          skills: [],
          context: { scopes: ["head"], results: [] },
          tools: ["read"],
          sandbox: "read-only",
        },
      },
      {
        id: "other",
        type: "agent",
        outputs: {
          second: {
            name: "second",
            contractId: "test-second@1",
            canonical: true,
            rootType: "object",
            pathTypes: {},
          },
        },
        dependencies: [],
        timeoutSeconds: 1800,
        agent: {
          agentName: "other-agent",
          prompt: { id: "other", path: "config/prompts/other.md" },
          modelRole: "main",
          skills: [],
          context: { scopes: ["head"], results: [] },
          tools: ["read"],
          sandbox: "read-only",
        },
      },
      {
        id: "consumer",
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
        dependencies: ["source", "other"],
        timeoutSeconds: 1800,
        agent: {
          agentName: "consumer-agent",
          prompt: { id: "consumer", path: "config/prompts/consumer.md" },
          modelRole: "main",
          skills: [],
          context: {
            scopes: [...scopes],
            results: [
              {
                raw: "results.source.value",
                nodeId: "source",
                outputName: "value",
                path: [],
                contractId: "test-value@1",
                valueType: "object",
              },
              {
                raw: "results.other.second",
                nodeId: "other",
                outputName: "second",
                path: [],
                contractId: "test-second@1",
                valueType: "object",
              },
            ],
          },
          tools: ["read", "grep"],
          sandbox: "read-only",
        },
      },
    ],
    evaluationOrder: ["source", "other", "consumer"],
    publications: [],
    limits: {
      maxNodes: 32,
      maxEdges: 256,
      maxOutputsPerNode: 16,
      maxContextBytes: WORKFLOW_CONTEXT_MAX_BYTES,
      workflowTimeoutSeconds: 7200,
      agentTimeoutSeconds: 1800,
      reduceTimeoutSeconds: 120,
      publishTimeoutSeconds: 120,
    },
  });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "context-materializer-"));
  roots.push(root);
  const runRoot = join(root, "run");
  const snapshotRoot = join(root, "snapshot");
  const headPath = join(snapshotRoot, "head");
  const basePath = join(snapshotRoot, "base");
  const diffPath = join(snapshotRoot, "diff");
  mkdirSync(join(runRoot, "state", "nodes", "source"), { recursive: true });
  mkdirSync(join(runRoot, "state", "nodes", "other"), { recursive: true });
  mkdirSync(headPath, { recursive: true });
  mkdirSync(basePath, { recursive: true });
  mkdirSync(diffPath, { recursive: true });
  writeFileSync(join(headPath, "README.md"), "head");
  writeFileSync(join(basePath, "README.md"), "base");
  writeFileSync(join(diffPath, "changes.diff"), "diff");
  const snapshot: WorkflowRunSnapshot = {
    id: "snapshot-1",
    headPath,
    basePath,
    diffPath,
  };
  return {
    root,
    runRoot,
    snapshotRoot,
    headPath,
    basePath,
    diffPath,
    snapshot,
  };
}

function resolvedOutput(
  runRoot: string,
  nodeId: string,
  outputName: string,
  contractId: string,
  value: unknown,
): ResolvedWorkflowOutput {
  const json = canonicalWorkflowPlanJson(value);
  const bytes = Buffer.from(json, "utf8");
  const sourcePath = join(
    runRoot,
    "state",
    "nodes",
    nodeId,
    `${outputName}.json`,
  );
  mkdirSync(join(sourcePath, ".."), { recursive: true });
  writeFileSync(sourcePath, bytes, { mode: 0o600 });
  return {
    nodeId,
    outputName,
    contractId,
    sourcePath,
    digest: sha256(bytes),
    bytes: bytes.byteLength,
  };
}

function defaultOutputs(runRoot: string): ResolvedWorkflowOutput[] {
  return [
    resolvedOutput(runRoot, "source", "value", "test-value@1", {
      source: true,
    }),
    resolvedOutput(runRoot, "other", "second", "test-second@1", {
      other: true,
    }),
  ];
}

test("materializes stable shared result files and exposes only declared node mounts", async () => {
  const { runRoot, root, snapshot } = fixture();
  const plan = planFixture();
  const outputs = defaultOutputs(runRoot);
  writeFileSync(join(runRoot, "state", "nodes", "source", "extra.json"), "{}");
  writeFileSync(join(runRoot, "state", "nodes", "source", "meta.json"), "{}");
  let reads = 0;
  const hooks: ContextMaterializerFsHooks = {
    lstat,
    realpath,
    async readFile(path) {
      reads += 1;
      return await readFile(path);
    },
    mkdir,
    writeFile,
    rename,
    rm,
  };
  const contextRoot = join(root, "context");
  const materializer = new WorkflowContextMaterializer({
    runRoot,
    contextRoot,
    hooks,
    temporaryName: () => `${contextRoot}.tmp-test`,
  });
  const first = await materializer.materialize(plan, snapshot, outputs);
  const second = await materializer.materialize(plan, snapshot, outputs);

  expect(second).toBe(first);
  expect(reads).toBe(2);
  expect(first.files).toHaveLength(2);
  expect(first.totalBytes).toBeLessThan(WORKFLOW_CONTEXT_MAX_BYTES);
  expect(existsSync(first.manifestPath)).toBe(true);
  expect(readFileSync(first.manifestPath, "utf8")).toContain(
    '"nodeId":"source"',
  );
  if (process.platform !== "win32") {
    expect(lstatSync(first.manifestPath).mode & 0o777).toBe(0o400);
    for (const file of first.files) {
      expect(lstatSync(file.source).mode & 0o777).toBe(0o400);
    }
  }

  const view = materializer.getNodeContextView(plan, "consumer");
  expect(view.scopes).toEqual(["head", "base", "diff", "context"]);
  expect(
    view.mounts.map(({ kind, scope, target, readOnly }) => ({
      kind,
      scope,
      target,
      readOnly,
    })),
  ).toEqual([
    {
      kind: "directory",
      scope: "head",
      target: "/agent/workspace",
      readOnly: true,
    },
    { kind: "directory", scope: "base", target: "/agent/base", readOnly: true },
    {
      kind: "directory",
      scope: "diff",
      target: "/agent/review",
      readOnly: true,
    },
    {
      kind: "file",
      scope: "context",
      target: "/agent/context/nodes/source/value.json",
      readOnly: true,
    },
    {
      kind: "file",
      scope: "context",
      target: "/agent/context/nodes/other/second.json",
      readOnly: true,
    },
  ]);
  expect(view.mounts.some(({ target }) => target.endsWith("meta.json"))).toBe(
    false,
  );
  expect(view.mounts.some(({ target }) => target.endsWith("extra.json"))).toBe(
    false,
  );

  const duplicateRun = await new WorkflowContextMaterializer({
    runRoot,
    contextRoot: join(root, "context-second"),
  }).materialize(plan, snapshot, outputs);
  expect(
    duplicateRun.files.map(({ source: _source, ...file }) => file),
  ).toEqual(first.files.map(({ source: _otherSource, ...file }) => file));
  expect(duplicateRun.manifestDigest).toBe(first.manifestDigest);
});

test("accepts the exact 2 MiB boundary and fails over-limit without partial context", async () => {
  const { runRoot, root, snapshot } = fixture();
  const plan = planFixture(["head"]);
  const contextRoot = join(root, "context-boundary");
  let bodyLength = WORKFLOW_CONTEXT_MAX_BYTES - 1_500;
  let output = resolvedOutput(runRoot, "source", "value", "test-value@1", {
    body: "x".repeat(bodyLength),
  });
  const other = resolvedOutput(runRoot, "other", "second", "test-second@1", {});
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const trialRoot = join(root, `trial-${attempt}`);
    const trial = new WorkflowContextMaterializer({
      runRoot,
      contextRoot: trialRoot,
      maxBytes: WORKFLOW_CONTEXT_MAX_BYTES * 2,
    });
    const result = await trial.materialize(plan, snapshot, [output, other]);
    const delta = WORKFLOW_CONTEXT_MAX_BYTES - result.totalBytes;
    if (delta === 0) break;
    bodyLength += delta;
    output = resolvedOutput(runRoot, "source", "value", "test-value@1", {
      body: "x".repeat(bodyLength),
    });
  }

  const boundary = await new WorkflowContextMaterializer({
    runRoot,
    contextRoot,
  }).materialize(plan, snapshot, [output, other]);
  expect(boundary.totalBytes).toBe(WORKFLOW_CONTEXT_MAX_BYTES);

  const overOutput = resolvedOutput(
    runRoot,
    "source",
    "value",
    "test-value@1",
    { body: "x".repeat(bodyLength + 1) },
  );
  const overRoot = join(root, "context-over");
  await expect(
    new WorkflowContextMaterializer({
      runRoot,
      contextRoot: overRoot,
    }).materialize(plan, snapshot, [overOutput, other]),
  ).rejects.toMatchObject({ code: "WF_LIMIT_EXCEEDED" });
  expect(existsSync(overRoot)).toBe(false);
  expect(existsSync(`${overRoot}.tmp-test`)).toBe(false);
});

test("rejects duplicate, missing, contradictory and unsafe result outputs", async () => {
  const { runRoot, root, snapshot } = fixture();
  const plan = planFixture(["head"]);
  const outputs = defaultOutputs(runRoot);
  const materialize = (
    resolved: readonly ResolvedWorkflowOutput[],
    name: string,
  ) =>
    new WorkflowContextMaterializer({
      runRoot,
      contextRoot: join(root, name),
    }).materialize(plan, snapshot, resolved);

  await expect(
    materialize([outputs[0]!, outputs[0]!, outputs[1]!], "duplicate"),
  ).rejects.toMatchObject({ code: "WF_MOUNT_CONFLICT" });
  await expect(materialize([outputs[0]!], "missing")).rejects.toMatchObject({
    code: "WF_UNKNOWN_RESULT_REF",
  });
  await expect(
    materialize(
      [{ ...outputs[0]!, contractId: "wrong@1" }, outputs[1]!],
      "contract",
    ),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
  await expect(
    materialize(
      [{ ...outputs[0]!, digest: `sha256:${"0".repeat(64)}` }, outputs[1]!],
      "digest",
    ),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
  await expect(
    materialize(
      [{ ...outputs[0]!, sourcePath: join(root, "outside.json") }, outputs[1]!],
      "traversal",
    ),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });

  const metaPlan = structuredClone(plan) as any;
  metaPlan.nodes[2].agent.context.results[0].outputName = "meta";
  metaPlan.nodes[2].agent.context.results[0].raw = "results.source.meta";
  const finalizedMetaPlan = finalizeWorkflowPlan(metaPlan as never);
  await expect(
    new WorkflowContextMaterializer({
      runRoot,
      contextRoot: join(root, "meta"),
    }).materialize(finalizedMetaPlan, snapshot, outputs),
  ).rejects.toMatchObject({ code: "WF_OUTPUT_PATH_INVALID" });
});

test("rejects symlinked/non-directory snapshots, hard-linked outputs and mount conflicts", async () => {
  const { root, runRoot, snapshot, headPath } = fixture();
  const plan = planFixture(["head", "base"]);
  const outputs = defaultOutputs(runRoot);
  const outside = join(root, "outside");
  mkdirSync(outside);
  if (process.platform !== "win32") {
    const link = join(root, "head-link");
    symlinkSync(outside, link, "dir");
    await expect(
      new WorkflowContextMaterializer({
        runRoot,
        contextRoot: join(root, "symlink"),
      }).materialize(plan, { ...snapshot, headPath: link }, outputs),
    ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });
  }

  const fileSnapshot = join(root, "head-file");
  writeFileSync(fileSnapshot, "not a directory");
  await expect(
    new WorkflowContextMaterializer({
      runRoot,
      contextRoot: join(root, "file"),
    }).materialize(plan, { ...snapshot, headPath: fileSnapshot }, outputs),
  ).rejects.toMatchObject({ code: "WF_ENVIRONMENT_INVALID" });

  await expect(
    new WorkflowContextMaterializer({
      runRoot,
      contextRoot: join(root, "overlap"),
    }).materialize(
      plan,
      { ...snapshot, headPath, basePath: headPath },
      outputs,
    ),
  ).rejects.toMatchObject({ code: "WF_MOUNT_CONFLICT" });

  if (process.platform !== "win32") {
    const hardAlias = join(root, "hard-alias.json");
    linkSync(outputs[0]!.sourcePath, hardAlias);
    await expect(
      new WorkflowContextMaterializer({
        runRoot,
        contextRoot: join(root, "hardlink"),
      }).materialize(plan, snapshot, outputs),
    ).rejects.toMatchObject({ code: "WF_MOUNT_CONFLICT" });
  }
});

test("rejects worktree scope in this slice", async () => {
  const { root, runRoot, snapshot } = fixture();
  const plan = planFixture(["head", "worktree"]);
  const materializer = new WorkflowContextMaterializer({
    runRoot,
    contextRoot: join(root, "worktree-context"),
  });
  await materializer.materialize(plan, snapshot, defaultOutputs(runRoot));
  expect(() => materializer.getNodeContextView(plan, "consumer")).toThrow(
    expect.objectContaining({ code: "WF_UNSUPPORTED_SCOPE" }),
  );
});
