import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  FlowRegistryError,
  WORKFLOW_REGISTRY,
  WORKFLOW_V2_IDS,
  validateWorkflowRegistry,
  type WorkflowRegistry,
} from "../src/flows/registry";
import {
  loadRegisteredWorkflowPlan,
  registeredWorkflow,
  registeredWorkflowIds,
} from "../src/flows/workflow-catalog";
import {
  compileWorkflow,
  compileWorkflowYaml,
  WorkflowCompilationError,
} from "../src/flows/workflow-compiler";
import { WorkflowSchemaError } from "../src/flows/workflow-schema";
import {
  loadTriggeredWorkflow,
  workflowCompileContextForRun,
} from "../src/flows/trigger-router";
import { parseRepositorySettings } from "../src/flows/settings";
import type {
  WorkflowAgentNodePlan,
  WorkflowPlan,
} from "../src/flows/workflow-plan";
import { mockPullRequestCommentContext } from "./mockContext";

const repositoryRoot = resolve(import.meta.dir, "..");
const temporaryRoots: string[] = [];

afterEach(async () => {
  for (const root of temporaryRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "flow-registration-v2-"));
  temporaryRoots.push(root);
  return root;
}
const specialistRoles = [
  "correctness",
  "compatibility",
  "tests",
  "security",
  "performance",
  "documentation",
  "duplication",
] as const;
const ids = [
  "router",
  "review-correctness",
  "review-compatibility",
  "review-tests",
  "review-security",
  "review-performance",
  "review-documentation",
  "review-duplication",
  "normalize-candidates",
  "judge",
  "compile-review-report",
  "publish-review",
] as const;

function codexContext() {
  return { context: { backend: "codex" as const } };
}

function selection(
  overrides: Partial<Record<(typeof specialistRoles)[number], boolean>> = {},
): Record<(typeof specialistRoles)[number], boolean> {
  return Object.fromEntries(
    specialistRoles.map((role) => [role, overrides[role] ?? false]),
  ) as Record<(typeof specialistRoles)[number], boolean>;
}

function activeSpecialists(
  plan: WorkflowPlan,
  values: Record<(typeof specialistRoles)[number], boolean>,
): readonly string[] {
  return plan.nodes.flatMap((node) => {
    if (node.type !== "agent" || !node.id.startsWith("review-")) return [];
    if (node.when?.operator !== "equals") return [];
    const role = node.when.ref.path.at(-1);
    return role !== undefined &&
      node.when.value === values[role as keyof typeof values]
      ? [node.id]
      : [];
  });
}

function compilationCode(document: unknown): string {
  try {
    compileWorkflow(document, codexContext());
  } catch (error) {
    if (
      error instanceof WorkflowCompilationError ||
      error instanceof WorkflowSchemaError
    ) {
      return error.code;
    }
    throw error;
  }
  throw new Error("Expected workflow compilation to fail");
}

async function catalogCode(input: {
  readonly root: string;
  readonly flowId: string;
}): Promise<string> {
  try {
    await loadRegisteredWorkflowPlan({ ...input, ...codexContext() });
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowCompilationError);
    return (error as WorkflowCompilationError).code;
  }
  throw new Error("Expected registered workflow loading to fail");
}

