import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  WORKFLOW_REGISTRY,
  WORKFLOW_V2_IDS,
  validateWorkflowRegistry,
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
    return role !== undefined && values[role as keyof typeof values]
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
describe("registered v2 workflows", () => {
  test("registers exactly comment and pr-review with static config paths", () => {
    expect(() => validateWorkflowRegistry()).not.toThrow();
    expect(WORKFLOW_V2_IDS).toEqual(["comment", "pr-review"]);
    expect(registeredWorkflowIds()).toEqual(["comment", "pr-review"]);
    expect(WORKFLOW_REGISTRY.workflows.map(({ id }) => id)).toEqual([
      "comment",
      "pr-review",
    ]);
    expect(registeredWorkflow("comment")?.configPath).toBe(
      "config/flows/v2/comment.yml",
    );
    expect(registeredWorkflow("pr-review")?.configPath).toBe(
      "config/flows/v2/pr-review.yml",
    );
  });

  test("compiles the comment graph as agent -> publish", async () => {
    const plan = await loadRegisteredWorkflowPlan({
      root: repositoryRoot,
      flowId: "comment",
      ...codexContext(),
    });
    expect(plan.workflowId).toBe("comment");
    expect(plan.evaluationOrder).toEqual(["comment-agent", "publish-reply"]);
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
    expect(plan.evaluationOrder).toEqual([...ids]);
    expect(plan.nodes.at(-1)?.id).toBe("publish-review");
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
  });

  test("rejects v1 configuration and old public workflow IDs explicitly", async () => {
    const v1 = readFileSync(
      resolve(repositoryRoot, "config/flows/comment.yml"),
      "utf8",
    );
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
      readFileSync(
        resolve(repositoryRoot, "config/flows/v2/comment.yml"),
        "utf8",
      ),
    ) as { nodes: Array<Record<string, any>> };
    const compiler = contract.nodes.find(
      (node) => node.meta.id === "comment-agent",
    )!;
    compiler.meta.outputs.reply.contract = "remote-contract@99";
    expect(compilationCode(contract)).toBe("WF_CONTRACT_NOT_REGISTERED");

    const unknownRef = Bun.YAML.parse(
      readFileSync(
        resolve(repositoryRoot, "config/flows/v2/pr-review.yml"),
        "utf8",
      ),
    ) as { nodes: Array<Record<string, any>> };
    const normalize = unknownRef.nodes.find(
      (node) => node.meta.id === "normalize-candidates",
    )!;
    normalize.reduce.inputs.candidates[0] = "results.review-missing.findings";
    expect(compilationCode(unknownRef)).toBe("WF_UNKNOWN_RESULT_REF");

    const late = Bun.YAML.parse(
      readFileSync(
        resolve(repositoryRoot, "config/flows/v2/comment.yml"),
        "utf8",
      ),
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
        prompt: "comment-reply",
        modelRole: "main",
        context: { scopes: ["head"] },
        tools: ["read"],
      },
    });
    expect(compilationCode(late)).toBe("WF_PUBLISHER_INVALID");

    const mcp = Bun.YAML.parse(
      readFileSync(
        resolve(repositoryRoot, "config/flows/v2/comment.yml"),
        "utf8",
      ),
    ) as { nodes: Array<{ agent: Record<string, unknown> }> };
    mcp.nodes[0]!.agent.mcp = { server: "../../outside" };
    expect(compilationCode(mcp)).toBe("WF_SCHEMA_INVALID");
  });
  test("uses one run-level backend/model context for every node", async () => {
    for (const backend of ["codex", "claude", "codebuddy"] as const) {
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
            : { INPUT_MODEL: "codebuddy-test" }),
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
      readFileSync(
        resolve(repositoryRoot, "config/flows/v2/comment.yml"),
        "utf8",
      ),
    ) as { nodes: Array<{ agent: Record<string, unknown> }> };
    perNodeRoute.nodes[0]!.agent.backend = "claude";
    expect(() =>
      compileWorkflowYaml(Bun.YAML.stringify(perNodeRoute), codexContext()),
    ).toThrow(WorkflowSchemaError);
  });

  test("keeps live routing and v1 files unchanged before cutover", () => {
    const runSource = readFileSync(
      resolve(repositoryRoot, "src/entrypoints/run.ts"),
      "utf8",
    );
    expect(runSource).not.toContain("trigger-router");
    expect(runSource).not.toContain("workflow-catalog");
    expect(runSource).not.toContain("config/flows/v2");

    const reviewWorkflow = readFileSync(
      resolve(repositoryRoot, ".github/workflows/pr-review-multi.yml"),
      "utf8",
    );
    expect(reviewWorkflow).toContain("flow_id: pr-review-multi");
    for (const file of [
      "comment.yml",
      "pr-review.yml",
      "pr-review-multi.yml",
    ]) {
      expect(
        Bun.YAML.parse(
          readFileSync(resolve(repositoryRoot, "config/flows", file), "utf8"),
        ),
      ).toMatchObject({ schemaVersion: 1 });
    }
  });
});
