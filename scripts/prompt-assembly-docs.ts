import { readFile } from "node:fs/promises";
import {
  WORKFLOW_REGISTRY,
  actionPath,
  type WorkflowRegistration,
} from "../src/flows/registry";
import { compileWorkflowYaml } from "../src/flows/workflow-compiler";
import {
  agentPromptSections,
  PROMPT_VERSION,
  type AgentPromptInput,
} from "../src/flows/agent-prompt";
import {
  WORKFLOW_CONTEXT_TARGETS,
  WorkflowContextMaterializer,
} from "../src/flows/context-materializer";
import {
  reviewCandidatesContract,
  reviewJudgeReportContract,
  reviewPlanContract,
} from "../src/flows/review-stage-contracts";
import {
  implementationResultContract,
  IMPLEMENTATION_RESULT_CONTRACT_ID,
} from "../src/flows/implementation-result";
import {
  commentReplyContract,
  type AgentResultDescriptor,
} from "../src/mcp/result-contracts";
import { DEFAULT_RESULT_DRAFT_LIMITS } from "../src/mcp/result-draft";
import type { GeneratedPage } from "./generate-docs";

const directory = "docs/workflows/prompt-assembly";
const contracts = [
  commentReplyContract,
  reviewPlanContract,
  reviewCandidatesContract,
  reviewJudgeReportContract,
  implementationResultContract(1),
];
const code = (s: string) => "`" + s + "`";
const link = (path: string) => "[" + code(path) + "](../../../" + path + ")";
const actions = {
  RESULT_MISSING: "保留已接受的条目，仅补交缺项。",
  RESULT_INVALID: "按 resultId 完整替换错误项，或撤回重复项。",
  UNCOMMITTED_CHANGES:
    "先核查并提交应保留的改动，确认工作区干净，再按草稿进度补交或更新。",
};
const sections: Record<string, string> = {
  policy: "Host 权限与信任边界",
  identity: "Host 工作流与 attempt 身份",
  role: "角色资源的业务方法",
  capabilities: "Host 工具与挂载",
  task: "Host 标注的任务目标",
  evidence: "不可信 PR 证据（有快照时）",
  correction: "Host 错误码、阶段与预算",
  strategy: "注册的修正资源",
  progress: "Host 草稿进度与修正动作",
  operations: "Host Result MCP 操作",
  contract: "ResultContract 提交规则与示例",
  checklist: "Host 完成检查",
};

// Only section names and container paths leave this synthetic projection.
function layout(input: AgentPromptInput) {
  const parts = agentPromptSections(input);
  const order = Object.entries(parts)
    .filter(([, lines]) => lines.length)
    .map(([key]) => {
      if (!sections[key]) throw new Error("Unknown prompt section " + key);
      return sections[key];
    });
  const paths =
    "task" in parts
      ? [...parts.capabilities, ...parts.task].flatMap(
          (line) => line.match(/\/agent\/[\w/-]+\.(?:json|md|diff)\b/g) ?? [],
        )
      : [];
  return { order: order.join(" → "), paths: [...new Set(paths)] };
}

// Show structure, never literal example values, issue numbers or free text.
function shape(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value))
    return value.length ? "[" + shape(value[0]) + "]" : "array";
  if (typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .map(([key, v]) => key + ": " + shape(v))
        .join(", ") +
      "}"
    );
  return typeof value;
}
function wire(descriptor: AgentResultDescriptor) {
  return descriptor.itemKinds
    .map((v) => {
      const fields = v.fields.map(
        (k) =>
          k +
          (v.optionalFields.includes(k) ? "?" : "") +
          ": " +
          shape(v.example[k]),
      );
      if (v.discriminator) fields.unshift('kind: "' + v.discriminator + '"');
      return (
        "- " + code(v.countRule) + " · " + code("{" + fields.join(", ") + "}")
      );
    })
    .join("\n");
}

async function planFor(root: string, flow: WorkflowRegistration) {
  const yaml = await readFile(actionPath(root, flow.configPath), "utf8");
  return compileWorkflowYaml(yaml, {
    context: { backend: "fake", mainModel: "fake/local" },
  });
}