describe("registered v2 workflows", () => {
  test("registers four public flows with static config paths", () => {
    expect(() => validateWorkflowRegistry()).not.toThrow();
    expect(WORKFLOW_V2_IDS).toEqual([
      "comment",
      "pr-review",
      "implement",
      "implement-pr",
    ]);
    expect(registeredWorkflowIds()).toEqual([...WORKFLOW_V2_IDS]);
    expect(WORKFLOW_REGISTRY.workflows.map(({ id }) => id)).toEqual([
      ...WORKFLOW_V2_IDS,
    ]);
    expect(registeredWorkflow("comment")?.configPath).toBe(
      "config/flows/comment.yml",
    );
    expect(registeredWorkflow("pr-review")?.configPath).toBe(
      "config/flows/pr-review.yml",
    );
    expect(registeredWorkflow("implement")?.configPath).toBe(
      "config/flows/implement.yml",
    );
    expect(registeredWorkflow("implement-pr")?.configPath).toBe(
      "config/flows/implement-pr.yml",
    );
  });

  test("rejects unsafe workflow registry config paths", () => {
    for (const configPath of [
      "/config/flows/comment.yml",
      "../outside.yml",
      "config\\flows\\v2\\comment.yml",
      "config/flows/v2/comment.json",
      "config/flows/v2/../comment.yml",
    ]) {
      const registry = {
        ...WORKFLOW_REGISTRY,
        workflows: WORKFLOW_REGISTRY.workflows.map((workflow, index) =>
          index === 0 ? { ...workflow, configPath } : workflow,
        ),
      } as WorkflowRegistry;
      expect(() => validateWorkflowRegistry(registry)).toThrow(
        FlowRegistryError,
      );
    }
  });

  test.skipIf(process.platform === "win32")(
    "rejects symlinked catalog roots and registered config paths",
    async () => {
      const source = resolve(repositoryRoot, "config/flows/comment.yml");

      const externalRoot = await temporaryRoot();
      const externalConfig = join(externalRoot, "config/flows/comment.yml");
      await mkdir(dirname(externalConfig), { recursive: true });
      await copyFile(source, externalConfig);

      const wrapperRoot = await temporaryRoot();
      const linkedRoot = join(wrapperRoot, "linked-root");
      await symlink(
        externalRoot,
        linkedRoot,
        process.platform === "win32" ? "junction" : "dir",
      );
      expect(await catalogCode({ root: linkedRoot, flowId: "comment" })).toBe(
        "WF_ENVIRONMENT_INVALID",
      );

      const fileRoot = await temporaryRoot();
      const externalFile = join(await temporaryRoot(), "outside.yml");
      await copyFile(source, externalFile);
      const registeredFile = join(fileRoot, "config/flows/comment.yml");
      await mkdir(dirname(registeredFile), { recursive: true });
      try {
        await symlink(externalFile, registeredFile, "file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        await symlink(externalRoot, registeredFile, "junction");
      }
      expect(await catalogCode({ root: fileRoot, flowId: "comment" })).toBe(
        "WF_SCHEMA_INVALID",
      );
    },
  );

  test("rejects a directory at the registered workflow path", async () => {
    const directoryRoot = await temporaryRoot();
    const directoryAtFile = join(directoryRoot, "config/flows/comment.yml");
    await mkdir(directoryAtFile, { recursive: true });
    expect(await catalogCode({ root: directoryRoot, flowId: "comment" })).toBe(
      "WF_SCHEMA_INVALID",
    );
  });
  test("compiles the comment graph as agent -> publish", async () => {
    const plan = await loadRegisteredWorkflowPlan({
      root: repositoryRoot,
      flowId: "comment",
      ...codexContext(),
    });
    expect(plan.workflowId).toBe("comment");
    expect(plan.scope).toEqual(["head"]);
    expect(plan.evaluationOrder).toEqual(["comment-agent", "publish-reply"]);
    const commentAgent = plan.nodes.find(({ id }) => id === "comment-agent");
    expect(commentAgent?.type).toBe("agent");
    if (commentAgent?.type === "agent") {
      expect(commentAgent.agent.context.scopes).toEqual(["head"]);
    }
    expect(plan.nodes.map(({ type }) => type)).toEqual(["agent", "publish"]);
    expect(plan.publications).toEqual([
      expect.objectContaining({
        nodeId: "publish-reply",
        handler: "github-reply",
        acceptedContract: "comment-reply@1",
      }),
    ]);
  });

  test("compiles all seven conditional specialists without a two-node cap", async () => {
    const plan = await loadRegisteredWorkflowPlan({
      root: repositoryRoot,
      flowId: "pr-review",
      ...codexContext(),
    });
    expect(plan.scope).toEqual(["head", "diff"]);
    expect(plan.evaluationOrder).toEqual([...ids]);
    expect(plan.nodes.at(-1)?.id).toBe("publish-review");
    for (const node of plan.nodes) {
      if (node.type === "agent") {
        expect(node.agent.context.scopes).toEqual(["head", "diff"]);
      }
    }
    expect(plan.publications).toHaveLength(1);

    const specialists = plan.nodes.filter(
      (node): node is WorkflowAgentNodePlan =>
        node.type === "agent" && node.id.startsWith("review-"),
    );
    expect(specialists).toHaveLength(7);
    expect(new Set(specialists.map(({ id }) => id))).toEqual(
      new Set(specialistRoles.map((role) => `review-${role}`)),
    );
    for (const specialist of specialists) {
      expect(specialist.when?.operator).toBe("equals");
      if (specialist.when?.operator === "equals") {
        expect(specialist.when.value).toBe(true);
      }
      expect(specialist.agent.context.results).toEqual([]);
    }

    expect(activeSpecialists(plan, selection())).toEqual([]);
    expect(activeSpecialists(plan, selection({ correctness: true }))).toEqual([
      "review-correctness",
    ]);
    expect(
      activeSpecialists(
        plan,
        selection(
          Object.fromEntries(specialistRoles.map((role) => [role, true])),
        ),
      ),
    ).toEqual(specialistRoles.map((role) => `review-${role}`));

    const normalize = plan.nodes.find(
      ({ id }) => id === "normalize-candidates",
    );
    expect(normalize?.type).toBe("reduce");
    if (normalize?.type === "reduce") {
      expect(normalize.dependencies).toEqual(
        specialistRoles.map((role) => `review-${role}`),
      );
      expect(normalize.reduce.inputs.candidates).toMatchObject({
        kind: "list",
      });
    }

    const judge = plan.nodes.find(({ id }) => id === "judge");
    expect(judge?.type).toBe("agent");
    if (judge?.type === "agent") {
      expect(judge.agent.context.results.map(({ raw }) => raw)).toEqual([
        "results.router.selection",
        "results.normalize-candidates.candidates",
      ]);
    }

    const compile = plan.nodes.find(({ id }) => id === "compile-review-report");
    expect(compile?.type).toBe("reduce");
    if (compile?.type === "reduce") {
      expect(compile.reduce.inputs.report).toMatchObject({
        kind: "ref",
        raw: "results.judge.report",
        contractId: "review-judge-report@1",
      });
      expect(compile.reduce.inputs.candidates).toMatchObject({
        kind: "ref",
        raw: "results.normalize-candidates.candidates",
        contractId: "normalized-candidates@1",
      });
      expect(compile.outputs.report).toMatchObject({
        contractId: "pr-review-report@1",
        canonical: true,
      });
    }

    const publish = plan.nodes.find(({ id }) => id === "publish-review");
    expect(publish?.type).toBe("publish");
    if (publish?.type === "publish") {
      expect(publish.publish).toMatchObject({
        handler: "github-pr-review",
        input: expect.objectContaining({
          raw: "results.compile-review-report.report",
          contractId: "pr-review-report@1",
        }),
      });
      expect(publish.outputs.publication).toMatchObject({
        contractId: "publication-result@1",
        canonical: true,
      });
    }
    expect(plan.publications).toEqual([
      expect.objectContaining({
        nodeId: "publish-review",
        acceptedContract: "pr-review-report@1",
        outputContract: "publication-result@1",
      }),
    ]);
  });

  test("rejects v1 configuration and old public workflow IDs explicitly", async () => {
    const v1 = [
      "schemaVersion: 1",
      "version: 1",
      "scope: [head]",
      "prompt: comment-agent",
      "agents: {main: {tools: [read]}, subagents: {}}",
      "skills: []",
      "output: comment-reply@1",
      "publish: github-reply",
    ].join("\n");
    expect(() => compileWorkflowYaml(v1, codexContext())).toThrow(
      WorkflowSchemaError,
    );
    try {
      compileWorkflowYaml(v1, codexContext());
    } catch (error) {
      expect((error as WorkflowSchemaError).code).toBe("WF_SCHEMA_INVALID");
    }

    for (const flowId of ["pr-review-multi", "missing"]) {
      try {
        await loadRegisteredWorkflowPlan({
          root: repositoryRoot,
          flowId,
          ...codexContext(),
        });
        throw new Error("Expected unknown workflow rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(WorkflowCompilationError);
        expect((error as WorkflowCompilationError).code).toBe(
          "WF_UNKNOWN_WORKFLOW",
        );
      }
    }
  });

  test("rejects tampered contracts, result refs, publish order, and MCP paths", () => {
    const contract = Bun.YAML.parse(
      readFileSync(resolve(repositoryRoot, "config/flows/comment.yml"), "utf8"),
    ) as { nodes: Array<Record<string, any>> };
    const compiler = contract.nodes.find(
      (node) => node.meta.id === "comment-agent",
    )!;
    compiler.meta.outputs.reply.contract = "remote-contract@99";
    expect(compilationCode(contract)).toBe("WF_CONTRACT_NOT_REGISTERED");

    const unknownRef = Bun.YAML.parse(
      readFileSync(
        resolve(repositoryRoot, "config/flows/pr-review.yml"),
        "utf8",
      ),
    ) as { nodes: Array<Record<string, any>> };
    const normalize = unknownRef.nodes.find(
      (node) => node.meta.id === "normalize-candidates",
    )!;
    normalize.reduce.inputs.candidates[0] = "results.review-missing.findings";
    expect(compilationCode(unknownRef)).toBe("WF_UNKNOWN_RESULT_REF");

    const late = Bun.YAML.parse(
      readFileSync(resolve(repositoryRoot, "config/flows/comment.yml"), "utf8"),
    ) as { nodes: Array<Record<string, any>> };
    late.nodes.push({
      meta: {
        id: "late-agent",
        type: "agent",
        outputs: {
          reply: { contract: "comment-reply@1", canonical: true },
        },
      },
      agent: {
        agentName: "comment",
        prompt: "comment-agent",
        modelRole: "main",
        context: { scopes: ["head"] },
        tools: ["read"],
      },
    });
    expect(compilationCode(late)).toBe("WF_PUBLISHER_INVALID");

    const mcp = Bun.YAML.parse(
      readFileSync(resolve(repositoryRoot, "config/flows/comment.yml"), "utf8"),
    ) as { nodes: Array<{ agent: Record<string, unknown> }> };
    mcp.nodes[0]!.agent.mcp = { server: "../../outside" };
    expect(compilationCode(mcp)).toBe("WF_SCHEMA_INVALID");
  });
  test("uses one run-level backend/model context for every node", async () => {
    for (const backend of ["codex", "claude", "codebuddy", "fake"] as const) {
      const settings = parseRepositorySettings({
        INPUT_AGENT_BACKEND: backend,
        ...(backend === "codex"
          ? {
              INPUT_CODEX_MAIN_MODEL: "openai/gpt-test",
              INPUT_CODEX_SUBAGENT_MODEL: "openai/gpt-test-subagent",
            }
          : backend === "claude"
            ? {
                INPUT_CLAUDE_MAIN_MODEL: "anthropic/claude-test",
                INPUT_CLAUDE_SUBAGENT_MODEL: "anthropic/claude-test-subagent",
              }
            : backend === "codebuddy"
              ? { INPUT_MODEL: "codebuddy-test" }
              : { INPUT_MODEL: "fake/local" }),
      });
      expect(workflowCompileContextForRun(settings)).toMatchObject({
        backend,
      });
      const comment = structuredClone(
        mockPullRequestCommentContext,
      ) as typeof mockPullRequestCommentContext & {
        payload: { comment: { body: string } };
      };
      comment.payload.comment.body = "@agent review-pr";
      const resolved = await loadTriggeredWorkflow({
        root: repositoryRoot,
        context: comment,
        settings,
      });
      expect(resolved?.flowId).toBe("pr-review");
      for (const node of resolved!.plan.nodes) {
        expect(Object.hasOwn(node, "backend")).toBe(false);
        expect(Object.hasOwn(node, "model")).toBe(false);
      }
    }

    const perNodeRoute = Bun.YAML.parse(
      readFileSync(resolve(repositoryRoot, "config/flows/comment.yml"), "utf8"),
    ) as { nodes: Array<{ agent: Record<string, unknown> }> };
    perNodeRoute.nodes[0]!.agent.backend = "claude";
    expect(() =>
      compileWorkflowYaml(Bun.YAML.stringify(perNodeRoute), codexContext()),
    ).toThrow(WorkflowSchemaError);
  });
  test("uses the canonical v2 configs in the live cutover", () => {
    const runSource = readFileSync(
      resolve(repositoryRoot, "src/entrypoints/run.ts"),
      "utf8",
    );
    expect(runSource).toContain("workflow-production-runtime");
    expect(runSource).toContain("trigger-router");
    expect(runSource).not.toContain("run-flow");
    expect(runSource).not.toContain("pr-review-multi");

    const reviewWorkflow = readFileSync(
      resolve(repositoryRoot, ".github/workflows/pr-review-multi.yml"),
      "utf8",
    );
    expect(reviewWorkflow).toContain("flow_id: pr-review");
    expect(reviewWorkflow).not.toContain("pr-review-multi");

    for (const file of ["comment.yml", "pr-review.yml"]) {
      expect(
        Bun.YAML.parse(
          readFileSync(resolve(repositoryRoot, "config/flows", file), "utf8"),
        ),
      ).toMatchObject({ schemaVersion: 2 });
    }
    expect(existsSync(resolve(repositoryRoot, "config/flows/v2"))).toBe(false);
    for (const removed of [
      "src/flows/compiler.ts",
      "src/flows/flow-runtime.ts",
      "src/flows/plan-schema.ts",
      "src/flows/pr-review-multi.ts",
      "src/flows/resources.ts",
      "src/flows/result-publication.ts",
      "src/flows/run-flow.ts",
      "src/flows/stage-result.ts",
      "config/flows/pr-review-multi.yml",
    ]) {
      expect(existsSync(resolve(repositoryRoot, removed))).toBe(false);
    }
  });
});
