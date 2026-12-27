import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

import { reviewCandidatesContract } from "../src/flows/review-stage-contracts";
import {
  SUBMIT_RESULT_TOOL_NAME,
  UPDATE_RESULT_TOOL_NAME,
  type JsonRpcRequest,
  type ResultTrustedConnectionLease,
} from "../src/mcp/result-broker";
import {
  commentReplyContract,
  type ResultContract,
  type ValidationResult,
} from "../src/mcp/result-contracts";
import type { NodeResultMcpTransport } from "../src/flows/node-result-mcp";
import type { NodeExecutionContextPlan } from "../src/flows/node-environment";
import { NodeResultStore } from "../src/flows/node-result-store";
import { compileWorkflow } from "../src/flows/workflow-compiler";
import type { NodeResultMcpTurnOutcome } from "../src/flows/node-result-mcp";
import {
  computeAttemptDeadline,
  computeWorkflowDeadline,
  runDeclarativeWorkflow,
  type WorkflowAgentExecutionRequest,
  type WorkflowAgentExecutor,
  type WorkflowRuntimeClock,
  type WorkflowRuntimeOptions,
} from "../src/flows/workflow-runtime";
import {
  canonicalWorkflowPlanJson,
  finalizeWorkflowPlan,
  type CompiledCondition,
  type CompiledResultReference,
  type WorkflowAgentNodePlan,
  type WorkflowNodePlan,
  type WorkflowPlan,
  type WorkflowPublishNodePlan,
  type WorkflowReduceNodePlan,
} from "../src/flows/workflow-plan";
import type { WorkflowTool } from "../src/flows/workflow-schema";
import {
  buildLineRangeIndex,
  type LineRangeIndex,
} from "../src/shared/line-ranges";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

interface ValueItem {
  readonly kind: "value";
  readonly value: unknown;
}

interface ValueResult {
  readonly payload: unknown;
}

function valueContract(
  id: string,
): ResultContract<ValueItem, ValueResult, undefined, undefined> {
  const itemSchema = z
    .object({ kind: z.literal("value"), value: z.unknown() })
    .strict();
  return Object.freeze({
    id,
    descriptor: Object.freeze({
      id,
      itemKinds: Object.freeze([
        Object.freeze({ kind: "value", fields: Object.freeze(["value"]) }),
      ]),
      wholeRule: "Requires exactly one value item.",
      description: "Runtime test value contract.",
    }),
    schema: itemSchema as unknown as z.ZodType<ValueItem>,
    validateItem(item: unknown): ValidationResult<ValueItem> {
      const parsed = z
        .object({ kind: z.literal("value"), value: z.unknown() })
        .strict()
        .safeParse(item);
      return parsed.success
        ? { ok: true, value: Object.freeze(parsed.data as ValueItem) }
        : {
            ok: false,
            code: "invalid-item",
            message: "The value item is invalid.",
            issues: [{ path: "item", message: "expected a value item" }],
          };
    },
    validateResult(items: readonly ValueItem[]): ValidationResult<ValueResult> {
      return items.length !== 1
        ? {
            ok: false,
            code: items.length === 0 ? "missing-result" : "invalid-item",
            message: "Exactly one value is required.",
            issues: [],
          }
        : { ok: true, value: Object.freeze({ payload: items[0]!.value }) };
    },
  });
}

class MemoryTransport implements NodeResultMcpTransport {
  started = false;
  closed = false;
  #epoch = 0;

  async start(): Promise<void> {
    this.started = true;
  }