export async function renderPromptFlow(
  root: string,
  flow: WorkflowRegistration,
) {
  const plan = await planFor(root, flow);
  if (plan.workflowId !== flow.id)
    throw new Error("Unexpected workflow " + flow.id);
  const materializer = new WorkflowContextMaterializer({
    runRoot: root,
    contextRoot: root,
  });
  const rows: string[] = [];
  const bindings = new Map<string, AgentResultDescriptor>();
  const layouts = new Map<string, string[]>();
  const corrections = new Map<string, string[]>();
  function group(map: Map<string, string[]>, key: string, node: string) {
    const nodes = map.get(key) ?? [];
    nodes.push(code(node));
    map.set(key, nodes);
  }
  for (const node of plan.nodes) {
    if (node.type !== "agent") continue;
    const { agent } = node;
    const output = Object.values(node.outputs).find((o) => o.canonical);
    const descriptor = contracts.find(
      (c) => c.id === output?.contractId,
    )?.descriptor;
    if (
      !output ||
      !descriptor ||
      !("rules" in descriptor) ||
      descriptor.id !== output.contractId
    )
      throw new Error("Missing prompt metadata for " + node.id);
    bindings.set(descriptor.id, descriptor);
    const writable = agent.sandbox === "workspace-write";
    const mounts: string[] = agent.context.scopes.map((scope) =>
      scope === "worktree"
        ? WORKFLOW_CONTEXT_TARGETS.head + " (rw)"
        : WORKFLOW_CONTEXT_TARGETS[scope] + " (ro)",
    );
    if (writable) mounts.push(WORKFLOW_CONTEXT_TARGETS.context + " (ro)");
    for (const ref of agent.context.results)
      mounts.push(
        materializer.resultTarget(ref.nodeId, ref.outputName) + " (ro)",
      );
    const limits = DEFAULT_RESULT_DRAFT_LIMITS;
    const input: AgentPromptInput = {
      workflow: flow.id,
      version: plan.workflowVersion,
      node: node.id,
      agent: agent.agentName,
      modelRole: agent.modelRole,
      attempt: 1,
      attemptKind: "initial",
      repository: "example/repository",
      target: { kind: "issue", number: 1 },
      writable,
      tools: agent.tools,
      mounts: [],
      resource: "role",
      turn: {
        kind: "initial",
        request: "request",
        source: { title: "", body: "", headSha: "", baseSha: "" },
      },
      state: {
        descriptor,
        active: [],
        limits,
        revision: 0,
        remainingBytes: limits.maxTotalBytes,
        remainingRequests: limits.maxRequests,
      },
    };
    const initial = layout(input);
    const resume = agent.resume;
    const strategies = Object.entries(resume?.prompts ?? {}).map(
      ([reason, prompt]) => {
        const errorCode = reason as keyof NonNullable<typeof resume>["prompts"];
        const order = layout({
          ...input,
          turn: {
            kind: "resume",
            correction: { code: errorCode, prompt, issuePaths: [] },
          },
        }).order;
        return {
          order,
          line:
            "- " +
            code(reason) +
            " → " +
            link(prompt.path) +
            " · " +
            actions[errorCode],
        };
      },
    );
    const orders = [...new Set(strategies.map((s) => s.order))];
    group(
      layouts,
      "**initial** · " +
        initial.order +
        "\n\n**resume** · " +
        (orders.join("\n\n") || "未配置"),
      node.id,
    );
    group(
      corrections,
      [
        "同一 attempt 最多恢复 " + (resume?.maxResumes ?? 0) + " 次。",
        "",
        ...strategies.map((s) => s.line),
      ].join("\n"),
      node.id,
    );
    const paths = initial.paths.map(code).join("、");
    rows.push(
      [
        "### " + code(node.id),
        "",
        "- 角色 " +
          code(agent.agentName) +
          " · 模型角色 " +
          code(agent.modelRole) +
          " · " +
          link(agent.prompt.path),
        "- 输出 " +
          code(output.name) +
          " · contractId " +
          code(output.contractId) +
          " · promptVersion " +
          PROMPT_VERSION,
        "- " + code(agent.sandbox) + " · " + agent.tools.map(code).join("、"),
        "- 挂载 " + mounts.map(code).join("、"),
        ...(paths ? ["- Host 指引读取 " + paths] : []),
        ...(descriptor.id === reviewCandidatesContract.id
          ? ["- finding.category 固定为 " + code(agent.agentName)]
          : []),
      ].join("\n"),
    );
  }
  function groups(map: Map<string, string[]>) {
    return [...map].map(
      ([body, nodes]) =>
        (nodes.length === rows.length
          ? "适用于本页全部节点。"
          : "适用于 " + nodes.join("、") + "。") +
        "\n\n" +
        body,
    );
  }
  return [
    "# " + code(flow.id) + " 的执行图与 Agent 提示",
    "[四个 flow 总览](README.md) · [GitHub workflow](../" +
      flow.id +
      ".md) · " +
      link(flow.configPath) +
      " · workflow version " +
      plan.workflowVersion,
    "## 执行图",
    "按编译计划列出依赖。同行中的上游节点都结束后才能消费其结果。when 为假时跳过该节点。只有 agent 调用模型，reduce 和 publish 由 Host 执行。",
    [
      "| 节点 | 类型 | 依赖 | 激活条件 | 角色或处理器 |",
      "| --- | --- | --- | --- | --- |",
      ...plan.nodes.map((node) => {
        const handler =
          node.type === "agent"
            ? node.agent.agentName
            : node.type === "reduce"
              ? node.reduce.handler
              : node.publish.handler;
        const condition = node.when;
        const when = !condition
          ? "—"
          : condition.operator === "equals"
            ? code(condition.ref.raw + " = " + JSON.stringify(condition.value))
            : "见 YAML 的 " + code("when");
        const upstream = node.dependencies.map(code).join("、") || "—";
        return [
          "",
          code(node.id),
          code(node.type),
          upstream,
          when,
          code(handler),
          "",
        ]
          .join(" | ")
          .trim();
      }),
    ].join("\n"),
    "## 段落顺序和责任",
    ...groups(layouts),
    "## 节点与上下文",
    "ro 表示只读，rw 表示可写。列出的工具为节点能力，Result MCP 另外提供提交和更新。任务、文件和上游结果均不能授予权限。",
    ...rows,
    "## 提交格式",
    "每行展示一次 submit_result 的 item 结构及其有效数量。问号表示可选字段。嵌套结构取自契约示例，数组展示元素结构，实际约束以绑定的 validator 为准。",
    ...[...bindings.values()].map((d) =>
      [
        "### " + code(d.id),
        wire(d),
        ...(d.id === reviewPlanContract.id
          ? [
              "run 时 skipReason 为 null，skip 时提供原因字符串。Router 只做规划，不检查 diff hunk。",
            ]
          : []),
        ...(d.id === reviewCandidatesContract.id
          ? [
              "新草稿先交 summary，再逐条交 finding。校验允许 summary 后到。已有 finding 时补缺失的 summary，重复的 summary 按 resultId 撤回。",
            ]
          : []),
        ...(d.id === reviewJudgeReportContract.id
          ? [
              "Judge 只裁决挂载的规范化候选。每个 candidateId 必须恰好出现一次。",
            ]
          : []),
        ...(d.id === commentReplyContract.id
          ? ["Issue 回复按 Host 实际后缀预留字符。PR 对话没有该后缀。"]
          : []),
        ...(d.id === IMPLEMENTATION_RESULT_CONTRACT_ID
          ? [
              flow.id === "implement-pr"
                ? "seal 后确认有改动时必须提供 prTitle 和 prBody。已接受空对象时完整替换原项，正文引用授权 Issue 编号。无改动交空对象。"
                : "分支交付提交空对象。Host 负责发布。",
            ]
          : []),
      ].join("\n\n"),
    ),
    "## 恢复资源",
    ...groups(corrections),
    "恢复使用同一 session 和草稿，省略原始角色与任务正文。Host 只投影安全字段路径、当前计数、必要引用和剩余容量。新 attempt 从空草稿重新组装 initial。",
  ].join("\n\n");
}

