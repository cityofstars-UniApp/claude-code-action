import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  compileWorkflow,
  compileWorkflowYaml,
  WorkflowCompilationError,
  type WorkflowCompileOptions,
} from "../src/flows/workflow-compiler";
import {
  WORKFLOW_REGISTRY,
  validateWorkflowRegistry,
  type WorkflowRegistry,
} from "../src/flows/registry";
import {
  WORKFLOW_SCHEMA_VERSION,
  WorkflowSchemaError,
} from "../src/flows/workflow-schema";
import {
  computeWorkflowPlanDigest,
  deepFreezeWorkflowPlan,
} from "../src/flows/workflow-plan";

const repositoryRoot = resolve(import.meta.dir, "..");
const commentPath = resolve(
  repositoryRoot,
  "test/fixtures/workflows/comment-v2.yml",
);
const reviewPath = resolve(
  repositoryRoot,
  "test/fixtures/workflows/pr-review-v2.yml",
);

function loadYaml(path: string): Record<string, unknown> {
  return Bun.YAML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function codexOptions(
  registry: WorkflowRegistry = WORKFLOW_REGISTRY,
): WorkflowCompileOptions {
  return { context: { backend: "codex" }, registry };
}

function errorCode(value: unknown, options = codexOptions()): string {
  try {
    compileWorkflow(value, options);
  } catch (error) {
    expect(
      error instanceof WorkflowCompilationError ||
        error instanceof WorkflowSchemaError,
    ).toBe(true);
    return (error as WorkflowCompilationError | WorkflowSchemaError).code;
  }
  throw new Error("Expected workflow compilation to fail");
}

describe("registry-aware workflow compiler", () => {
  test("resolves registered resume prompts and defaults the shared budget", () => {
    const config = loadYaml(
      resolve(repositoryRoot, "config/flows/implement-pr.yml"),
    );
    const node = compileWorkflow(config, codexOptions()).nodes[0];
    expect(node?.type).toBe("agent");
    if (node?.type !== "agent") throw new Error("Expected an agent");
    expect(node.agent.resume).toEqual({
      maxResumes: 1,
      prompts: {
        RESULT_MISSING: {
          id: "resume-result-missing",
          path: "config/prompts/resume/result-missing.md",
        },
        RESULT_INVALID: {
          id: "resume-implement-pr-result-invalid",
          path: "config/prompts/resume/implement-pr-result-invalid.md",
        },
        UNCOMMITTED_CHANGES: {
          id: "resume-uncommitted-changes",
          path: "config/prompts/resume/uncommitted-changes.md",
        },
      },
    });
    expect(Object.isFrozen(node.agent.resume?.prompts.RESULT_INVALID)).toBe(
      true,
    );
  });

  test.each([
    [{ prompts: {} }, "WF_SCHEMA_INVALID"],
    [
      { prompts: { BASE_REWRITTEN: "resume-result-missing" } },
      "WF_SCHEMA_INVALID",
    ],
    [{ prompts: { RESULT_MISSING: "missing-prompt" } }, "WF_UNKNOWN_PROMPT"],
    [{ prompts: { RESULT_MISSING: "comment-agent" } }, "WF_UNKNOWN_PROMPT"],
    [
      { prompts: { UNCOMMITTED_CHANGES: "resume-uncommitted-changes" } },
      "WF_ENVIRONMENT_INVALID",
    ],
    [
      { maxResumes: 2, prompts: { RESULT_MISSING: "resume-result-missing" } },
      "WF_SCHEMA_INVALID",
    ],
  ] as const)("rejects an invalid resume block %#", (resume, code) => {
    const config = loadYaml(commentPath) as {
      nodes: { agent: { resume?: unknown } }[];
    };
    config.nodes[0]!.agent.resume = resume;
    expect(errorCode(config)).toBe(code);
  });

  test("rejects duplicate YAML resume mappings", () => {
    const yaml = readFileSync(commentPath, "utf8").replace(
      "      prompt: comment-agent",
      [
        "      prompt: comment-agent",
        "      resume:",
        "        prompts:",
        "          RESULT_MISSING: resume-result-missing",
        "          RESULT_MISSING: resume-result-invalid",
      ].join("\n"),
    );
    expect(() => compileWorkflowYaml(yaml, codexOptions())).toThrow();
  });
  test("compiles comment into a frozen, serializable plan", () => {
    const plan = compileWorkflow(loadYaml(commentPath), codexOptions());
    expect(plan).toMatchObject({
      format: "workflow-plan@1",
      schemaVersion: 2,
      workflowId: "comment",
      workflowVersion: 1,
      runtime: "linux-bubblewrap",
      snapshotPolicy: "once",
      execution: {
        mode: "serial-topological",
        order: "declaration",
        failFast: true,
      },
    });
    expect(plan.evaluationOrder).toEqual(["comment-agent", "publish-reply"]);
    expect(plan.publications).toEqual([
      expect.objectContaining({
        nodeId: "publish-reply",
        handler: "github-reply",
        acceptedContract: "comment-reply@1",
        outputContract: "publication-result@1",
        outputName: "publication",
      }),
    ]);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.nodes)).toBe(true);
    expect(Object.isFrozen(plan.nodes[0])).toBe(true);
    expect(Object.isFrozen(plan.nodes[0]!.outputs)).toBe(true);
    expect(Object.isFrozen(plan.nodes[0]!.outputs.reply)).toBe(true);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    expect(WORKFLOW_SCHEMA_VERSION).toBe(2);
  });

  test("compiles the final review graph with stable declaration-order topology", () => {
    const plan = compileWorkflow(loadYaml(reviewPath), codexOptions());
    expect(plan.limits.workflowTimeoutSeconds).toBe(7_200);
    expect(plan.limits).not.toHaveProperty("agentTimeoutSeconds");
    expect(plan.limits).not.toHaveProperty("reduceTimeoutSeconds");
    expect(plan.limits).not.toHaveProperty("publishTimeoutSeconds");
    for (const node of plan.nodes)
      expect(node).not.toHaveProperty("timeoutSeconds");

    expect(plan.evaluationOrder).toEqual([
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
    ]);
    const normalize = plan.nodes.find(
      (node) => node.id === "normalize-candidates",
    );
    const judge = plan.nodes.find((node) => node.id === "judge");
    expect(normalize?.type).toBe("reduce");
    if (normalize?.type === "reduce") {
      expect(normalize.dependencies).toEqual([
        "review-correctness",
        "review-compatibility",
        "review-tests",
        "review-security",
        "review-performance",
        "review-documentation",
        "review-duplication",
      ]);
      expect(normalize.reduce.inputs.candidates).toMatchObject({
        kind: "list",
      });
    }
    expect(judge?.dependencies).toEqual(["router", "normalize-candidates"]);
    expect(judge?.type).toBe("agent");
    if (judge?.type === "agent") {
      expect(judge.agent.context.results.map(({ raw }) => raw)).toEqual([
        "results.router.selection",
        "results.normalize-candidates.candidates",
      ]);
    }
  });

  test("extracts dependencies from every AST branch and nodeStatus", () => {
    const value = loadYaml(reviewPath) as {
      readonly nodes: readonly Record<string, unknown>[];
    };
    const correctness = value.nodes.find(
      (node) => (node.meta as { id: string }).id === "review-correctness",
    )!;
    (correctness.meta as { when: unknown }).when = {
      any: [
        {
          ref: "results.router.selection.correctness",
          equals: true,
        },
        {
          not: {
            nodeStatus: {
              node: "review-tests",
              equals: "skipped",
            },
          },
        },
      ],
    };
    const plan = compileWorkflow(value, codexOptions());
    const planned = plan.nodes.find(
      (node) => node.id === "review-correctness",
    )!;
    expect(planned.dependencies).toEqual(["router", "review-tests"]);
    expect(plan.evaluationOrder.indexOf("review-tests")).toBeLessThan(
      plan.evaluationOrder.indexOf("review-correctness"),
    );
  });

  test("type-checks condition references and rejects invalid paths", () => {
    const stringBoolean = loadYaml(reviewPath) as {
      readonly nodes: readonly Record<string, unknown>[];
    };
    const correctness = stringBoolean.nodes.find(
      (node) => (node.meta as { id: string }).id === "review-correctness",
    )!;
    (correctness.meta as { when: unknown }).when = {
      ref: "results.router.selection.correctness",
      equals: "true",
    };
    expect(errorCode(stringBoolean)).toBe("WF_CONDITION_TYPE_MISMATCH");

    const badPath = loadYaml(reviewPath) as {
      readonly nodes: readonly Record<string, unknown>[];
    };
    const badCorrectness = badPath.nodes.find(
      (node) => (node.meta as { id: string }).id === "review-correctness",
    )!;
    (badCorrectness.meta as { when: unknown }).when = {
      ref: "results.router.selection.not-a-field",
      equals: true,
    };
    expect(errorCode(badPath)).toBe("WF_OUTPUT_PATH_INVALID");
  });

  test("rejects unknown registry references before producing a plan", () => {
    const mutations: Array<[string, (value: any) => void, string]> = [
      [
        "workflow",
        (value) => {
          value.workflow = "missing";
        },
        "WF_UNKNOWN_WORKFLOW",
      ],
      [
        "prompt",
        (value) => {
          value.nodes[0].agent.prompt = "missing";
        },
        "WF_UNKNOWN_PROMPT",
      ],
      [
        "agent",
        (value) => {
          value.nodes[0].agent.agentName = "missing";
        },
        "WF_UNKNOWN_AGENT",
      ],
      [
        "contract",
        (value) => {
          value.nodes[0].meta.outputs.reply.contract = "missing@1";
        },
        "WF_CONTRACT_NOT_REGISTERED",
      ],
      [
        "tool",
        (value) => {
          value.nodes[0].agent.tools = ["unknown"];
        },
        "WF_SCHEMA_INVALID",
      ],
      [
        "handler",
        (value) => {
          value.nodes[1].publish.handler = "missing";
        },
        "WF_PUBLISHER_INVALID",
      ],
    ];
    for (const [, mutate, expected] of mutations) {
      const value = loadYaml(commentPath);
      mutate(value);
      expect(errorCode(value)).toBe(expected);
    }
  });

  test("validates the compile-time registry and unknown reduce handlers", () => {
    expect(() => validateWorkflowRegistry()).not.toThrow();
    for (const limits of [
      { ...WORKFLOW_REGISTRY.limits, maxOutputsPerNode: 0 },
      { ...WORKFLOW_REGISTRY.limits, maxContextBytes: 0 },
    ]) {
      expect(() =>
        validateWorkflowRegistry({
          ...WORKFLOW_REGISTRY,
          limits,
        } as WorkflowRegistry),
      ).toThrow("positive safe integer");
    }
    expect(WORKFLOW_REGISTRY.workflows.map(({ id }) => id)).toEqual([
      "comment",
      "pr-review",
      "implement",
      "implement-pr",
    ]);
    const value = loadYaml(reviewPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    const normalize = value.nodes.find(
      (node) => node.meta.id === "normalize-candidates",
    )!;
    normalize.reduce.handler = "missing@1";
    expect(errorCode(value)).toBe("WF_UNKNOWN_HANDLER");
  });
  test("rejects unsupported write and subagent roles under the run-level backend", () => {
    const writable = loadYaml(commentPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    writable.nodes[0]!.agent.tools = ["write"];
    expect(errorCode(writable)).toBe("WF_ENVIRONMENT_INVALID");

    const subagent = loadYaml(reviewPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    const judge = subagent.nodes.find((node) => node.meta.id === "judge")!;
    judge.agent.modelRole = "subagent";
    expect(
      errorCode(subagent, {
        context: { backend: "codebuddy" },
        registry: WORKFLOW_REGISTRY,
      }),
    ).toBe("WF_UNSUPPORTED_MODEL_ROLE");
  });

  test("rejects cycles, publication placement, and registry limits", () => {
    const cycle = loadYaml(reviewPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    const correctness = cycle.nodes.find(
      (node) => node.meta.id === "review-correctness",
    )!;
    const tests = cycle.nodes.find((node) => node.meta.id === "review-tests")!;
    correctness.meta.when = {
      ref: "results.review-tests.findings",
      exists: true,
    };
    tests.meta.when = {
      ref: "results.review-correctness.findings",
      exists: true,
    };
    expect(errorCode(cycle)).toBe("WF_DEPENDENCY_CYCLE");

    const misplaced = loadYaml(commentPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    misplaced.nodes.push({
      meta: {
        id: "extra",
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
    expect(errorCode(misplaced)).toBe("WF_PUBLISHER_INVALID");

    const tiny = {
      ...WORKFLOW_REGISTRY,
      limits: { ...WORKFLOW_REGISTRY.limits, maxNodes: 1 },
    } as WorkflowRegistry;
    expect(errorCode(loadYaml(commentPath), codexOptions(tiny))).toBe(
      "WF_LIMIT_EXCEEDED",
    );
  });

  test("produces a stable digest and never mutates the input", () => {
    const source = loadYaml(reviewPath);
    const before = JSON.stringify(source);
    const first = compileWorkflow(source, codexOptions());
    const second = compileWorkflow(source, codexOptions());
    expect(JSON.stringify(source)).toBe(before);
    expect(first.digest).toBe(second.digest);
    expect(first.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const changed = loadYaml(reviewPath);
    changed.version = 3;
    expect(compileWorkflow(changed, codexOptions()).digest).not.toBe(
      first.digest,
    );
  });
  test("deep-freezes already-frozen parents and clones condition/path values", () => {
    const nested = { count: 0 };
    const frozenParent = Object.freeze({ nested });
    deepFreezeWorkflowPlan(frozenParent);
    expect(() => {
      nested.count = 1;
    }).toThrow();

    const mutablePathTypes = {
      ...WORKFLOW_REGISTRY.contracts.find(
        ({ id }) => id === "review-selection@1",
      )!.pathTypes,
    };
    const mutableRegistry = {
      ...WORKFLOW_REGISTRY,
      contracts: WORKFLOW_REGISTRY.contracts.map((contract) =>
        contract.id === "review-selection@1"
          ? { ...contract, pathTypes: mutablePathTypes }
          : contract,
      ),
    } as WorkflowRegistry;
    const value = loadYaml(reviewPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    const correctness = value.nodes.find(
      (node) => node.meta.id === "review-correctness",
    )!;
    correctness.meta.when = {
      ref: "results.router.selection",
      equals: { correctness: true },
    };
    const plan = compileWorkflow(value, codexOptions(mutableRegistry));
    const planned = plan.nodes.find(
      (node) => node.id === "review-correctness",
    )!;
    const condition = planned.when as { value: { correctness: boolean } };
    expect(Object.isFrozen(condition.value)).toBe(true);
    expect(() => {
      condition.value.correctness = false;
    }).toThrow();
    const router = plan.nodes.find((node) => node.id === "router")!;
    const selection = router.outputs.selection!;
    expect(selection.pathTypes.correctness).toBe("boolean");
    expect(Object.isFrozen(selection.pathTypes)).toBe(true);
    expect(() => {
      (selection.pathTypes as Record<string, string>).correctness = "string";
    }).toThrow();
    mutablePathTypes.correctness = "string";
    const { digest, ...withoutDigest } = plan;
    expect(computeWorkflowPlanDigest(withoutDigest)).toBe(digest);
  });

  test("rejects missing required reduce inputs", () => {
    const value = loadYaml(reviewPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    const compiler = value.nodes.find(
      (node) => node.meta.id === "compile-review-report",
    )!;
    delete compiler.reduce.inputs.report;
    expect(errorCode(value)).toBe("WF_HANDLER_INVALID");
  });

  test("rejects field paths in reduce and publish inputs", () => {
    const reducePath = loadYaml(reviewPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    const normalize = reducePath.nodes.find(
      (node) => node.meta.id === "normalize-candidates",
    )!;
    normalize.reduce.inputs.candidates = ["results.judge.report.summary"];
    expect(errorCode(reducePath)).toBe("WF_OUTPUT_PATH_INVALID");

    const publishPath = loadYaml(reviewPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    const publish = publishPath.nodes.find(
      (node) => node.meta.id === "publish-review",
    )!;
    publish.publish.input = "results.compile-review-report.report.summary";
    expect(errorCode(publishPath)).toBe("WF_OUTPUT_PATH_INVALID");
  });

  test("requires publish to be the final executed node", () => {
    const value = loadYaml(commentPath) as {
      nodes: Array<Record<string, any>>;
    };
    const source = structuredClone(value.nodes[0]!);
    source.meta.id = "source";
    const early = structuredClone(source);
    early.meta.id = "early";
    early.agent.context.results = ["results.publish-review.publication"];
    const publish = structuredClone(value.nodes[1]!);
    publish.meta.id = "publish-review";
    publish.publish.input = "results.source.reply";
    value.nodes = [source, early, publish];
    expect(errorCode(value)).toBe("WF_PUBLISHER_INVALID");
  });

  test("enforces custom maxOutputsPerNode limits", () => {
    const value = loadYaml(commentPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    value.nodes[0]!.meta.outputs.extra = {
      contract: "comment-reply@1",
      canonical: false,
      derivedFrom: "reply",
    };
    const registry = {
      ...WORKFLOW_REGISTRY,
      limits: { ...WORKFLOW_REGISTRY.limits, maxOutputsPerNode: 1 },
    } as WorkflowRegistry;
    expect(errorCode(value, codexOptions(registry))).toBe("WF_LIMIT_EXCEEDED");
  });

  test("enforces the workflow ceiling and rejects removed node timeout fields", () => {
    const workflow = loadYaml(commentPath) as Record<string, any>;
    workflow.settings.totalTimeoutSeconds = 7_201;
    expect(errorCode(workflow)).toBe("WF_LIMIT_EXCEEDED");

    const agent = loadYaml(commentPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    agent.nodes[0]!.meta.timeoutSeconds = 1;
    expect(errorCode(agent)).toBe("WF_SCHEMA_INVALID");

    const reduce = loadYaml(reviewPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    reduce.nodes.find(
      (node) => node.meta.id === "normalize-candidates",
    )!.meta.timeoutSeconds = 1;
    expect(errorCode(reduce)).toBe("WF_SCHEMA_INVALID");

    const publish = loadYaml(commentPath) as {
      readonly nodes: Array<Record<string, any>>;
    };
    publish.nodes[1]!.meta.timeoutSeconds = 1;
    expect(errorCode(publish)).toBe("WF_SCHEMA_INVALID");
  });

  test("canonical digest preserves __proto__ as an own JSON key", () => {
    const empty = { value: {} } as never;
    const prototype = JSON.parse('{"__proto__":{"polluted":true}}') as never;
    const withPrototype = { value: prototype } as never;
    expect(computeWorkflowPlanDigest(empty)).not.toBe(
      computeWorkflowPlanDigest(withPrototype),
    );
  });
});