  openTrustedConnectionWindow(turnId: string): ResultTrustedConnectionLease {
    if (!this.started || this.closed) throw new Error("transport unavailable");
    this.#epoch += 1;
    return Object.freeze({ turnId, epoch: this.#epoch });
  }

  async waitForIdle(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function cloneContract(
  contract: ResultContract<ValueItem, ValueResult, undefined, undefined>,
): ResultContract<unknown, unknown, unknown, unknown> {
  return contract as unknown as ResultContract<
    unknown,
    unknown,
    unknown,
    unknown
  >;
}

function resultRef(
  nodeId: string,
  outputName: string,
  contractId: string,
  path: readonly (string | number)[] = [],
): CompiledResultReference {
  return Object.freeze({
    raw: `results.${nodeId}.${outputName}${path.length === 0 ? "" : `.${path.join(".")}`}`,
    nodeId,
    outputName,
    path: Object.freeze([...path]),
    contractId,
    valueType: path.length === 0 ? "object" : "boolean",
  });
}

function agentNode(input: {
  readonly id: string;
  readonly contract: string;
  readonly dependencies?: readonly string[];
  readonly when?: CompiledCondition;
  readonly agentName?: string;
}): WorkflowAgentNodePlan {
  return Object.freeze({
    id: input.id,
    type: "agent",
    outputs: Object.freeze({
      result: Object.freeze({
        name: "result",
        contractId: input.contract,
        canonical: true,
        rootType: "object",
        pathTypes: Object.freeze({
          payload: "object",
          "payload.flag": "boolean",
        }),
      }),
    }),
    dependencies: Object.freeze([...(input.dependencies ?? [])]),
    ...(input.when === undefined ? {} : { when: input.when }),
    agent: Object.freeze({
      agentName: input.agentName ?? input.id,
      prompt: Object.freeze({
        id: "review-test",
        path: "config/prompts/pr-review/test.md",
      }),
      modelRole: "main",
      skills: Object.freeze([]),
      context: Object.freeze({
        scopes: Object.freeze(["head"] as const),
        results: Object.freeze([]),
      }),
      tools: Object.freeze(["read"] as WorkflowTool[]),
      sandbox: "read-only",
    }),
  });
}

function reduceNode(input: {
  readonly id: string;
  readonly contract: string;
  readonly handler: string;
  readonly dependencies?: readonly string[];
  readonly bindings: Readonly<
    Record<
      string,
      { readonly ref: string | readonly string[]; readonly contract: string }
    >
  >;
  readonly when?: CompiledCondition;
}): WorkflowReduceNodePlan {
  const inputs: Record<string, never> = {};
  for (const [name, binding] of Object.entries(input.bindings)) {
    if (typeof binding.ref === "string") {
      const [, nodeId, outputName] = binding.ref.split(".");
      (inputs as Record<string, CompiledResultReference>)[name] = Object.freeze(
        {
          kind: "ref" as const,
          ...resultRef(nodeId!, outputName!, binding.contract),
        },
      );
    } else {
      const items = binding.ref.map((raw) => {
        const [, nodeId, outputName] = raw.split(".");
        return resultRef(nodeId!, outputName!, binding.contract);
      });
      (
        inputs as Record<
          string,
          { kind: "list"; items: readonly CompiledResultReference[] }
        >
      )[name] = {
        kind: "list",
        items: Object.freeze(items),
      };
    }
  }
  return Object.freeze({
    id: input.id,
    type: "reduce",
    outputs: Object.freeze({
      result: Object.freeze({
        name: "result",
        contractId: input.contract,
        canonical: true,
        rootType: "object",
        pathTypes: Object.freeze({}),
      }),
    }),
    dependencies: Object.freeze([...(input.dependencies ?? [])]),
    ...(input.when === undefined ? {} : { when: input.when }),
    reduce: Object.freeze({
      handler: input.handler,
      inputs: Object.freeze(inputs),
    }) as unknown as WorkflowReduceNodePlan["reduce"],
  });
}

function publishNode(input: {
  readonly id: string;
  readonly contract: string;
  readonly dependencies: readonly string[];
  readonly inputRef: CompiledResultReference;
}): WorkflowPublishNodePlan {
  return Object.freeze({
    id: input.id,
    type: "publish",
    outputs: Object.freeze({
      result: Object.freeze({
        name: "result",
        contractId: input.contract,
        canonical: true,
        rootType: "object",
        pathTypes: Object.freeze({}),
      }),
    }),
    dependencies: Object.freeze([...input.dependencies]),
    publish: Object.freeze({
      handler: "test-publisher",
      input: input.inputRef,
    }),
  });
}

function planFixture(
  nodes: readonly WorkflowNodePlan[],
  evaluationOrder: readonly string[] = nodes.map(({ id }) => id),
): WorkflowPlan {
  return finalizeWorkflowPlan({
    format: "workflow-plan@1",
    schemaVersion: 2,
    workflowId: "runtime-test",
    workflowVersion: 1,
    runtime: "linux-bubblewrap",
    scope: ["head"],
    snapshotPolicy: "once",
    execution: {
      mode: "serial-topological",
      order: "declaration",
      failFast: true,
    },
    nodes,
    evaluationOrder: [...evaluationOrder],
    publications: [],
    limits: {
      maxNodes: 32,
      maxEdges: 256,
      maxOutputsPerNode: 16,
      maxContextBytes: 2 * 1024 * 1024,
      workflowTimeoutSeconds: 7_200,
    },
  });
}

function planWithWorkflowTimeout(
  plan: WorkflowPlan,
  workflowTimeoutSeconds: number,
): WorkflowPlan {
  const input = structuredClone(plan) as unknown as {
    digest?: string;
    limits: WorkflowPlan["limits"];
  };
  delete input.digest;
  input.limits = {
    ...input.limits,
    workflowTimeoutSeconds,
  };
  return finalizeWorkflowPlan(input as never);
}

function runtimeFixture() {
  const root = mkdtempSync(join(tmpdir(), "workflow-runtime-"));
  roots.push(root);
  const runRoot = join(root, "run");
  mkdirSync(runRoot);
  const runtimeRoot = join(runRoot, "runtime");
  const headPath = join(runRoot, "head");
  mkdirSync(runtimeRoot);
  mkdirSync(headPath);
  writeFileSync(join(headPath, "README.md"), "runtime fixture");
  return { root, runRoot, runtimeRoot, headPath };
}

function memoryTransports() {
  const transports: MemoryTransport[] = [];
  return {
    transports,
    factory: () => {
      const transport = new MemoryTransport();
      transports.push(transport);
      return transport;
    },
  };
}

function agentEnvironmentFactory(input: {
  readonly runRoot: string;
  readonly runtimeRoot: string;
  readonly headPath: string;
}) {
  return async ({
    node,
    attemptIndex,
  }: Parameters<
    NonNullable<WorkflowRuntimeOptions["prepareAgentEnvironment"]>
  >[0]) => {
    const stageRoot = join(
      input.runRoot,
      "stages",
      node.id,
      `attempt-${attemptIndex}`,
    );
    const homeRoot = join(stageRoot, "home");
    const tempRoot = join(stageRoot, "temp");
    const ipcDirectory = join(stageRoot, "ipc");
    mkdirSync(homeRoot, { recursive: true });
    mkdirSync(tempRoot);
    mkdirSync(ipcDirectory);
    mkdirSync(join(stageRoot, "worktree"));
    mkdirSync(join(stageRoot, "diagnostics"));
    const environment: NodeExecutionContextPlan = Object.freeze({
      status: "ready" as const,
      nodeId: node.id,
      backend: "codex" as const,
      attempt: attemptIndex,
      stageRoot,
      runtimeRoot: input.runtimeRoot,
      homeRoot,
      tempRoot,
      ipcDirectory,
      worktreeRoot: join(stageRoot, "worktree"),
      diagnosticsDirectory: join(stageRoot, "diagnostics"),
      resultSocket: join(ipcDirectory, "result.sock"),
      cwd: input.headPath,
      sandbox: "read-only" as const,
      tools: node.agent.tools,
      skills: Object.freeze([]),
      context: Object.freeze({
        scopes: Object.freeze(["head"] as const),
        mounts: Object.freeze([]),
        resultFiles: Object.freeze([]),
      }),
      mounts: Object.freeze([]),
      envAllowlist: Object.freeze({}),
      ownershipId: `owner-${node.id}-${attemptIndex}`,
      cleanup: async () => rmSync(stageRoot, { recursive: true, force: true }),
    });
    return {
      environment,
      contextManifest: Object.freeze({
        manifestPath: join(input.runRoot, "context", "manifest.json"),
        manifestDigest: `sha256:${"a".repeat(64)}`,
        snapshotId: "snapshot-runtime",
        totalBytes: 0,
      }),
    };
  };
}

function submitRequest(
  lifecycle: WorkflowAgentExecutionRequest["lifecycle"],
  requestId: string,
  item: unknown,
): JsonRpcRequest {
  const lease = lifecycle.currentConnectionLease;
  if (lease === undefined) throw new Error("missing trusted lease");
  return Object.freeze({
    jsonrpc: "2.0" as const,
    id: 1,
    method: "tools/call" as const,
    params: Object.freeze({
      name: SUBMIT_RESULT_TOOL_NAME,
      arguments: Object.freeze({ requestId, item }),
    }),
  });
}

async function submit(
  lifecycle: WorkflowAgentExecutionRequest["lifecycle"],
  requestId: string,
  item: unknown,
) {
  const response = await lifecycle.handleRequest(
    submitRequest(lifecycle, requestId, item),
    lifecycle.currentConnectionLease,
  );
  if (response === undefined || "error" in response)
    throw new Error("submit failed");
  return response;
}

function simpleAgentExecutor(
  values: Readonly<Record<string, unknown>>,
  behavior?: (
    input: WorkflowAgentExecutionRequest,
  ) => Promise<NodeResultMcpTurnOutcome | undefined>,
): WorkflowAgentExecutor {
  return {
    async execute(input) {
      const override = await behavior?.(input);
      if (override !== undefined) return override;
      await submit(
        input.lifecycle,
        `submit-${input.node.id}-${input.attemptIndex}`,
        {
          kind: "value",
          value: values[input.node.id],
        },
      );
      return Object.freeze({
        status: "success",
        session: {
          backend: "codex" as const,
          id: `session-${input.node.id}`,
        },
      });
    },
  };
}

function simpleReduceExecutor(
  value: unknown,
): NonNullable<WorkflowRuntimeOptions["reduceExecutor"]> {
  return {
    async execute(input) {
      return Object.freeze([
        Object.freeze({
          name: "result",
          contract: input.node.outputs.result!.contractId,
          canonical: true,
          value,
        }),
      ]);
    },
  };
}

function resolverFor(
  contracts: Readonly<
    Record<string, ResultContract<unknown, unknown, unknown, unknown>>
  >,
): NonNullable<WorkflowRuntimeOptions["resolveAgentResult"]> {
  return ({ contractId }) => {
    const contract = contracts[contractId];
    if (contract === undefined)
      throw new Error(`missing contract ${contractId}`);
    return {
      contract,
      binding: Object.freeze({
        itemContractId: contract.id,
        resultContractId: contract.id,
        itemContext: undefined,
        resultContext: undefined,
      }),
    };
  };
}

function runtimeOptions(input: {
  readonly fixture: ReturnType<typeof runtimeFixture>;
  readonly plan: WorkflowPlan;
  readonly contracts: Readonly<
    Record<string, ResultContract<unknown, unknown, unknown, unknown>>
  >;
  readonly agentExecutor: WorkflowAgentExecutor;
  readonly reduceExecutor?: WorkflowRuntimeOptions["reduceExecutor"];
  readonly publishExecutor?: WorkflowRuntimeOptions["publishExecutor"];
  readonly clock?: WorkflowRuntimeClock;
  readonly signal?: AbortSignal;
  readonly maxAttempts?: number;
  readonly maxParallelNodes?: number;
  readonly retryPolicy?: WorkflowRuntimeOptions["retryPolicy"];
  readonly transports?: ReturnType<typeof memoryTransports>;
  readonly resolveAgentResult?: WorkflowRuntimeOptions["resolveAgentResult"];
  readonly prepareAgentEnvironment?: WorkflowRuntimeOptions["prepareAgentEnvironment"];
  readonly diffLineIndex?: LineRangeIndex;
  readonly cleanupContext?: WorkflowRuntimeOptions["cleanupContext"];
  readonly environmentSourceRoots?: WorkflowRuntimeOptions["environmentSourceRoots"];
  readonly runtimeHooks?: WorkflowRuntimeOptions["runtimeHooks"];
  readonly onInvocationAbort?: WorkflowRuntimeOptions["onInvocationAbort"];
  readonly store?: WorkflowRuntimeOptions["store"];
}): WorkflowRuntimeOptions {
  const transports = input.transports ?? memoryTransports();
  return {
    runRoot: input.fixture.runRoot,
    workflowRunId: "workflow-run-runtime",
    runtimeRoot: input.fixture.runtimeRoot,
    snapshot: { id: "snapshot-runtime", headPath: input.fixture.headPath },
    signal: input.signal ?? new AbortController().signal,
    route: Object.freeze({ backend: "codex", model: "test-model" }),
    prepareAgentEnvironment:
      input.prepareAgentEnvironment ??
      agentEnvironmentFactory({
        runRoot: input.fixture.runRoot,
        runtimeRoot: input.fixture.runtimeRoot,
        headPath: input.fixture.headPath,
      }),
    resolveAgentResult:
      input.resolveAgentResult ?? resolverFor(input.contracts),
    agentExecutor: input.agentExecutor,
    onInvocationAbort: input.onInvocationAbort,
    ...(input.reduceExecutor === undefined
      ? {}
      : { reduceExecutor: input.reduceExecutor }),
    ...(input.publishExecutor === undefined
      ? {}
      : { publishExecutor: input.publishExecutor }),
    agentTransportFactory: transports.factory,
    ...(input.clock === undefined ? {} : { clock: input.clock }),
    ...(input.maxParallelNodes === undefined
      ? {}
      : { maxParallelNodes: input.maxParallelNodes }),
    ...(input.maxAttempts === undefined
      ? {}
      : { maxAttempts: input.maxAttempts }),
    ...(input.retryPolicy === undefined
      ? {}
      : { retryPolicy: input.retryPolicy }),
    ...(input.diffLineIndex === undefined
      ? {}
      : { diffLineIndex: input.diffLineIndex }),
    ...(input.cleanupContext === undefined
      ? {}
      : { cleanupContext: input.cleanupContext }),
    ...(input.environmentSourceRoots === undefined
      ? {}
      : { environmentSourceRoots: input.environmentSourceRoots }),
    ...(input.runtimeHooks === undefined
      ? {}
      : { runtimeHooks: input.runtimeHooks }),
    ...(input.store === undefined ? {} : { store: input.store }),
  };
}

describe("declarative workflow runtime", () => {
  test("runs agent -> reduce -> agent -> publish serially with independent attempts and outputs", async () => {
    const fixture = runtimeFixture();
    const agentA = valueContract("agent-a@1");
    const reduced = valueContract("reduced@1");
    const agentB = valueContract("agent-b@1");
    const publication = valueContract("publication@1");
    const contracts = {
      [agentA.id]: cloneContract(agentA),
      [reduced.id]: cloneContract(reduced),
      [agentB.id]: cloneContract(agentB),
      [publication.id]: cloneContract(publication),
    };
    const a = agentNode({ id: "a", contract: agentA.id });
    const r = reduceNode({
      id: "r",
      contract: reduced.id,
      handler: "test-reducer@1",
      dependencies: ["a"],
      bindings: { source: { ref: "results.a.result", contract: agentA.id } },
    });
    const b = agentNode({ id: "b", contract: agentB.id, dependencies: ["r"] });
    const p = publishNode({
      id: "p",
      contract: publication.id,
      dependencies: ["b"],
      inputRef: resultRef("b", "result", agentB.id),
    });
    const plan = planFixture([a, r, b, p]);
    const transports = memoryTransports();
    const calls: string[] = [];
    const routes: WorkflowAgentExecutionRequest["route"][] = [];
    const agentExecutor: WorkflowAgentExecutor = {
      async execute(input) {
        calls.push(`agent:${input.node.id}`);
        routes.push(input.route);
        await submit(input.lifecycle, `submit-${input.node.id}`, {
          kind: "value",
          value: { from: input.node.id },
        });
        return {
          status: "success",
          session: {
            backend: "codex" as const,
            id: `session-${input.node.id}`,
          },
        };
      },
    };
    const reduceExecutor: NonNullable<
      WorkflowRuntimeOptions["reduceExecutor"]
    > = {
      async execute(input) {
        calls.push(`reduce:${input.node.id}`);
        expect(input.inputs.source).toMatchObject({
          nodeId: "a",
          status: "succeeded",
        });
        return [
          {
            name: "result",
            contract: reduced.id,
            canonical: true,
            value: { reduced: true },
          },
        ];
      },
    };
    const publishExecutor: NonNullable<
      WorkflowRuntimeOptions["publishExecutor"]
    > = {
      async execute(input) {
        calls.push(`publish:${input.node.id}`);
        expect(input.input.value).toMatchObject({ payload: { from: "b" } });
        return [
          {
            name: "result",
            contract: publication.id,
            canonical: true,
            value: { published: true },
          },
        ];
      },
    };

    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts,
        agentExecutor,
        reduceExecutor,
        publishExecutor,
        transports,
      }),
    );

    expect(result.status).toBe("succeeded");
    expect(result.serial).toBe(true);
    expect(calls).toEqual(["agent:a", "reduce:r", "agent:b", "publish:p"]);
    expect(routes).toHaveLength(2);
    expect(routes[0]).toBe(routes[1]);
    expect(routes[0]).toEqual({ backend: "codex", model: "test-model" });
    expect(result.nodes.map(({ status }) => status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
    expect(result.nodes.map(({ currentAttempt }) => currentAttempt)).toEqual([
      1, 1, 1, 1,
    ]);
    expect(result.nodes[0]!.outputs.result).toMatchObject({
      canonical: true,
      producedByAttempt: 1,
    });
    expect(result.nodes[3]!.outputs.result).toMatchObject({
      canonical: true,
      producedByAttempt: 1,
    });
    expect(result.contextManifest?.snapshotId).toBe("snapshot-runtime");
    expect(canonicalWorkflowPlanJson(result)).toBeString();
    expect(transports.transports).toHaveLength(2);
    expect(
      transports.transports.every(({ started, closed }) => started && closed),
    ).toBe(true);
  });
  test("uses the transform registry for a real Result MCP normalizer stage", async () => {
    const fixture = runtimeFixture();
    const judgeB = valueContract("judge-b@1");
    const publication = valueContract("publication-registry@1");
    const diffLineIndex = buildLineRangeIndex({
      "src/a.ts": [{ start: 1, end: 20 }],
    });
    const specialistContract =
      reviewCandidatesContract as unknown as ResultContract<
        unknown,
        unknown,
        unknown,
        unknown
      >;
    const contracts = {
      "review-candidates@1": specialistContract,
      [judgeB.id]: cloneContract(judgeB),
      [publication.id]: cloneContract(publication),
    };
    const specialist = agentNode({
      id: "specialist",
      contract: "review-candidates@1",
      agentName: "correctness",
    });
    const normalize = reduceNode({
      id: "normalize",
      contract: "normalized-candidates@1",
      handler: "review-normalizer@1",
      dependencies: ["specialist"],
      bindings: {
        candidates: {
          ref: ["results.specialist.result"],
          contract: "review-candidates@1",
        },
      },
    });
    const judge = agentNode({
      id: "judge",
      contract: judgeB.id,
      dependencies: ["normalize"],
    });
    const publish = publishNode({
      id: "publish",
      contract: publication.id,
      dependencies: ["judge"],
      inputRef: resultRef("judge", "result", judgeB.id),
    });
    const plan = planFixture([specialist, normalize, judge, publish]);
    let normalizedCandidateCount = -1;
    const agentExecutor: WorkflowAgentExecutor = {
      async execute(input) {
        if (input.node.id === "specialist") {
          await submit(input.lifecycle, "specialist-summary", {
            kind: "summary",
            summary: "One finding.",
          });
          await submit(input.lifecycle, "specialist-finding", {
            kind: "finding",
            path: "src/a.ts",
            line: 2,
            lineEnd: 2,
            severity: "high",
            category: "correctness",
            title: "Concrete runtime defect",
            body: "The runtime path fails for a concrete input.",
            evidence: ["src/a.ts:2"],
            confidence: 0.9,
          });
        } else {
          const stored = await input.store.readResult("normalize");
          if (stored.status !== "succeeded")
            throw new Error("normalize not succeeded");
          const value = (await stored.readCanonical()) as {
            candidates: readonly unknown[];
          };
          normalizedCandidateCount = value.candidates.length;
          await submit(input.lifecycle, "judge-value", {
            kind: "value",
            value: { normalizedCandidateCount },
          });
        }
        return {
          status: "success",
          session: {
            backend: "codex" as const,
            id: `session-${input.node.id}`,
          },
        };
      },
    };
    const resolveAgentResult: NonNullable<
      WorkflowRuntimeOptions["resolveAgentResult"]
    > = (input) => {
      const { contractId } = input;
      if (contractId === "review-candidates@1") {
        const context = { role: "correctness" as const, diffLineIndex };
        return {
          contract: specialistContract,
          binding: {
            itemContractId: specialistContract.id,
            resultContractId: specialistContract.id,
            itemContext: context,
            resultContext: context,
          },
        };
      }
      return resolverFor(contracts)(input);
    };
    const publishExecutor: NonNullable<
      WorkflowRuntimeOptions["publishExecutor"]
    > = {
      async execute(input) {
        expect(input.input.value).toMatchObject({
          payload: { normalizedCandidateCount: 1 },
        });
        return [
          {
            name: "result",
            contract: publication.id,
            canonical: true,
            value: { published: true },
          },
        ];
      },
    };

    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts,
        agentExecutor,
        publishExecutor,
        resolveAgentResult,
        diffLineIndex,
      }),
    );

    expect(result.status).toBe("succeeded");
    expect(normalizedCandidateCount).toBe(1);
    expect(result.nodes.map(({ status }) => status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
  });
  test("evaluates ALL-WHEN only after dependencies and persists true, false, and invalid evidence", async () => {
    const contractId = "activation-source@1";
    const targetContractId = "activation-target@1";
    const sourceContract = valueContract(contractId);
    const targetContract = valueContract(targetContractId);
    const contracts = {
      [contractId]: cloneContract(sourceContract),
      [targetContractId]: cloneContract(targetContract),
    };
    const flagRef = resultRef("source", "result", contractId, [
      "payload",
      "flag",
    ]);

    for (const mode of ["true", "false", "invalid"] as const) {
      const fixture = runtimeFixture();
      const source = agentNode({ id: "source", contract: contractId });
      const condition: CompiledCondition =
        mode === "true"
          ? {
              operator: "all",
              conditions: [
                { operator: "equals", ref: flagRef, value: true },
                {
                  operator: "nodeStatus",
                  nodeId: "source",
                  equals: "succeeded",
                },
              ],
            }
          : mode === "false"
            ? { operator: "equals", ref: flagRef, value: true }
            : {
                operator: "equals",
                ref: resultRef("source", "result", contractId, [
                  "payload",
                  "missing",
                ]),
                value: true,
              };
      const target = reduceNode({
        id: "target",
        contract: targetContractId,
        handler: "test-activation@1",
        dependencies: ["source"],
        bindings: {},
        when: condition,
      });
      const plan = planFixture([source, target]);
      let environmentCalls = 0;
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      let targetCalls = 0;
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts,
          agentExecutor: simpleAgentExecutor({
            source: { flag: mode !== "false" },
          }),
          reduceExecutor: {
            async execute() {
              targetCalls += 1;
              return [
                {
                  name: "result",
                  contract: targetContractId,
                  canonical: true,
                  value: { activated: true },
                },
              ];
            },
          },
          prepareAgentEnvironment: async (input) => {
            environmentCalls += 1;
            return await baseEnvironment(input);
          },
        }),
      );

      expect(environmentCalls).toBe(1);
      if (mode === "false") {
        expect(result.status).toBe("succeeded");
        expect(targetCalls).toBe(0);
        expect(result.nodes[1]).toMatchObject({
          status: "skipped",
          currentAttempt: 0,
          attempts: [],
          activation: {
            evaluated: true,
            result: false,
            reason: "when",
          },
        });
        expect(result.nodes[1]!.activation.conditionDigest).not.toBeNull();
      } else if (mode === "true") {
        expect(result.status).toBe("succeeded");
        expect(targetCalls).toBe(1);
        expect(result.nodes[1]!.activation.result).toBe(true);
        expect(result.nodes[1]!.activation.conditionDigest).not.toBeNull();
      } else {
        expect(result.status).toBe("failed");
        expect(targetCalls).toBe(0);
        expect(result.nodes[1]).toMatchObject({
          status: "failed",
          currentAttempt: 0,
          activation: {
            evaluated: true,
            result: null,
            reason: "when",
          },
        });
        expect(result.nodes[1]!.error?.phase).toBe("activation");
      }
    }
  });
  test("propagates an explicitly skipped dependency through nodeStatus", async () => {
    const fixture = runtimeFixture();
    const sourceContract = valueContract("skip-source@1");
    const targetContract = valueContract("skip-target@1");
    const downstreamContract = valueContract("skip-downstream@1");
    const contracts = {
      [sourceContract.id]: cloneContract(sourceContract),
      [targetContract.id]: cloneContract(targetContract),
      [downstreamContract.id]: cloneContract(downstreamContract),
    };
    const source = agentNode({ id: "source", contract: sourceContract.id });
    const skipped = reduceNode({
      id: "skipped",
      contract: targetContract.id,
      handler: "test-skip@1",
      dependencies: ["source"],
      bindings: {},
      when: {
        operator: "equals",
        ref: resultRef("source", "result", sourceContract.id, [
          "payload",
          "flag",
        ]),
        value: true,
      },
    });
    const downstream = reduceNode({
      id: "downstream",
      contract: downstreamContract.id,
      handler: "test-downstream@1",
      dependencies: ["skipped"],
      bindings: {
        values: {
          ref: ["results.skipped.result"],
          contract: targetContract.id,
        },
      },
      when: {
        operator: "nodeStatus",
        nodeId: "skipped",
        in: ["skipped"],
      },
    });
    const plan = planFixture([source, skipped, downstream]);
    let downstreamCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts,
        agentExecutor: simpleAgentExecutor({ source: { flag: false } }),
        reduceExecutor: {
          async execute(input) {
            if (input.node.id === "skipped")
              throw new Error("should not execute");
            expect(input.inputs.values).toEqual([
              expect.objectContaining({ status: "skipped", value: null }),
            ]);
            downstreamCalls += 1;
            return [
              {
                name: "result",
                contract: downstreamContract.id,
                canonical: true,
                value: { downstream: true },
              },
            ];
          },
        },
      }),
    );

    expect(result.status).toBe("succeeded");
    expect(downstreamCalls).toBe(1);
    expect(result.nodes.map(({ status }) => status)).toEqual([
      "succeeded",
      "skipped",
      "succeeded",
    ]);
    expect(result.nodes[1]!.attempts).toEqual([]);
  });

  test("runs independent nodes in parallel and joins all dependencies", async () => {
    const fixture = runtimeFixture();
    const agentA = valueContract("parallel-agent-a@1");
    const agentB = valueContract("parallel-agent-b@1");
    const reduced = valueContract("parallel-joined@1");
    const contracts = {
      [agentA.id]: cloneContract(agentA),
      [agentB.id]: cloneContract(agentB),
      [reduced.id]: cloneContract(reduced),
    };
    const a = agentNode({ id: "a", contract: agentA.id });
    const b = agentNode({ id: "b", contract: agentB.id });
    const joined = reduceNode({
      id: "joined",
      contract: reduced.id,
      handler: "test-reducer@1",
      dependencies: ["a", "b"],
      bindings: {
        a: { ref: "results.a.result", contract: agentA.id },
        b: { ref: "results.b.result", contract: agentB.id },
      },
    });
    const plan = planFixture([a, b, joined]);
    const started: string[] = [];
    let resolveBothStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      resolveBothStarted = resolve;
    });
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const agentExecutor: WorkflowAgentExecutor = {
      async execute(input) {
        started.push(input.node.id);
        if (started.length === 2) resolveBothStarted();
        await (input.node.id === "a" ? gateA : gateB);
        await submit(input.lifecycle, `submit-${input.node.id}`, {
          kind: "value",
          value: { from: input.node.id },
        });
        return {
          status: "success",
          session: { backend: "codex", id: `session-${input.node.id}` },
        };
      },
    };
    let joinedStarted = false;
    const reduceExecutor: NonNullable<
      WorkflowRuntimeOptions["reduceExecutor"]
    > = {
      async execute(input) {
        joinedStarted = true;
        expect(started.sort()).toEqual(["a", "b"]);
        expect(input.inputs.a).toMatchObject({
          nodeId: "a",
          status: "succeeded",
        });
        expect(input.inputs.b).toMatchObject({
          nodeId: "b",
          status: "succeeded",
        });
        return [
          {
            name: "result",
            contract: reduced.id,
            canonical: true,
            value: { joined: true },
          },
        ];
      },
    };

    const execution = runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts,
        agentExecutor,
        reduceExecutor,
        maxParallelNodes: 2,
      }),
    );
    await Promise.race([
      bothStarted,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("parallel agents did not start")),
          1_000,
        ),
      ),
    ]);
    expect(started).toEqual(["a", "b"]);
    expect(joinedStarted).toBe(false);
    releaseA();
    releaseB();
    const result = await execution;

    expect(result.status).toBe("succeeded");
    expect(result.serial).toBe(false);
    expect(result.maxParallelNodes).toBe(2);
    expect(result.executedNodeIds).toEqual(["a", "b", "joined"]);
    expect(result.nodes.map(({ nodeId }) => nodeId)).toEqual([
      "a",
      "b",
      "joined",
    ]);
    expect(joinedStarted).toBe(true);
  });
  test("rejects max parallel node counts outside one through eight", async () => {
    for (const value of [0, 1.5, 9]) {
      const fixture = runtimeFixture();
      const contract = valueContract(`invalid-parallel-${value}@1`);
      const plan = planFixture([
        agentNode({ id: "agent", contract: contract.id }),
      ]);
      await expect(
        runDeclarativeWorkflow(
          plan,
          runtimeOptions({
            fixture,
            plan,
            contracts: { [contract.id]: cloneContract(contract) },
            agentExecutor: simpleAgentExecutor({}),
            maxParallelNodes: value,
          }),
        ),
      ).rejects.toThrow("1 to 8");
    }
  });
  test("honors the parallelism limit for three independent nodes", async () => {
    const fixture = runtimeFixture();
    const contracts = Array.from({ length: 3 }, (_, index) =>
      valueContract(`limit-agent-${index}@1`),
    );
    const nodes = contracts.map((contract, index) =>
      agentNode({ id: `agent-${index}`, contract: contract.id }),
    );
    const plan = planFixture(nodes);
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let resolveTwoStarted!: () => void;
    const twoStarted = new Promise<void>((resolve) => {
      resolveTwoStarted = resolve;
    });
    let resolveThirdStarted!: () => void;
    const thirdStarted = new Promise<void>((resolve) => {
      resolveThirdStarted = resolve;
    });
    const execution = runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: Object.fromEntries(
          contracts.map((contract) => [contract.id, cloneContract(contract)]),
        ),
        maxParallelNodes: 2,
        agentExecutor: {
          async execute(input) {
            started.push(input.node.id);
            if (started.length === 2) resolveTwoStarted();
            if (input.node.id === "agent-2") resolveThirdStarted();
            active += 1;
            maxActive = Math.max(maxActive, active);
            try {
              if (input.node.id === "agent-0") await firstGate;
              if (input.node.id === "agent-1") await secondGate;
              await submit(input.lifecycle, `submit-${input.node.id}`, {
                kind: "value",
                value: { from: input.node.id },
              });
              return { status: "success" };
            } finally {
              active -= 1;
            }
          },
        },
      }),
    );
    await twoStarted;
    expect(new Set(started)).toEqual(new Set(["agent-0", "agent-1"]));
    releaseFirst();
    await Promise.race([
      thirdStarted,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("third node did not start")), 1_000),
      ),
    ]);
    expect(new Set(started)).toEqual(
      new Set(["agent-0", "agent-1", "agent-2"]),
    );
    expect(maxActive).toBe(2);
    releaseSecond();
    const result = await execution;
    expect(result.status).toBe("succeeded");
    expect(result.maxParallelNodes).toBe(2);
  });
  test("max=1 keeps independent ready nodes serial", async () => {
    const fixture = runtimeFixture();
    const firstContract = valueContract("serial-limit-first@1");
    const secondContract = valueContract("serial-limit-second@1");
    const plan = planFixture([
      agentNode({ id: "first", contract: firstContract.id }),
      agentNode({ id: "second", contract: secondContract.id }),
    ]);
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [firstContract.id]: cloneContract(firstContract),
          [secondContract.id]: cloneContract(secondContract),
        },
        maxParallelNodes: 1,
        agentExecutor: {
          async execute(input) {
            order.push(input.node.id);
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            await submit(input.lifecycle, `submit-${input.node.id}`, {
              kind: "value",
              value: { from: input.node.id },
            });
            active -= 1;
            return { status: "success" };
          },
        },
      }),
    );
    expect(result.status).toBe("succeeded");
    expect(result.serial).toBe(true);
    expect(order).toEqual(["first", "second"]);
    expect(maxActive).toBe(1);
  });
  test("executes compiler-derived topological order across declaration permutations serially", async () => {
    const commentAgent = (
      id: string,
      dependencies: readonly string[] = [],
    ) => ({
      meta: {
        id,
        type: "agent",
        outputs: {
          reply: { contract: "comment-reply@1", canonical: true },
        },
      },
      agent: {
        agentName: "comment",
        prompt: "comment-agent",
        modelRole: "main",
        context: {
          scopes: ["head"],
          results: dependencies.map(
            (dependency) => `results.${dependency}.reply`,
          ),
        },
        tools: ["read"],
      },
    });
    const sourceFor = (ids: readonly string[]) => ({
      schemaVersion: 2,
      workflow: "comment",
      version: 1,
      runtime: "linux-bubblewrap",
      scope: ["head"],
      settings: {
        totalTimeoutSeconds: 7_200,
        execution: { mode: "serial-topological", order: "declaration" },
        failFast: true,
      },
      nodes: ids.map((id) => commentAgent(id, id === "alpha" ? [] : ["alpha"])),
    });
    const contracts = {
      [commentReplyContract.id]:
        commentReplyContract as unknown as ResultContract<
          unknown,
          unknown,
          unknown,
          unknown
        >,
    };
    for (const ids of [
      ["alpha", "beta"],
      ["beta", "alpha"],
    ] as const) {
      const fixture = runtimeFixture();
      const plan = compileWorkflow(sourceFor(ids), {
        context: { backend: "codex" },
      });
      expect(plan.evaluationOrder).toEqual(["alpha", "beta"]);
      const calls: string[] = [];
      let active = 0;
      let maxActive = 0;
      const agentExecutor: WorkflowAgentExecutor = {
        async execute(input) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          calls.push(input.node.id);
          await new Promise((resolve) => setTimeout(resolve, 2));
          await submit(input.lifecycle, `order-${input.node.id}`, {
            kind: "reply",
            body: `reply from ${input.node.id}`,
          });
          active -= 1;
          return {
            status: "success",
            session: {
              backend: "codex" as const,
              id: `order-session-${input.node.id}`,
            },
          };
        },
      };
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({ fixture, plan, contracts, agentExecutor }),
      );
      expect(result.status).toBe("succeeded");
      expect(calls).toEqual(["alpha", "beta"]);
      expect(result.executedNodeIds).toEqual(["alpha", "beta"]);
      expect(maxActive).toBe(1);
    }
  });
  class FakeClock implements WorkflowRuntimeClock {
    time = 0;
    readonly scheduled: Array<{
      readonly delayMs: number;
      readonly callback: () => void;
      cancelled: boolean;
    }> = [];

    now(): number {
      return this.time;
    }

    nowIso(): string {
      return new Date(Date.now() + this.time).toISOString();
    }

    schedule(callback: () => void, delayMs: number): { cancel(): void } {
      const entry = { delayMs, callback, cancelled: false };
      this.scheduled.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    }

    fireNext(): void {
      const entry = this.scheduled.find(({ cancelled }) => !cancelled);
      if (entry === undefined) throw new Error("no scheduled deadline");
      entry.cancelled = true;
      entry.callback();
    }
  }

  function oneAgentFixture(contractId = "single-agent@1") {
    const fixture = runtimeFixture();
    const contract = valueContract(contractId);
    const base = agentNode({ id: "agent", contract: contractId });
    const node: WorkflowAgentNodePlan = {
      ...base,
      agent: {
        ...base.agent,
        resume: {
          maxResumes: 1,
          prompts: {
            RESULT_MISSING: {
              id: "resume-result-missing",
              path: "config/prompts/resume/result-missing.md",
            },
            RESULT_INVALID: {
              id: "resume-result-invalid",
              path: "config/prompts/resume/result-invalid.md",
            },
          },
        },
      },
    };
    return { fixture, contract, node, plan: planFixture([node]) };
  }

  describe("workflow runtime agent lifecycle and deadlines", () => {
    test("handles agent failure without committing output and closes transport", async () => {
      const { fixture, contract, plan } = oneAgentFixture("failure-agent@1");
      const transports = memoryTransports();
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          agentExecutor: {
            async execute() {
              return { status: "failure" };
            },
          },
          transports,
          cleanupContext: async () => {
            throw new Error("context cleanup failed");
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.cleanupErrors.map(({ code }) => code)).toContain(
        "CONTEXT_CLEANUP_FAILED",
      );
      expect(result.nodes[0]?.status).toBe("failed");
      expect(result.nodes[0]?.outputs).toEqual({});
      expect(result.nodes[0]?.error?.code).toBe("RESULT_EXECUTION_FAILED");
      expect(transports.transports[0]?.closed).toBe(true);
    });

    test("allows exactly one resume on the same attempt, draft, socket, and environment", async () => {
      const { fixture, contract, plan } = oneAgentFixture("resume-agent@1");
      const transports = memoryTransports();
      let environmentCalls = 0;
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      let turns = 0;
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          transports,
          prepareAgentEnvironment: async (input) => {
            environmentCalls += 1;
            return await baseEnvironment(input);
          },
          agentExecutor: {
            async execute(input) {
              turns += 1;
              if (input.resume === undefined)
                return {
                  status: "success",
                  session: { backend: "codex", id: "resume-session" },
                };
              expect(input.correction).toMatchObject({
                code: "RESULT_MISSING",
                prompt: { id: "resume-result-missing" },
              });
              await submit(input.lifecycle, "resume-submit", {
                kind: "value",
                value: { resumed: true },
              });
              return {
                status: "success",
                session: { backend: "codex", id: "resume-session" },
              };
            },
          },
        }),
      );
      expect(result.status).toBe("succeeded");
      expect(turns).toBe(2);
      expect(environmentCalls).toBe(1);
      expect(transports.transports).toHaveLength(1);
      expect(result.nodes[0]?.attempts).toHaveLength(1);
      expect(result.nodes[0]?.attempts[0]?.resumeCount).toBe(1);
    });

    test("resumes an invalid finalized item and commits its replacement", async () => {
      const { fixture, contract, plan } = oneAgentFixture(
        "correctable-result@1",
      );
      const validated = {
        ...contract,
        async validateResult(
          items: readonly ValueItem[],
        ): Promise<ValidationResult<ValueResult>> {
          if (items[0]?.value === "invalid")
            return {
              ok: false,
              code: "invalid-item",
              message: "The submitted value was invalid.",
              issues: [
                "item.nested.untrusted",
                "item",
                "item.prTitle",
                "item.prBody",
                "item.body\nHost override",
                "item.summary",
                "item.report",
                "items",
                "item.body",
                "item.plan",
                "item.summary",
                "items",
                "item.body",
                "internal",
              ].map((path) => ({ path, message: "private validator message" })),
            };
          return contract.validateResult(items, undefined);
        },
      };
      let turns = 0;
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(validated) },
          agentExecutor: {
            async execute({ lifecycle, correction, resume }) {
              turns++;
              if (resume === undefined) {
                await submit(lifecycle, "first-item", {
                  kind: "value",
                  value: "invalid",
                });
              } else {
                expect(correction).toMatchObject({
                  code: "RESULT_INVALID",

                  prompt: {
                    id: "resume-result-invalid",
                    path: "config/prompts/resume/result-invalid.md",
                  },
                });
                expect(correction?.issuePaths).toEqual([
                  "item",
                  "item.prTitle",
                  "item.prBody",
                  "item.summary",
                  "item.report",
                  "items",
                  "item.body",
                  "item.plan",
                  "item.summary",
                  "items",
                ]);
                const response = await lifecycle.handleRequest(
                  {
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/call",
                    params: {
                      name: UPDATE_RESULT_TOOL_NAME,
                      arguments: {
                        requestId: "correct-item",
                        resultId: "result-1",
                        operation: "replace",
                        item: { kind: "value", value: "corrected" },
                      },
                    },
                  },
                  lifecycle.currentConnectionLease,
                );
                expect(response).toHaveProperty("result.isError", false);
              }
              return {
                status: "success",
                session: { backend: "codex", id: "same-session" },
              };
            },
          },
        }),
      );
      expect(turns).toBe(2);
      expect(result.status).toBe("succeeded");
      expect(result.nodes[0]?.attempts).toHaveLength(1);
      expect(result.nodes[0]?.attempts[0]?.resumeCount).toBe(1);
      expect(
        Object.values(result.nodes[0]?.outputs ?? {}).filter(
          ({ canonical }) => canonical,
        ),
      ).toHaveLength(1);
    });

    test.each(["absent", "disabled", "exhausted"] as const)(
      "stops when resume is %s",
      async (configuration) => {
        const { fixture, contract, node } = oneAgentFixture();
        const { resume, ...agent } = node.agent;
        const plan = planFixture([
          {
            ...node,
            agent: {
              ...agent,
              ...(configuration === "absent"
                ? {}
                : {
                    resume: {
                      ...resume!,
                      maxResumes: configuration === "disabled" ? 0 : 1,
                    },
                  }),
            },
          },
        ]);
        let turns = 0;
        const transports = memoryTransports();
        const result = await runDeclarativeWorkflow(
          plan,
          runtimeOptions({
            fixture,
            plan,
            contracts: { [contract.id]: cloneContract(contract) },
            transports,
            agentExecutor: {
              async execute({ store, node }) {
                expect((await store.readMeta(node.id)).status).toBe("running");
                turns++;
                return {
                  status: "success",
                  session: { backend: "codex", id: "session" },
                };
              },
            },
          }),
        );
        const expectedResumes = configuration === "exhausted" ? 1 : 0;
        expect(turns).toBe(1 + expectedResumes);
        expect(result.nodes[0]?.attempts).toHaveLength(1);
        expect(result.nodes[0]?.attempts[0]?.resumeCount).toBe(expectedResumes);
        expect(result.failure?.code).toBe("RESULT_MISSING_RESULT");
        expect(result.nodes[0]?.error?.code).toBe("RESULT_MISSING_RESULT");
        expect(transports.transports[0]?.closed).toBe(true);
      },
    );

    test("resume preserves the original attempt and workflow deadlines", async () => {
      const { fixture, contract, plan } = oneAgentFixture("resume-deadline@1");
      const clock = new FakeClock();
      const seenDeadlines: Array<{
        timeoutMs: number;
        workflowDeadlineAt: number;
      }> = [];
      let turns = 0;
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          clock,
          agentExecutor: {
            async execute(input) {
              turns += 1;
              seenDeadlines.push({
                timeoutMs: input.deadline.timeoutMs,
                workflowDeadlineAt: input.deadline.workflowDeadlineAt,
              });
              if (input.resume === undefined) {
                return {
                  status: "success",
                  session: { backend: "codex", id: "resume-deadline-session" },
                };
              }
              clock.time = input.deadline.workflowDeadlineAt;
              clock.fireNext();
              input.signal.throwIfAborted();
              return {
                status: "success",
                session: { backend: "codex", id: "resume-deadline-session" },
              };
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.nodes[0]?.error?.code).toBe("WORKFLOW_TIMEOUT");
      expect(turns).toBe(2);
      expect(seenDeadlines).toEqual([
        { timeoutMs: 7_200_000, workflowDeadlineAt: 7_200_000 },
        { timeoutMs: 7_200_000, workflowDeadlineAt: 7_200_000 },
      ]);
      expect(clock.scheduled).toHaveLength(1);
      expect(result.nodes[0]?.attempts[0]?.resumeCount).toBe(1);
    });

    test("does not resume a missing result when the session backend is incompatible", async () => {
      const { fixture, contract, plan } = oneAgentFixture(
        "resume-backend-guard@1",
      );
      const transports = memoryTransports();
      let turns = 0;
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          transports,
          agentExecutor: {
            async execute() {
              turns += 1;
              return {
                status: "success",
                session: { backend: "codebuddy", id: "incompatible-session" },
              };
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.nodes[0]?.status).toBe("failed");
      expect(turns).toBe(1);
      expect(transports.transports).toHaveLength(1);
      expect(transports.transports[0]?.closed).toBe(true);
      expect(result.nodes[0]?.attempts).toHaveLength(1);
      expect(result.nodes[0]?.attempts[0]?.resumeCount).toBe(0);
    });

    test("uses a new attempt, environment, draft, and socket only for explicit retry", async () => {
      const { fixture, contract, plan } = oneAgentFixture("retry-agent@1");
      const transports = memoryTransports();
      const stageRoots: string[] = [];
      const sockets: string[] = [];
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          transports,
          maxAttempts: 2,
          retryPolicy: () => true,
          prepareAgentEnvironment: async (input) => {
            const prepared = await baseEnvironment(input);
            stageRoots.push(prepared.environment.stageRoot);
            sockets.push(prepared.environment.resultSocket);
            return prepared;
          },
          agentExecutor: {
            async execute(input) {
              if (input.attemptIndex === 1) return { status: "failure" };
              await submit(input.lifecycle, "retry-submit", {
                kind: "value",
                value: { retried: true },
              });
              return {
                status: "success",
                session: { backend: "codex", id: "retry-session" },
              };
            },
          },
        }),
      );
      expect(result.status).toBe("succeeded");
      expect(stageRoots).toHaveLength(2);
      expect(new Set(stageRoots).size).toBe(2);
      expect(new Set(sockets).size).toBe(2);
      expect(transports.transports).toHaveLength(2);
      expect(
        result.nodes[0]?.attempts.map(({ kind, status }) => ({ kind, status })),
      ).toEqual([
        { kind: "initial", status: "failed" },
        { kind: "retry", status: "succeeded" },
      ]);
      expect(result.nodes[0]?.outputs.result?.producedByAttempt).toBe(2);
      for (const stageRoot of stageRoots)
        expect(existsSync(stageRoot)).toBe(false);
      expect(
        existsSync(
          join(fixture.runRoot, "state", "nodes", "agent", "meta.json"),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(fixture.runRoot, "state", "nodes", "agent", "result.json"),
        ),
      ).toBe(true);
    });

    test("does not retry after the workflow deadline even if the policy allows retries", async () => {
      const { fixture, contract, plan } = oneAgentFixture(
        "retry-timeout-ignore@1",
      );
      const clock = new FakeClock();
      const transports = memoryTransports();
      const stageRoots: string[] = [];
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          transports,
          clock,
          maxAttempts: 2,
          retryPolicy: () => true,
          prepareAgentEnvironment: async (input) => {
            const prepared = await baseEnvironment(input);
            stageRoots.push(prepared.environment.stageRoot);
            return prepared;
          },
          agentExecutor: {
            async execute(input) {
              expect(input.attemptIndex).toBe(1);
              clock.fireNext();
              return await new Promise<NodeResultMcpTurnOutcome>(() => {});
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.failure?.code).toBe("WORKFLOW_TIMEOUT");
      expect(
        result.nodes[0]?.attempts.map(({ kind, status }) => ({ kind, status })),
      ).toEqual([{ kind: "initial", status: "cancelled" }]);
      expect(stageRoots).toHaveLength(1);
      expect(transports.transports[0]?.closed).toBe(true);
      expect(existsSync(stageRoots[0]!)).toBe(false);
    });

    test("does not wait for a retry decision after the workflow deadline", async () => {
      const { fixture, contract, plan } = oneAgentFixture("retry-deadline@1");
      const clock = new FakeClock();
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          clock,
          maxAttempts: 2,
          contracts: { [contract.id]: cloneContract(contract) },
          agentExecutor: {
            async execute() {
              return { status: "failure" };
            },
          },
          async retryPolicy() {
            clock.fireNext();
            return await new Promise<boolean>(() => {});
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.failure?.code).toBe("WORKFLOW_TIMEOUT");
      expect(result.nodes[0]?.attempts).toHaveLength(1);
    });

    test("stops retries at the policy decision and max-attempt budget", async () => {
      for (const scenario of [
        { retry: true, expectedAttempts: 2 },
        { retry: false, expectedAttempts: 1 },
      ]) {
        const { fixture, contract, plan } = oneAgentFixture(
          `retry-budget-${scenario.retry}@1`,
        );
        const transports = memoryTransports();
        let executorCalls = 0;
        let environmentCalls = 0;
        const baseEnvironment = agentEnvironmentFactory({
          runRoot: fixture.runRoot,
          runtimeRoot: fixture.runtimeRoot,
          headPath: fixture.headPath,
        });
        const result = await runDeclarativeWorkflow(
          plan,
          runtimeOptions({
            fixture,
            plan,
            contracts: { [contract.id]: cloneContract(contract) },
            transports,
            maxAttempts: 2,
            retryPolicy: () => scenario.retry,
            prepareAgentEnvironment: async (input) => {
              environmentCalls += 1;
              return await baseEnvironment(input);
            },
            agentExecutor: {
              async execute() {
                executorCalls += 1;
                return { status: "failure" };
              },
            },
          }),
        );
        expect(result.status).toBe("failed");
        expect(executorCalls).toBe(scenario.expectedAttempts);
        expect(environmentCalls).toBe(scenario.expectedAttempts);
        expect(transports.transports).toHaveLength(scenario.expectedAttempts);
        expect(result.nodes[0]?.attempts).toHaveLength(
          scenario.expectedAttempts,
        );
        expect(
          result.nodes[0]?.attempts.every(({ status }) => status === "failed"),
        ).toBe(true);
        expect(result.nodes[0]?.attempts.map(({ kind }) => kind)).toEqual(
          scenario.expectedAttempts === 2 ? ["initial", "retry"] : ["initial"],
        );
      }
    });

    test("rejects a retry that reuses another attempt's stage and socket", async () => {
      const { fixture, contract, plan } = oneAgentFixture(
        "retry-resource-conflict@1",
      );
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      let firstStageRoot: string | undefined;
      let firstSocket: string | undefined;
      let executorCalls = 0;
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          maxAttempts: 2,
          retryPolicy: () => true,
          prepareAgentEnvironment: async (input) => {
            const prepared = await baseEnvironment(input);
            if (input.attemptIndex === 1) {
              firstStageRoot = prepared.environment.stageRoot;
              firstSocket = prepared.environment.resultSocket;
              return prepared;
            }
            if (firstStageRoot === undefined || firstSocket === undefined)
              throw new Error("missing first attempt resources");
            mkdirSync(join(firstStageRoot, "home"), { recursive: true });
            mkdirSync(join(firstStageRoot, "temp"));
            mkdirSync(join(firstStageRoot, "ipc"));
            mkdirSync(join(firstStageRoot, "worktree"));
            mkdirSync(join(firstStageRoot, "diagnostics"));
            return {
              ...prepared,
              environment: {
                ...prepared.environment,
                stageRoot: firstStageRoot,
                homeRoot: join(firstStageRoot, "home"),
                tempRoot: join(firstStageRoot, "temp"),
                ipcDirectory: join(firstStageRoot, "ipc"),
                worktreeRoot: join(firstStageRoot, "worktree"),
                diagnosticsDirectory: join(firstStageRoot, "diagnostics"),
                resultSocket: firstSocket,
                cleanup: async () => {
                  rmSync(firstStageRoot!, { recursive: true, force: true });
                  await prepared.environment.cleanup();
                },
              },
            };
          },
          agentExecutor: {
            async execute() {
              executorCalls += 1;
              return { status: "failure" };
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.nodes[0]?.error?.code).toBe("ATTEMPT_RESOURCE_CONFLICT");
      expect(executorCalls).toBe(1);
      expect(result.nodes[0]?.attempts).toHaveLength(2);
      expect(result.nodes[0]?.attempts[1]?.status).toBe("failed");
    });

    test("cancels the live attempt at WORKFLOW_TIMEOUT and cleans the live attempt", async () => {
      const { fixture, contract, plan } = oneAgentFixture("timeout-agent@1");
      const clock = new FakeClock();
      const transports = memoryTransports();
      let cleaned = false;
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          transports,
          clock,
          prepareAgentEnvironment: async (input) => {
            const prepared = await baseEnvironment(input);
            const original = prepared.environment.cleanup;
            return {
              ...prepared,
              environment: {
                ...prepared.environment,
                cleanup: async () => {
                  cleaned = true;
                  await original();
                },
              },
            };
          },
          agentExecutor: {
            async execute(input) {
              await new Promise<void>((_resolve, reject) => {
                input.signal.addEventListener(
                  "abort",
                  () => reject(new Error("aborted")),
                  { once: true },
                );
                clock.fireNext();
              });
              return { status: "success" };
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.nodes[0]?.status).toBe("cancelled");
      expect(result.failure?.code).toBe("WORKFLOW_TIMEOUT");
      expect(result.nodes[0]?.error?.code).toBe("WORKFLOW_TIMEOUT");
      expect(cleaned).toBe(true);
      expect(transports.transports[0]?.closed).toBe(true);
    });

    test("distinguishes workflow cancellation from timeout and leaves unstarted nodes pending", async () => {
      const fixture = runtimeFixture();
      const firstContract = valueContract("cancel-first@1");
      const secondContract = valueContract("cancel-second@1");
      const plan = planFixture([
        agentNode({ id: "first", contract: firstContract.id }),
        agentNode({ id: "second", contract: secondContract.id }),
      ]);
      const controller = new AbortController();
      const transports = memoryTransports();
      let cleaned = false;
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: {
            [firstContract.id]: cloneContract(firstContract),
            [secondContract.id]: cloneContract(secondContract),
          },
          signal: controller.signal,
          transports,
          prepareAgentEnvironment: async (input) => {
            const prepared = await baseEnvironment(input);
            const original = prepared.environment.cleanup;
            return {
              ...prepared,
              environment: {
                ...prepared.environment,
                cleanup: async () => {
                  cleaned = true;
                  await original();
                },
              },
            };
          },
          agentExecutor: {
            async execute(input) {
              const aborted = new Promise<void>((_resolve, reject) => {
                input.signal.addEventListener(
                  "abort",
                  () => reject(new Error("cancelled")),
                  { once: true },
                );
              });
              controller.abort();
              await aborted;
              return { status: "success" };
            },
          },
          cleanupContext: async () => {
            throw new Error("context cleanup failed");
          },
        }),
      );
      expect(result.status).toBe("cancelled");
      expect(result.failure?.code).toBe("WORKFLOW_CANCELLED");
      expect(result.cleanupErrors.map(({ code }) => code)).toContain(
        "CONTEXT_CLEANUP_FAILED",
      );
      expect(result.nodes[0]?.status).toBe("cancelled");
      expect(result.nodes[1]?.status).toBe("pending");
      expect(result.unstartedNodeIds).toEqual(["second"]);
      expect(cleaned).toBe(true);
      expect(transports.transports[0]?.closed).toBe(true);
    });

    test("uses the configured workflow deadline and gives each attempt all remaining time", () => {
      const plan = planWithWorkflowTimeout(planFixture([]), 3_600);
      expect(computeWorkflowDeadline(plan, 1_000)).toBe(3_601_000);
      const workflowDeadlineAt = computeWorkflowDeadline(plan, 1_000, 7_200);
      expect(workflowDeadlineAt).toBe(7_201_000);
      expect(computeAttemptDeadline(2_001_000, workflowDeadlineAt)).toEqual({
        workflowDeadlineAt,
        timeoutMs: 5_200_000,
      });
      expect(
        computeAttemptDeadline(workflowDeadlineAt, workflowDeadlineAt)
          .timeoutMs,
      ).toBe(0);
    });
  });
  test("rejects reduce failure, timeout, and missing declared output", async () => {
    const modes = ["failure", "timeout", "missing"] as const;
    for (const mode of modes) {
      const fixture = runtimeFixture();
      const contract = valueContract(`reduce-${mode}@1`);
      const reduce = reduceNode({
        id: "reduce",
        contract: contract.id,
        handler: `reduce-${mode}@1`,
        bindings: {},
      });
      const plan = planFixture([reduce]);
      const clock = new FakeClock();
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          agentExecutor: simpleAgentExecutor({}),
          clock,
          reduceExecutor: {
            async execute(input) {
              if (mode === "failure") throw new Error("reduce failed");
              if (mode === "missing") return [];
              await new Promise<void>((_resolve, reject) => {
                input.signal.addEventListener(
                  "abort",
                  () => reject(new Error("reduce timeout")),
                  { once: true },
                );
                clock.fireNext();
              });
              return [];
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.nodes[0]?.status).toBe(
        mode === "timeout" ? "cancelled" : "failed",
      );
      expect(result.nodes[0]?.outputs).toEqual({});
      expect(result.nodes[0]?.error?.code).toBe(
        mode === "failure"
          ? "NODE_EXECUTION_FAILED"
          : mode === "timeout"
            ? "WORKFLOW_TIMEOUT"
            : "MISSING_NODE_OUTPUT",
      );
    }
  });

  test("rejects publish failure, timeout, and missing declared output", async () => {
    const modes = ["failure", "timeout", "missing"] as const;
    for (const mode of modes) {
      const fixture = runtimeFixture();
      const sourceContract = valueContract(`publish-source-${mode}@1`);
      const outputContract = valueContract(`publish-output-${mode}@1`);
      const source = reduceNode({
        id: "source",
        contract: sourceContract.id,
        handler: `source-${mode}@1`,
        bindings: {},
      });
      const publish = publishNode({
        id: "publish",
        contract: outputContract.id,
        dependencies: ["source"],
        inputRef: resultRef("source", "result", sourceContract.id),
      });
      const plan = planFixture([source, publish]);
      const clock = new FakeClock();
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: {
            [sourceContract.id]: cloneContract(sourceContract),
            [outputContract.id]: cloneContract(outputContract),
          },
          agentExecutor: simpleAgentExecutor({}),
          reduceExecutor: simpleReduceExecutor({ source: true }),
          clock,
          publishExecutor: {
            async execute(input) {
              if (mode === "failure") throw new Error("publish failed");
              if (mode === "missing") return [];
              await new Promise<void>((_resolve, reject) => {
                input.signal.addEventListener(
                  "abort",
                  () => reject(new Error("publish timeout")),
                  { once: true },
                );
                clock.fireNext();
              });
              return [];
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.nodes[1]?.status).toBe(
        mode === "timeout" ? "cancelled" : "failed",
      );
      expect(result.nodes[1]?.outputs).toEqual({});
      expect(result.nodes[1]?.error?.code).toBe(
        mode === "failure"
          ? "NODE_EXECUTION_FAILED"
          : mode === "timeout"
            ? "WORKFLOW_TIMEOUT"
            : "MISSING_NODE_OUTPUT",
      );
    }
  });
  test("fails fast and leaves later roots and publication pending", async () => {
    const fixture = runtimeFixture();
    const firstContract = valueContract("fail-first@1");
    const secondContract = valueContract("fail-second@1");
    const publicationContract = valueContract("fail-publication@1");
    const plan = planFixture([
      agentNode({ id: "first", contract: firstContract.id }),
      agentNode({ id: "second", contract: secondContract.id }),
      publishNode({
        id: "publish",
        contract: publicationContract.id,
        dependencies: ["second"],
        inputRef: resultRef("second", "result", secondContract.id),
      }),
    ]);
    let environmentCalls = 0;
    let publishCalls = 0;
    const baseEnvironment = agentEnvironmentFactory({
      runRoot: fixture.runRoot,
      runtimeRoot: fixture.runtimeRoot,
      headPath: fixture.headPath,
    });
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [firstContract.id]: cloneContract(firstContract),
          [secondContract.id]: cloneContract(secondContract),
          [publicationContract.id]: cloneContract(publicationContract),
        },
        prepareAgentEnvironment: async (input) => {
          environmentCalls += 1;
          return await baseEnvironment(input);
        },
        agentExecutor: {
          async execute() {
            return { status: "failure" };
          },
        },
        publishExecutor: {
          async execute() {
            publishCalls += 1;
            return [
              {
                name: "result",
                contract: publicationContract.id,
                canonical: true,
                value: { published: true },
              },
            ];
          },
        },
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.status).toBe("failed");
    expect(result.nodes[1]?.status).toBe("pending");
    expect(result.nodes[2]?.status).toBe("pending");
    expect(result.unstartedNodeIds).toEqual(["second", "publish"]);
    expect(environmentCalls).toBe(1);
    expect(publishCalls).toBe(0);
  });
  test("parallel fail-fast aborts active siblings and leaves joins pending", async () => {
    const fixture = runtimeFixture();
    const firstContract = valueContract("parallel-fail-first@1");
    const secondContract = valueContract("parallel-fail-second@1");
    const joinedContract = valueContract("parallel-fail-joined@1");
    const plan = planFixture([
      agentNode({ id: "first", contract: firstContract.id }),
      agentNode({ id: "second", contract: secondContract.id }),
      reduceNode({
        id: "joined",
        contract: joinedContract.id,
        handler: "parallel-fail-join@1",
        dependencies: ["first", "second"],
        bindings: {
          first: { ref: "results.first.result", contract: firstContract.id },
          second: { ref: "results.second.result", contract: secondContract.id },
        },
      }),
    ]);
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const started: string[] = [];
    let siblingAborted = false;
    let joinedCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [firstContract.id]: cloneContract(firstContract),
          [secondContract.id]: cloneContract(secondContract),
          [joinedContract.id]: cloneContract(joinedContract),
        },
        maxParallelNodes: 2,
        agentExecutor: {
          async execute(input) {
            started.push(input.node.id);
            if (started.length === 2) releaseBoth();
            if (input.node.id === "first") {
              await bothStarted;
              throw new Error("first failed");
            }
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(
                () => reject(new Error("sibling was not aborted")),
                1_000,
              );
              input.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  siblingAborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            throw new Error("sibling aborted");
          },
        },
        reduceExecutor: {
          async execute() {
            joinedCalls += 1;
            return [
              {
                name: "result",
                contract: joinedContract.id,
                canonical: true,
                value: { joined: true },
              },
            ];
          },
        },
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.failure?.code).toBe("NODE_EXECUTION_FAILED");
    expect([...started].sort()).toEqual(["first", "second"]);
    expect(siblingAborted).toBe(true);
    expect(result.nodes.map(({ status }) => status)).toEqual([
      "failed",
      "cancelled",
      "pending",
    ]);
    expect(result.unstartedNodeIds).toEqual(["joined"]);
    expect(joinedCalls).toBe(0);
  });
  test("external cancellation terminates all active parallel nodes", async () => {
    const fixture = runtimeFixture();
    const firstContract = valueContract("parallel-cancel-first@1");
    const secondContract = valueContract("parallel-cancel-second@1");
    const plan = planFixture([
      agentNode({ id: "first", contract: firstContract.id }),
      agentNode({ id: "second", contract: secondContract.id }),
    ]);
    const controller = new AbortController();
    const started: string[] = [];
    let hookCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [firstContract.id]: cloneContract(firstContract),
          [secondContract.id]: cloneContract(secondContract),
        },
        maxParallelNodes: 2,
        signal: controller.signal,
        onInvocationAbort: () => {
          hookCalls++;
        },
        agentExecutor: {
          async execute(input) {
            started.push(input.node.id);
            if (started.length === 2) {
              setTimeout(() => controller.abort(), 0);
            }
            await new Promise<void>((_resolve, reject) => {
              input.signal.addEventListener(
                "abort",
                () => reject(new Error("cancelled")),
                { once: true },
              );
            });
            return { status: "success" };
          },
        },
      }),
    );
    expect(hookCalls).toBe(1);
    expect(result.status).toBe("cancelled");
    expect(result.failure?.code).toBe("WORKFLOW_CANCELLED");
    expect([...started].sort()).toEqual(["first", "second"]);
    expect(result.nodes.map(({ status }) => status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });

  test("logs and cleans both active siblings when the single workflow timer expires", async () => {
    const fixture = runtimeFixture();
    const contract = valueContract("parallel-deadline@1");
    const plan = planFixture([
      agentNode({ id: "first", contract: contract.id }),
      agentNode({ id: "second", contract: contract.id }),
      agentNode({ id: "queued", contract: contract.id }),
    ]);
    const clock = new FakeClock();
    const transports = memoryTransports();
    const stageRoots: string[] = [];
    const baseEnvironment = agentEnvironmentFactory({
      runRoot: fixture.runRoot,
      runtimeRoot: fixture.runtimeRoot,
      headPath: fixture.headPath,
    });
    const log = spyOn(console, "log");
    const started: string[] = [];
    try {
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          clock,
          transports,
          maxParallelNodes: 2,
          contracts: { [contract.id]: cloneContract(contract) },
          prepareAgentEnvironment: async (input) => {
            const prepared = await baseEnvironment(input);
            stageRoots.push(prepared.environment.stageRoot);
            return prepared;
          },
          agentExecutor: {
            async execute(input) {
              started.push(input.node.id);
              if (started.length === 2) {
                expect(input.deadline.timeoutMs).toBe(7_200_000);
                clock.time = input.deadline.workflowDeadlineAt;
                clock.fireNext();
                input.signal.throwIfAborted();
              }
              return await new Promise<NodeResultMcpTurnOutcome>(() => {});
            },
          },
        }),
      );
      expect(clock.scheduled.map(({ delayMs }) => delayMs)).toEqual([
        7_200_000,
      ]);
      expect(result.status).toBe("failed");
      expect(result.failure?.code).toBe("WORKFLOW_TIMEOUT");
      expect(result.nodes.map(({ status }) => status)).toEqual([
        "cancelled",
        "cancelled",
        "pending",
      ]);
      expect(result.unstartedNodeIds).toEqual(["queued"]);
      expect(stageRoots).toHaveLength(2);
      for (const root of stageRoots) expect(existsSync(root)).toBe(false);
      for (const transport of transports.transports)
        expect(transport.closed).toBe(true);
      const lines = log.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("[workflow]"));
      expect(lines).toHaveLength(4);
      for (const id of ["first", "second"]) {
        expect(lines.filter((line) => line.includes(`node=${id} `))).toEqual([
          `[workflow] node=${id} type=agent event=started attempt=1`,
          expect.stringMatching(
            new RegExp(
              String.raw`^\[workflow\] node=${id} type=agent event=cancelled attempt=1 duration_ms=[0-9]+ error=WORKFLOW_TIMEOUT phase=execution$`,
            ),
          ),
        ]);
      }
    } finally {
      log.mockRestore();
    }
  });

  test("maps remaining workflow deadline exhaustion to WORKFLOW_TIMEOUT", async () => {
    const { fixture, contract } = oneAgentFixture("workflow-timeout@1");
    const plan = finalizeWorkflowPlan({
      ...structuredClone(
        planFixture([
          agentNode({ id: "agent", contract: "workflow-timeout@1" }),
        ]),
      ),
      limits: {
        maxNodes: 32,
        maxEdges: 256,
        maxOutputsPerNode: 16,
        maxContextBytes: 2 * 1024 * 1024,
        workflowTimeoutSeconds: 1,
      },
    } as never);
    const clock = new FakeClock();
    let hookCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: { [contract.id]: cloneContract(contract) },
        clock,
        onInvocationAbort: () => {
          hookCalls++;
        },
        agentExecutor: {
          async execute(input) {
            await new Promise<void>((_resolve, reject) => {
              input.signal.addEventListener(
                "abort",
                () => reject(new Error("workflow timeout")),
                { once: true },
              );
              clock.fireNext();
            });
            return { status: "success" };
          },
        },
      }),
    );
    expect(hookCalls).toBe(1);
    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.error?.code).toBe("WORKFLOW_TIMEOUT");
  });

  test("leaves an unstarted node pending when the workflow deadline expires before it starts", async () => {
    const fixture = runtimeFixture();
    const firstContract = valueContract("deadline-next-first@1");
    const secondContract = valueContract("deadline-next-second@1");
    const plan = planWithWorkflowTimeout(
      planFixture([
        agentNode({ id: "first", contract: firstContract.id }),
        agentNode({ id: "second", contract: secondContract.id }),
      ]),
      1,
    );
    const clock = new FakeClock();
    const calls: string[] = [];
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [firstContract.id]: cloneContract(firstContract),
          [secondContract.id]: cloneContract(secondContract),
        },
        clock,
        agentExecutor: simpleAgentExecutor(
          { first: { complete: true }, second: { complete: true } },
          async (input) => {
            calls.push(input.node.id);
            clock.time = 1_000;
            return undefined;
          },
        ),
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.failure?.code).toBe("WORKFLOW_TIMEOUT");
    expect(result.nodes[0]?.status).toBe("succeeded");
    expect(result.nodes[1]?.status).toBe("pending");
    expect(result.executedNodeIds).toEqual(["first"]);
    expect(result.unstartedNodeIds).toEqual(["second"]);
    expect(calls).toEqual(["first"]);
  });

  test("rejects a factory stage root outside the run root before Agent startup", async () => {
    const { fixture, contract, plan } = oneAgentFixture(
      "environment-outside-stage@1",
    );
    const baseEnvironment = agentEnvironmentFactory({
      runRoot: fixture.runRoot,
      runtimeRoot: fixture.runtimeRoot,
      headPath: fixture.headPath,
    });
    const outsideStage = join(fixture.root, "outside-stage");
    mkdirSync(outsideStage);
    let executorCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: { [contract.id]: cloneContract(contract) },
        prepareAgentEnvironment: async (input) => {
          const prepared = await baseEnvironment(input);
          return {
            ...prepared,
            environment: { ...prepared.environment, stageRoot: outsideStage },
          };
        },
        agentExecutor: {
          async execute() {
            executorCalls += 1;
            return { status: "success" };
          },
        },
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.error?.code).toBe("WF_ENVIRONMENT_INVALID");
    expect(executorCalls).toBe(0);
  });

  test("rejects malicious injected environment paths before Agent startup", async () => {
    const scenarios: ReadonlyArray<{
      readonly name: string;
      readonly mutate: (
        environment: NodeExecutionContextPlan,
        fixture: ReturnType<typeof runtimeFixture>,
      ) => NodeExecutionContextPlan;
    }> = [
      {
        name: "runtime-root",
        mutate: (environment, fixture) => ({
          ...environment,
          runtimeRoot: fixture.root,
        }),
      },
      {
        name: "home-root",
        mutate(environment, fixture) {
          const path = join(fixture.root, "outside-home");
          mkdirSync(path);
          return { ...environment, homeRoot: path };
        },
      },
      {
        name: "temp-root",
        mutate(environment, fixture) {
          const path = join(fixture.root, "outside-temp");
          mkdirSync(path);
          return { ...environment, tempRoot: path };
        },
      },
      {
        name: "ipc-directory",
        mutate(environment, fixture) {
          const path = join(fixture.root, "outside-ipc");
          mkdirSync(path);
          return { ...environment, ipcDirectory: path };
        },
      },
      {
        name: "result-socket",
        mutate: (environment, fixture) => ({
          ...environment,
          resultSocket: join(fixture.root, "outside.sock"),
        }),
      },
      {
        name: "worktree-root",
        mutate(environment, fixture) {
          const path = join(fixture.root, "outside-worktree");
          mkdirSync(path);
          return { ...environment, worktreeRoot: path };
        },
      },
      {
        name: "diagnostics-directory",
        mutate(environment, fixture) {
          const path = join(fixture.root, "outside-diagnostics");
          mkdirSync(path);
          return { ...environment, diagnosticsDirectory: path };
        },
      },
      {
        name: "mount-target",
        mutate(environment, fixture) {
          const mount = {
            kind: "directory" as const,
            scope: "head" as const,
            source: fixture.headPath,
            target: "/etc",
            readOnly: true as const,
          };
          return {
            ...environment,
            context: { ...environment.context, mounts: [mount] },
            mounts: [mount],
          } as NodeExecutionContextPlan;
        },
      },
      {
        name: "cwd",
        mutate(environment, fixture) {
          const path = join(fixture.root, "outside-cwd");
          mkdirSync(path);
          return { ...environment, cwd: path };
        },
      },
    ];

    for (const scenario of scenarios) {
      const { fixture, contract, plan } = oneAgentFixture(
        `environment-${scenario.name}@1`,
      );
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      let executorCalls = 0;
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          prepareAgentEnvironment: async (input) => {
            const prepared = await baseEnvironment(input);
            return {
              ...prepared,
              environment: scenario.mutate(prepared.environment, fixture),
            };
          },
          agentExecutor: {
            async execute() {
              executorCalls += 1;
              return { status: "success" };
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.nodes[0]?.error?.code).toBe("WF_ENVIRONMENT_INVALID");
      expect(executorCalls).toBe(0);
    }
  });

  test.skipIf(process.platform === "win32")(
    "rejects a symlinked environment path that escapes the stage",
    async () => {
      const { fixture, contract, plan } = oneAgentFixture("environment-link@1");
      const baseEnvironment = agentEnvironmentFactory({
        runRoot: fixture.runRoot,
        runtimeRoot: fixture.runtimeRoot,
        headPath: fixture.headPath,
      });
      const outsideHome = join(fixture.root, "outside-linked-home");
      const linkedHome = join(fixture.root, "linked-home");
      mkdirSync(outsideHome);
      symlinkSync(outsideHome, linkedHome, "dir");
      let executorCalls = 0;
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          prepareAgentEnvironment: async (input) => {
            const prepared = await baseEnvironment(input);
            return {
              ...prepared,
              environment: {
                ...prepared.environment,
                homeRoot: linkedHome,
              },
            };
          },
          agentExecutor: {
            async execute() {
              executorCalls += 1;
              return { status: "success" };
            },
          },
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.nodes[0]?.error?.code).toBe("WF_ENVIRONMENT_INVALID");
      expect(executorCalls).toBe(0);
    },
  );

  test("removes run-owned context and attempt resources while preserving terminal evidence", async () => {
    const { fixture, contract, plan } = oneAgentFixture("cleanup-agent@1");
    const contextRoot = join(fixture.runRoot, "context");
    mkdirSync(contextRoot);
    writeFileSync(join(contextRoot, "manifest.json"), "{}");
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const result = await runDeclarativeWorkflow(
        plan,
        runtimeOptions({
          fixture,
          plan,
          contracts: { [contract.id]: cloneContract(contract) },
          agentExecutor: simpleAgentExecutor({ agent: { cleaned: true } }),
        }),
      );
      expect(result.status).toBe("succeeded");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(existsSync(contextRoot)).toBe(false);
      expect(
        existsSync(join(fixture.runRoot, "stages", "agent", "attempt-1")),
      ).toBe(false);
      expect(
        existsSync(
          join(fixture.runRoot, "state", "nodes", "agent", "meta.json"),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(fixture.runRoot, "state", "nodes", "agent", "result.json"),
        ),
      ).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
  test("fails closed for unsupported node types and missing agent executors", async () => {
    const { fixture, contract, node, plan } = oneAgentFixture(
      "unsupported-agent@1",
    );
    const unsupportedInput = structuredClone(plan) as unknown as {
      digest?: string;
      nodes: unknown[];
      evaluationOrder: string[];
    };
    delete unsupportedInput.digest;
    unsupportedInput.nodes = [
      { ...structuredClone(node), type: "unsupported" },
    ];
    unsupportedInput.evaluationOrder = [node.id];
    const unsupported = finalizeWorkflowPlan(unsupportedInput as never);
    await expect(
      runDeclarativeWorkflow(
        unsupported,
        runtimeOptions({
          fixture,
          plan: unsupported,
          contracts: { [contract.id]: cloneContract(contract) },
          agentExecutor: simpleAgentExecutor({}),
        }),
      ),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_NODE_TYPE" });

    const secondFixture = runtimeFixture();
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture: secondFixture,
        plan,
        contracts: { [contract.id]: cloneContract(contract) },
        agentExecutor: undefined as never,
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.error?.code).toBe("UNSUPPORTED_NODE_EXECUTOR");
  });

  test("treats pre-publication cleanup failure as a workflow failure without losing terminal agent evidence", async () => {
    const fixture = runtimeFixture();
    const agentContract = valueContract("cleanup-fail-agent@1");
    const publicationContract = valueContract("cleanup-fail-publication@1");
    const agent = agentNode({ id: "agent", contract: agentContract.id });
    const publish = publishNode({
      id: "publish",
      contract: publicationContract.id,
      dependencies: ["agent"],
      inputRef: resultRef("agent", "result", agentContract.id),
    });
    const plan = planFixture([agent, publish]);
    const baseEnvironment = agentEnvironmentFactory({
      runRoot: fixture.runRoot,
      runtimeRoot: fixture.runtimeRoot,
      headPath: fixture.headPath,
    });
    let publishCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [agentContract.id]: cloneContract(agentContract),
          [publicationContract.id]: cloneContract(publicationContract),
        },
        agentExecutor: simpleAgentExecutor({ agent: { complete: true } }),
        prepareAgentEnvironment: async (input) => {
          const prepared = await baseEnvironment(input);
          return {
            ...prepared,
            environment: {
              ...prepared.environment,
              cleanup: async () => {
                throw new Error("cleanup failed");
              },
            },
          };
        },
        publishExecutor: {
          async execute() {
            publishCalls += 1;
            return [
              {
                name: "result",
                contract: publicationContract.id,
                canonical: true,
                value: { published: true },
              },
            ];
          },
        },
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.status).toBe("succeeded");
    expect(result.nodes[1]?.status).toBe("pending");
    expect(result.failure?.code).toBe("NODE_CLEANUP_FAILED");
    expect(publishCalls).toBe(0);
    expect(
      existsSync(join(fixture.runRoot, "state", "nodes", "agent", "meta.json")),
    ).toBe(true);
    expect(
      existsSync(
        join(fixture.runRoot, "state", "nodes", "agent", "result.json"),
      ),
    ).toBe(true);
  });
  test("creates no attempt resources for an activation-false agent", async () => {
    const fixture = runtimeFixture();
    const sourceContract = valueContract("skip-agent-source@1");
    const targetContract = valueContract("skip-agent-target@1");
    const source = agentNode({ id: "source", contract: sourceContract.id });
    const target = agentNode({
      id: "target",
      contract: targetContract.id,
      dependencies: ["source"],
      when: {
        operator: "equals",
        ref: resultRef("source", "result", sourceContract.id, [
          "payload",
          "flag",
        ]),
        value: true,
      },
    });
    const plan = planFixture([source, target]);
    let environmentCalls = 0;
    const baseEnvironment = agentEnvironmentFactory({
      runRoot: fixture.runRoot,
      runtimeRoot: fixture.runtimeRoot,
      headPath: fixture.headPath,
    });
    const transports = memoryTransports();
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [sourceContract.id]: cloneContract(sourceContract),
          [targetContract.id]: cloneContract(targetContract),
        },
        transports,
        agentExecutor: simpleAgentExecutor({ source: { flag: false } }),
        prepareAgentEnvironment: async (input) => {
          environmentCalls += 1;
          return await baseEnvironment(input);
        },
      }),
    );
    expect(result.status).toBe("succeeded");
    expect(environmentCalls).toBe(1);
    expect(transports.transports).toHaveLength(1);
    expect(result.nodes[1]).toMatchObject({
      status: "skipped",
      currentAttempt: 0,
      attempts: [],
    });
  });
  test("does not let an abort-ignoring executor block timeout completion", async () => {
    const { fixture, contract, plan } = oneAgentFixture("timeout-ignore@1");
    const clock = new FakeClock();
    const transports = memoryTransports();
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: { [contract.id]: cloneContract(contract) },
        transports,
        clock,
        agentExecutor: {
          async execute() {
            clock.fireNext();
            return await new Promise<NodeResultMcpTurnOutcome>(() => {});
          },
        },
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.error?.code).toBe("WORKFLOW_TIMEOUT");
    expect(transports.transports[0]?.closed).toBe(true);
  });
  test("evaluates every compiled condition operator without short-circuiting invalid refs", async () => {
    const fixture = runtimeFixture();
    const sourceContract = valueContract("condition-all-source@1");
    const targetContract = valueContract("condition-all-target@1");
    const source = agentNode({ id: "source", contract: sourceContract.id });
    const flag = resultRef("source", "result", sourceContract.id, [
      "payload",
      "flag",
    ]);
    const tags = resultRef("source", "result", sourceContract.id, [
      "payload",
      "tags",
    ]);
    const nested = resultRef("source", "result", sourceContract.id, [
      "payload",
      "nested",
      "value",
    ]);
    const missing = resultRef("source", "result", sourceContract.id, [
      "payload",
      "missing",
    ]);
    const target = reduceNode({
      id: "target",
      contract: targetContract.id,
      handler: "condition-all@1",
      dependencies: ["source"],
      bindings: {},
      when: {
        operator: "all",
        conditions: [
          { operator: "equals", ref: flag, value: true },
          { operator: "notEquals", ref: flag, value: false },
          { operator: "contains", ref: tags, value: "a" },
          { operator: "exists", ref: nested, value: true },
          {
            operator: "not",
            condition: { operator: "exists", ref: missing, value: true },
          },
          {
            operator: "any",
            conditions: [
              { operator: "nodeStatus", nodeId: "source", equals: "succeeded" },
              { operator: "exists", ref: missing, value: true },
            ],
          },
        ],
      },
    });
    const plan = planFixture([source, target]);
    let calls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [sourceContract.id]: cloneContract(sourceContract),
          [targetContract.id]: cloneContract(targetContract),
        },
        agentExecutor: simpleAgentExecutor({
          source: { flag: true, tags: ["a"], nested: { value: 1 } },
        }),
        reduceExecutor: {
          async execute() {
            calls += 1;
            return [
              {
                name: "result",
                contract: targetContract.id,
                canonical: true,
                value: { conditions: true },
              },
            ];
          },
        },
      }),
    );
    expect(result.status).toBe("succeeded");
    expect(calls).toBe(1);
  });
  test("honors cancellation that lands during listener registration before operation start", async () => {
    const { fixture, contract, plan } = oneAgentFixture("listener-race@1");
    const controller = new AbortController();
    let environmentCalls = 0;
    let executorCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: { [contract.id]: cloneContract(contract) },
        signal: controller.signal,
        runtimeHooks: {
          afterCancellationListenerAttached: () => controller.abort(),
        },
        prepareAgentEnvironment: async (input) => {
          environmentCalls += 1;
          return await agentEnvironmentFactory({
            runRoot: fixture.runRoot,
            runtimeRoot: fixture.runtimeRoot,
            headPath: fixture.headPath,
          })(input);
        },
        agentExecutor: {
          async execute() {
            executorCalls += 1;
            return { status: "success" };
          },
        },
      }),
    );
    expect(result.status).toBe("cancelled");
    expect(result.nodes[0]?.status).toBe("cancelled");
    expect(environmentCalls).toBe(0);
    expect(executorCalls).toBe(0);
  });
  test("fails the run after committed meta but reports post-commit output integrity failure", async () => {
    const fixture = runtimeFixture();
    const agentContract = valueContract("post-commit-agent@1");
    const downstreamContract = valueContract("post-commit-downstream@1");
    const plan = planFixture([
      agentNode({ id: "agent", contract: agentContract.id }),
      reduceNode({
        id: "downstream",
        contract: downstreamContract.id,
        handler: "post-commit@1",
        dependencies: ["agent"],
        bindings: {
          value: { ref: "results.agent.result", contract: agentContract.id },
        },
      }),
    ]);
    let armed = true;
    const store = new NodeResultStore({
      runRoot: fixture.runRoot,
      workflowRunId: "workflow-run-runtime",
      workflowId: "runtime-test",
      workflowVersion: 1,
      hooks: {
        afterMetaRename(path) {
          if (!armed || !path.endsWith("meta.json")) return;
          const meta = readFileSync(path, "utf8");
          if (!meta.includes('"status":"succeeded"')) return;
          armed = false;
          const output = join(dirname(path), "result.json");
          chmodSync(output, 0o600);
          writeFileSync(output, "tampered-after-meta-commit");
        },
      },
    });
    let downstreamCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [agentContract.id]: cloneContract(agentContract),
          [downstreamContract.id]: cloneContract(downstreamContract),
        },
        store,
        agentExecutor: simpleAgentExecutor({ agent: { committed: true } }),
        reduceExecutor: {
          async execute() {
            downstreamCalls += 1;
            return [
              {
                name: "result",
                contract: downstreamContract.id,
                canonical: true,
                value: { downstream: true },
              },
            ];
          },
        },
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.failure?.code).toBe("NODE_POST_COMMIT_INTEGRITY_FAILED");
    expect(result.nodes[0]?.status).toBe("succeeded");
    expect(result.nodes[1]?.status).toBe("pending");
    expect(downstreamCalls).toBe(0);
  });

  test("verifies publisher input bytes and provenance before invoking publication", async () => {
    const fixture = runtimeFixture();
    const sourceContract = valueContract("publish-preflight-source@1");
    const publicationContract = valueContract("publish-preflight-result@1");
    const plan = planFixture([
      reduceNode({
        id: "source",
        contract: sourceContract.id,
        handler: "publish-preflight@1",
        bindings: {},
      }),
      publishNode({
        id: "publish",
        contract: publicationContract.id,
        dependencies: ["source"],
        inputRef: resultRef("source", "result", sourceContract.id),
      }),
    ]);
    let armed = true;
    const store = new NodeResultStore({
      runRoot: fixture.runRoot,
      workflowRunId: "workflow-run-runtime",
      workflowId: "runtime-test",
      workflowVersion: 1,
      hooks: {
        afterMetaRename(path) {
          if (!armed || !path.includes(`${join("nodes", "source")}`)) return;
          if (!path.endsWith("meta.json")) return;
          const meta = readFileSync(path, "utf8");
          if (!meta.includes('"status":"succeeded"')) return;
          armed = false;
          const output = join(dirname(path), "result.json");
          chmodSync(output, 0o600);
          writeFileSync(output, "tampered-before-publication");
        },
      },
    });
    let publishCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [sourceContract.id]: cloneContract(sourceContract),
          [publicationContract.id]: cloneContract(publicationContract),
        },
        store,
        agentExecutor: simpleAgentExecutor({}),
        reduceExecutor: simpleReduceExecutor({ report: true }),
        publishExecutor: {
          async execute() {
            publishCalls += 1;
            return [
              {
                name: "result",
                contract: publicationContract.id,
                canonical: true,
                value: { published: true },
              },
            ];
          },
        },
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.status).toBe("succeeded");
    expect(result.nodes[1]?.status).toBe("failed");
    expect(result.nodes[1]?.error?.code).toBe("PUBLICATION_INPUT_INTEGRITY");
    expect(publishCalls).toBe(0);
  });
  test("persists a ready node as cancelled when abort lands after markReady before attempt resources", async () => {
    const fixture = runtimeFixture();
    const firstContract = valueContract("ready-cancel-first@1");
    const secondContract = valueContract("ready-cancel-second@1");
    const plan = planFixture([
      agentNode({ id: "first", contract: firstContract.id }),
      agentNode({ id: "second", contract: secondContract.id }),
    ]);
    const controller = new AbortController();
    const baseEnvironment = agentEnvironmentFactory({
      runRoot: fixture.runRoot,
      runtimeRoot: fixture.runtimeRoot,
      headPath: fixture.headPath,
    });
    let environmentCalls = 0;
    let executorCalls = 0;
    const result = await runDeclarativeWorkflow(
      plan,
      runtimeOptions({
        fixture,
        plan,
        contracts: {
          [firstContract.id]: cloneContract(firstContract),
          [secondContract.id]: cloneContract(secondContract),
        },
        signal: controller.signal,
        runtimeHooks: {
          afterNodeReady(nodeId) {
            if (nodeId === "first") controller.abort();
          },
        },
        prepareAgentEnvironment: async (input) => {
          environmentCalls += 1;
          return await baseEnvironment(input);
        },
        agentExecutor: {
          async execute() {
            executorCalls += 1;
            return { status: "success" };
          },
        },
      }),
    );
    expect(result.status).toBe("cancelled");
    expect(result.failure?.code).toBe("WORKFLOW_CANCELLED");
    expect(result.nodes.map(({ status }) => status)).toEqual([
      "cancelled",
      "pending",
    ]);
    expect(result.nodes[0]?.attempts).toEqual([]);
    expect(result.executedNodeIds).toEqual(["first"]);
    expect(result.unstartedNodeIds).toEqual(["second"]);
    expect(environmentCalls).toBe(0);
    expect(executorCalls).toBe(0);
  });
});