async function renderIndex(root: string) {
  const rows = await Promise.all(
    WORKFLOW_REGISTRY.workflows.map(async (flow) => {
      const plan = await planFor(root, flow);
      const nodes = plan.nodes
        .filter((node) => node.type === "agent")
        .map((node) => code(node.id));
      return (
        "| [" +
        flow.id +
        "](" +
        flow.id +
        ".md) | " +
        nodes.length +
        " | " +
        nodes.join("、") +
        " |"
      );
    }),
  );
  return [
    "# Flow 执行图与 Agent 提示编排",
    "[文档首页](../../README.md) · [触发与授权](../../design/flows/README.md) · [GitHub workflow](../README.md) · [Flow 配置](../../../config/README.md)",
    "从 [workflow registry](../../../src/flows/registry.ts) 枚举 flow，编译受审查的配置，按节点读取真实 ResultContract，并从 [Host builder](../../../src/flows/agent-prompt.ts) 提取首次和恢复段落的顺序。当前 promptVersion 为 " +
      PROMPT_VERSION +
      "。",
    [
      "| Flow | Agent 数量 | 节点（声明顺序） |",
      "| --- | --- | --- |",
      ...rows,
    ].join("\n"),
    "## 如何阅读",
    "先查看执行图中的依赖和激活条件，再按 node ID 找到角色资源、模型角色、挂载与 contractId。同一页面共用的段落顺序、提交格式和修正资源只列一次。",
    "排查失败时，先区分 [Result MCP 单项回执和整组校验](../../design/workflow/result-mcp.md)，再核对[恢复预算与 session](../../design/workflow/resume-prompts.md)。[诊断参考](../../base-action/diagnostics.md#reading-full-sessions)说明如何关联 attempt、turn 和版本。",
    "角色 Markdown 定义业务方法，Host 提供权限、能力、契约和恢复动作。只读请求及可选 PR 快照按单行 JSON 分隔，写入任务通过只读上下文挂载传入。when 依赖不会自动挂载。",
    "submit_result 每次提交一个 item。update_result 通过当前 resultId 完整替换或撤回。accepted 回执确认单项，Host 负责最终校验和发布。被拒的写入在当轮修正，不占用自动恢复次数。",
    "动态的 Issue 编号、请求、文件内容、会话和草稿由运行时填入。此处仅生成结构和规则，不读取运行记录。详见[设计与恢复矩阵](../../design/agent-prompt-assembly.md)。",
    "运行 " +
      code("bun run docs:generate") +
      " 更新本目录，用 " +
      code("bun run docs:check") +
      " 检查漂移。",
  ].join("\n\n");
}

export const promptDocsPages: readonly GeneratedPage[] = [
  {
    path: directory + "/README.md",
    blocks: { "prompt-assembly": renderIndex },
  },
  ...WORKFLOW_REGISTRY.workflows.map((flow) => ({
    path: directory + "/" + flow.id + ".md",
    blocks: {
      "prompt-assembly": (root: string) => renderPromptFlow(root, flow),
    },
  })),
];
