# Workflow compiler

> Status: implemented. D01 is retained in the decision log; this page describes the current compiler contract. Code and tests are authoritative.
>
> Generated shape schema：[workflow.schema.json](../schemas/workflow.schema.json)
>
> 运行时 source of truth 是 TypeScript/Zod。`WorkflowDslShape` 生成 TypeScript 类型和 checked-in JSON Schema；`WorkflowDslSchema.superRefine(...)` 负责不依赖 registry 的文档内语义；Compiler 负责引用解析、依赖推导、条件类型检查、节点输出、拓扑排序和执行计划生成。

## 1. 输入与输出

Compiler 输入：

```text
workflow YAML
+ registry（prompts、skills、handlers、contracts、tools）
+ repository settings（backend、role models、limits）
+ GitHub event / parsed context
```

Compiler 输出：

```ts
interface WorkflowPlan {
  schemaVersion: 2;
  workflowId: string;
  workflowVersion: number;
  runtime: "linux-bubblewrap";
  scope: readonly ("head" | "base" | "diff" | "worktree")[];
  snapshotPolicy: "once";
  execution: {
    mode: "serial-topological";
    order: "declaration";
  };
  nodes: readonly WorkflowNodePlan[];
  evaluationOrder: readonly string[];
  publications: readonly PublicationPlan[];
  limits: WorkflowLimits;
}
```

Compiler 是纯、确定性阶段：

- 不启动 CLI；
- 不创建 Agent HOME；
- 不创建 Result MCP；
- 不读取上游内容；
- 不写 GitHub；
- 只解析、校验并生成不可变 `WorkflowPlan`。

### Validation ownership

校验分为三层：

```text
YAML parse with unique keys
  -> unknown YAML value

WorkflowDslShape / Zod
  -> z.infer<typeof WorkflowDslShape> = WorkflowDsl
  -> generate workflow.schema.json (shape only)

WorkflowDslSchema.superRefine(...)
  -> node ID 唯一性
  -> outputs 的 canonical/derived 文档内约束
  -> condition 中 nodeStatus target 的文档内检查
  -> 与 registry 无关的跨字段一致性

compileWorkflow(document, registry)
  -> result refs / nodeStatus / inputs 的发现
  -> dependencies 推导与环检测
  -> contract、prompt、handler、scope 和 tool 校验
  -> WorkflowPlan 生成
```

规则：

- Zod 是运行时和 TypeScript 的唯一 source of truth，不能另外维护手写 `WorkflowDsl` interface。
- Checked-in `workflow.schema.json` 只从 `WorkflowDslShape` 生成，不尝试导出 `superRefine` 语义。
- `zod-to-json-schema` 必须作为直接开发依赖锁定版本，不能依赖传递依赖。
- 必须提供 drift test：确定性生成 shape schema，格式化后与 checked-in JSON Schema 逐字节比较。
- YAML 解析拒绝重复映射键；解析结果再由 `WorkflowDslSchema.safeParse` 校验。
- Zod issues 必须映射为稳定的结构化 `WF_*` error code/path，而不是只拼接 message。
- Registry-aware 和 DAG 语义仍由 Compiler 执行，不能塞入只处理单文档 shape 的 Zod schema。

实现模块边界：

```text
src/flows/workflow-schema.ts
  -> WorkflowDslShape
  -> WorkflowDslSchema = WorkflowDslShape.superRefine(...)
  -> type WorkflowDsl
scripts/generate-workflow-schema.ts
  -> deterministic shape-only JSON Schema generation
test/workflow-schema.test.ts
  -> generated schema drift test
  -> intrinsic semantic tests
```

## 2. 顶层字段

### `schemaVersion`

固定为 `2`，并采用原地 breaking migration：

- `config/flows/comment.yml` 和新的 `pr-review.yml` 升级到 `schemaVersion: 2`；`pr-review.yml` 承载唯一 multi-review graph，不保留 `pr-review-multi.yml`；
- 不新增并行的 `workflows-v2/`、`flows-next/` 或第二套 flow 源文件；
- cutover 后 loader/compiler 只接受 v2，不保留 v1 runtime 分支或 fallback；
- flow ID、文件名和入口语义保持不变，内部 graph、node、output 和 execution contract 一次性重构。

### `workflow` 与 `version`

- `workflow` 是注册 workflow ID。
- `version` 是 workflow 内容版本。
- Compiler 必须同时记录 workflow version 与最终 plan digest。

### `runtime`

首版唯一合法值：

```text
linux-bubblewrap
```

不允许在 workflow 内写平台条件分支。

### `scope`

首版支持两种 scope 组合：

**只读组合**

```text
head
head + base
head + diff
head + base + diff
```

必须包含 `head`，`base` 和 `diff` 可选。

**可写组合**

```text
worktree
```

`worktree` 必须独占 scope，不能与 `head/base/diff` 混用。

挂载映射：

| Public scope | Sandbox path       | Mode       |
| ------------ | ------------------ | ---------- |
| `head`       | `/agent/workspace` | read-only  |
| `worktree`   | `/agent/workspace` | read-write |
| `base`       | `/agent/base`      | read-only  |
| `diff`       | `/agent/review`    | read-only  |

public scope 名称保持 `head` 和 `worktree`，不把 `head` 改名为 `workspace`。

### Snapshot policy

`snapshot` 不作为 workflow 作者输入。Compiler 固定生成：

```ts
snapshotPolicy: "once";
```

含义：

- 整个 workflow run 只 materialize 一次目标快照；
- 所有节点看到同一 head/base/diff；
- snapshot 在节点执行前冻结；
- head SHA 变化只能在 publish 前被检测为 stale；
- 该不变量写入 `WorkflowPlan`，不能由节点覆盖。

### `settings.execution`

固定为：

```yaml
mode: serial-topological
order: declaration
```

编译器固定拓扑 evaluation order，不声明任意边或用户自定义执行图。运行时并发上限来自仓库设置 `AGENT_MAX_PARALLEL_NODES`，不写入 Flow YAML；`1` 表示完全串行，`2..8` 允许 dependency-ready 节点并行。

### `settings.failFast`

固定为 `true`。任何执行中的节点失败时停止调度后续节点，中止并等待 active siblings，不发布部分结果。

## 3. 节点声明

Schema 使用数组：

```yaml
nodes:
  - meta:
      id: router
      type: agent
      outputs:
        selection:
          contract: review-selection@1
          canonical: true
    agent:
      agentName: router
      prompt: router
      modelRole: main

  - meta:
      id: review-correctness
      type: agent
    when:
      ref: results.router.selection.correctness
      equals: true
    outputs:
      findings:
        contract: review-candidates@1
        canonical: true
    agent:
      agentName: correctness
      prompt: review-correctness
      modelRole: main
```

原因：

- YAML 数组显式保留声明顺序；
- 运行时把声明顺序作为 dependency-ready queue 的确定性 tie-breaker；
- 不依赖 YAML map 的隐式键顺序。

Compiler 必须保证：

- 每个节点恰好包含一个 payload：`agent`、`reduce` 或 `publish`；
- `meta.type` 必须与 payload key 完全一致；
- `meta.id` 唯一且符合 schema pattern；
- `meta.outputs` 至少声明一个实际结果；
- 节点声明顺序被保存到 plan；
- plan 被 deep-freeze。

## 4. 支持的三类节点

### 4.1 `agent`

Router：不消费上游 output，只读取共享代码与 diff，并产出选择结果。

```yaml
- meta:
    id: router
    type: agent
    outputs:
      selection:
        contract: review-selection@1
        canonical: true
  agent:
    agentName: router
    prompt: router
    modelRole: main
    skills: []
    context:
      scopes: [head, diff]
    tools: [read, glob, grep]
```

Router 的 finalize 另外执行一项 Host-owned 结果校验：七个 Specialist boolean 至少有一个为 `true`。全 false 的 Router 结果属于 invalid plan，节点失败，不会进入 Specialist 调度或 Normalizer。

Specialist：`when` 只读取 Router 的 boolean 决定是否激活，不把 Router 文件挂进 Specialist。

```yaml
- meta:
    id: review-security
    type: agent
    when:
      ref: results.router.selection.security
      equals: true
    outputs:
      findings:
        contract: review-candidates@1
        canonical: true
  agent:
    agentName: security
    prompt: review-security
    modelRole: main
    skills: []
    context:
      scopes: [head, diff]
    tools: [read, glob, grep]
```

Judge：需要实际读取 Normalizer 的 canonical output，因此通过 `context.results` 明确挂载。

```yaml
- meta:
    id: judge
    type: agent
    outputs:
      report:
        contract: review-judge-report@1
        canonical: true
  agent:
    agentName: judge
    prompt: judge
    modelRole: main
    skills: []
    context:
      scopes: [head, diff]
      results:
        - results.router.selection
        - results.normalize-candidates.candidates
    tools: [read, glob, grep]
```

Compiler 必须验证：

- `agentName`、`prompt`、`skills` 在 registry 中存在；
- 可选 `agent.resume` 把允许的错误码解析为注册提示词和共享预算；`UNCOMMITTED_CHANGES` 要求可写 worktree 和 shell。
- model role 被当前 backend 支持；
- agent contract 与 canonical output contract 相同；
- `context.scopes` 非空、无重复，且必须是 workflow `scope` 的子集；
- `context.results` 只接受完整 output ref `results.<node>.<output>`，不得带 JSON path；
- `context.results` 指向的 node 和 output 必须已声明，并自动形成 data dependency；
- `when` 中的 result ref 只形成调度依赖，不会挂载文件；Agent 需要读取上游正文时，必须另外在 `context.results` 声明；
- Host 固定推导所有挂载目标，workflow 不接受 `mountAt`、workspace path 或 diff path；
- `agent.tools` 只在首版 allowlist 内；
- 只读 scope 只允许 `read/glob/grep`；`worktree` 可按 allowlist 加入 `write`，但首版仍不开放 shell；
- Agent sandbox mode 不是 workflow 输入：`head`/`base`/`diff` 推导为 `read-only`，`worktree` 推导为 `workspace-write`；
- workflow 不能覆盖 sandbox mode，也不能把 `worktree` 与只读 scope 混用；
- 不能声明 GitHub token、任意 MCP、shell 或网络 URL；write 只能由 `worktree` scope 启用。

每个激活的 agent node 独立生成 `NodeExecutionContextPlan`。

### 4.2 `reduce`

```yaml
- meta:
    id: normalize-candidates
    type: reduce
    outputs:
      candidates:
        contract: normalized-candidates@1
        canonical: true
  reduce:
    handler: review-normalizer@1
    inputs:
      candidates:
        - results.review-correctness.findings
        - results.review-compatibility.findings
        - results.review-tests.findings
        - results.review-security.findings
        - results.review-performance.findings
        - results.review-documentation.findings
        - results.review-duplication.findings
```

字段含义：

- `handler: review-normalizer@1` 调用 Host registry 中的确定性 TypeScript handler；它不是 Agent，也不能启动模型。
- `candidates` 是一个有序 result-ref list，Normalizer 只消费 result，不接收节点 ID、Router selection 或任意文件路径。
- Host 按声明顺序把每个 result ref 解析为对应 named output 的 JSON；节点 `skipped` 时该位置解析为 `null`。
- Normalizer 的职责是过滤 `null` 并归一化实际产出的候选，不根据 Router 的 boolean 再做一次 Specialist 选择。
- 任一执行中的节点失败仍由 fail-fast 终止 workflow，Normalizer 不会被调用；失败不会被伪装成 `null`。
- Normalizer 的七个依赖全部由 result-ref list 推导；workflow 不声明额外 `dependsOn`，实际输入值由 Host 按 result refs 解析。
- 如果七个 refs 全部为 `null`，Normalizer 正常产出空 candidates 并继续；防止全部跳过的主要校验位于 Router finalize，而不是 Normalizer。
- result-ref list resolver 必须先读取 source node 的 `meta.json.status`：`succeeded` 才读取 named output，`skipped` 对应为 `null`，`failed`/`cancelled` fail closed。
- 不能仅凭 `findings.json` 不存在就推断节点 skipped；succeeded 节点缺少声明 output 是 Host invariant failure，节点 meta 缺失是 unavailable。

Compiler 必须验证：

- handler 在 Host registry 中存在；
- `reduce.inputs` 的每个值只能是 result ref 或非空 result-ref list，不接受 node ID、路径或 selection 描述；
- list 中每个 result ref 都指向已声明的 named output，并按声明顺序形成依赖；
- reduce input 中 `skipped` 节点的值为 `null`；`failed` 节点仍触发 workflow fail-fast；
- handler 的输出 contract 与 node outputs 一致；
- reduce handler 不得访问 secrets、网络、CLI 或任意 shell；
- handler 只能通过 Host 提供的 ResultStore API 读取已解析的 result 值。

### 4.3 `publish`

```yaml
- meta:
    id: publish-review
    type: publish
    outputs:
      publication:
        contract: publication-result@1
        canonical: true
  publish:
    handler: github-pr-review
    input: results.compile-review-report.report
```

Compiler 必须验证：

- handler 在 publisher registry 中存在；
- input contract 与 publisher 接受 contract 相同；
- publisher 是唯一可以产生 GitHub 外部副作用的节点；
- models 无法直接调用 publisher；
- publication node 必须带 freshness capability；
- 首版 publish 必须在 workflow 最后执行；
- publication receipt 必须作为该节点的普通 canonical named output 持久化，并可通过 result ref 读取。

## 5. 逻辑引用

正式 schema 使用固定字符串引用：

```text
results.<node-id>.<output-name>[.<json-path>...]
```

示例：

```text
results.router.selection
results.router.selection.security
results.review-correctness.findings
results.judge.report
```

解析规则：

1. 第一段必须是字面量 `results`。
2. 第二段是 node ID。
3. 第三段是 output/file 名，不带 `.json` 后缀。
4. 后续每一段都是 JSON 指针式字段或数组索引路径。
5. node ID 和 output 名不得包含点号；node ID 只允许 lower-case hyphenated identifier。
6. JSON path 首段只允许字母或下划线，后续允许字母、数字、下划线、连字符；数组索引必须是非负整数。

示例解析：

```text
results.router.selection.security
  node   = router
  output = selection
  path   = ["security"]
  file   = state/nodes/router/selection.json
```

Compiler 必须：

- 校验 node 存在；
- 校验该 node 声明了 named output；
- 校验 output contract 中允许 `path`；
- 解析引用类型；
- 将 source output 加入依赖；
- 拒绝引用自身；
- 拒绝前向循环；
- 严格引用拒绝 unavailable output；只有 reduce 的 result-ref list 把 `skipped` 映射为 `null`，`failed` 始终 fail closed；
- 拒绝点号出现在 node ID 或 output 名中。

## 6. 依赖推导

Workflow YAML 没有 author-facing `dependsOn`。Node 依赖由以下来源合并：

1. `when` 中的 result refs；
2. `when` 中的 `nodeStatus` refs；
3. `context.results` 中的 result refs；
4. `reduce.inputs` 中的 result refs，包括有序 result-ref list；
5. `publish.input`。

Compiler 对每个依赖校验：

- target node 存在；
- result ref 的 source output 已声明；
- `nodeStatus` 的 target node 存在；
- 不依赖自身；
- 不存在环；
- result-ref list 中每个引用的 node 和 named output 都存在。

规则：

- 依赖边不区分作者声明来源，最终统一成 `WorkflowNodePlan.dependencies`。
- Compiler 必须从 AST 的所有分支提取 refs，不能因为 `any` 短路而漏掉潜在依赖。
- `any` 中的每个分支都形成依赖，首版不做提前短路调度。
- `when` 同时提供 activation condition 和可推导的控制/数据边；如果没有 `when` 和输入 refs，该节点是 root。
- `failed` / `cancelled` 是全局终止，不用于普通分支；v1 的 `nodeStatus` 只允许 `succeeded` / `skipped`。

## 7. 条件 AST

“AST” 是 abstract syntax tree：条件只能由固定节点递归组合，不允许写任意 JavaScript/模板表达式。

首版支持：

```text
all
any
not
nodeStatus
equals
notEquals
contains
exists
```

例如：

```yaml
when:
  all:
    - ref: results.router.selection.security
      equals: true
    - any:
        - ref: results.review-policy.mode
          equals: strict
        - ref: results.review-policy.force-security
          equals: true
```

对应的逻辑树是：

```text
all
├── equals(results.router.selection.security, true)
└── any
    ├── equals(results.review-policy.mode, "strict")
    └── equals(results.review-policy.force-security, true)
```

纯控制依赖使用 `nodeStatus`：

```yaml
when:
  nodeStatus:
    node: review-security
    in: [succeeded, skipped]
```

只在上游被跳过时运行：

```yaml
when:
  nodeStatus:
    node: review-security
    equals: skipped
```

`nodeStatus` 只读取 Host-owned 的窄状态字段，不暴露 `meta.json`，并自动形成控制依赖。

它不是下面的任意脚本：

```text
results.router.selection.security && results.reviewPolicy.mode === "strict"
```

也不是：

```text
${results.router.selection.security || results.reviewPolicy.forceSecurity}
```

Compiler 可以递归校验每个 AST node 的字段、类型、result ref 和 node status ref，并自动把 refs 转成节点依赖。所有 AST 分支都参与依赖提取；运行时只执行这些固定操作符，不调用 `eval`。

要求：

- `equals` / `notEquals` 按 JSON 深层相等；
- `contains` 的左值必须是数组；
- `exists` 区分“字段不存在”和“字段值为 false/null”；
- 不使用 JavaScript truthiness；
- string `"true"` 不等于 boolean `true`；
- 缺失值不自动视为 false；
- 条件引用必须能解析到 contract schema 类型。

条件执行在对象节点所有依赖满足后、环境准备前进行：

```text
true -> ready
false -> skipped
unavailable / invalid -> fail closed
```

首版不建议引入 `onUnavailable: skip`。

## 8. Named outputs

每个 node 必须声明至少一个 output：

```yaml
outputs:
  selection:
    contract: review-selection@1
    canonical: true
```

规则：

- `outputs` 是 named-output 声明集合，不是业务正文本身；
- 每个节点最多声明 16 个 outputs；
- output name 必须匹配 `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`，且 `meta` 是唯一保留名；
- 每个 `succeeded` 节点必须有且只有一个 `canonical: true` output；
- 其余所有 output 必须是 `canonical: false`，并提供 `derivedFrom`；
- `derivedFrom` 必须引用同节点另一个 output，派生链最终指向唯一 canonical output；
- Compiler 必须拒绝零个 canonical、两个或更多 canonical，以及无法追溯到 canonical 的 derived output；
- `failed`、`skipped`、`cancelled` 节点不生成 canonical output；
- 文件名为 `<output-name>.json`；
- actual output 文件与 `meta.json` 同级；
- 不创建 `outputs/` 子目录；
- 输出 contract 必须在 registry 中存在；
- Agent Result MCP draft 绑定 canonical output contract；
- derived output 由 Host 生成，Agent 不能直接提交。

## 9. Contract 与 Validation binding

每个 agent node 编译时绑定：

```ts
interface AgentValidationBinding {
  itemContractId: string;
  resultContractId: string;
  itemContext: unknown;
  resultContext: unknown;
}
```

这里有两层 contract：

- `itemContract`：校验 Agent 通过 `submit_result` 提交的单条数据。
- `resultContract`：校验 Host 在 CLI 正常结束后执行的整个节点结果。

例如 Specialist：

```text
itemContract: review-candidate@1
resultContract: review-candidates@1
itemContext.diffLineIndex: snapshot diff ranges
itemContext.role: current agent role
resultContext.role: current agent role
```

`review-candidate@1` 描述一条 finding，`review-candidates@1` 描述整个 Specialist 结果，例如 summary、finding 数量和候选数组。

`itemContext` 和 `resultContext` 不是 Agent 提交的数据，而是 Host 提供的可信校验上下文：

- `itemContext.diffLineIndex` 让 validator 拒绝不在本次 diff 范围内的行号。
- `itemContext.role` 确保当前 Specialist 只能提交自己角色的 candidate。
- `resultContext.role` 确保最终集合中的 role 和当前节点一致。

完整流程：

```text
Agent calls submit_result(item) / update_result(item)
  -> Host validates item with itemContract + itemContext
  -> invalid: return structured error, do not write draft
  -> valid: append or replace item revision in ResultDraft

Managed CLI exits successfully
  -> Host calls draft.finalize() outside Result MCP
  -> Host validates the complete draft with resultContract + resultContext
  -> valid: persist canonical output
  -> invalid: Host may resume the same backend session once for correction

Resumed CLI exits successfully
  -> Host calls draft.finalize() again
```

Result MCP 只暴露两个 Agent 可调用的写接口：

```text
submit_result -> item validator
update_result -> item validator
```

`finalize` 不是 MCP tool，Agent 不能调用它、提前锁定结果或自行声明节点成功。finalize 是 Host-owned 的内部方法，只在 managed CLI 正常结束后执行。

Agent 也不能选择 contract、替换 validator、伪造 diff 范围或声明其他角色。每个节点在 compiler 阶段已经绑定好这些值，因此本地 schema、路径和行号错误必须在当前 Result MCP 调用中立即返回，不能拖到 Normalizer 才检查。

## 10. Context 与固定挂载编译

Agent node 只声明访问意图，不声明宿主路径。例如 Judge 需要读取 Normalizer 的 output：

```yaml
context:
  scopes: [head, diff]
  results:
    - results.router.selection
    - results.normalize-candidates.candidates
```

- `scopes` 的合法值和 sandbox 挂载位置由 §2 的固定映射决定；这里只选择允许的 scope。
- `results` 只接受完整 output ref，字段级读取通过下游 Agent 自行读取 JSON，不接受 `results.<node>.<output>.<path>`。
- `when` 引用仅控制节点是否激活，不会自动生成 Context mount；只有当 Agent 确实需要读取某个上游文件时才声明 `results`。
- `context.results` 只能引用注册的 named output；`meta.json`、状态、诊断和任意宿主文件永远不能挂载给 Agent。
- Compiler 对每个结果固定推导 source 和 target，workflow 作者不能提供 `mountAt`、workspace path 或 diff path。

Host 在 workflow run 级维护一份只读物化 Context，每个已提交 output 只物化一次：

```text
results.<source>.<output>
  -> state/nodes/<source>/<output>.json
  -> context/nodes/<source>/<output>.json
  -> /agent/context/nodes/<source>/<output>.json
```

每个节点得到的是 mount list，不是一份独立复制的 Context tree：

```ts
interface NodeContextViewPlan {
  scopes: readonly Scope[];
  mounts: readonly Mount[];
  resultFiles: readonly {
    source: string;
    target: string;
    digest: string;
  }[];
}
```

规则：

- `context.results` 引用的 output 必须已 finalize，并自动进入 DAG。
- 同一个 output 在 run 内只物化一次；多个 Bubblewrap 进程只读 bind mount 同一 source。
- 不为每个 Bubblewrap 或每个 Agent 读取重新复制 Context。
- Resume 完全复用同一 attempt 的 Context view。
- Retry 重建节点自己的 attempt 资源和输出状态，但上游 immutable Context 文件继续共享，不重复物化。
- `meta.json` 不进入 Agent Context。

## 11. 环境编译

每个 agent node 生成 `NodeExecutionContextPlan`。Compiler 提供静态字段，runtime 在 attempt 创建时补全动态路径：

```ts
interface NodeExecutionContextPlan {
  // Compiler-generated
  nodeId: string;
  backend: BackendId;
  context: NodeContextViewPlan;
  tools: readonly ToolCapability[];
  skills: readonly string[];
  timeoutMs: number;
  sandbox: "read-only" | "workspace-write";

  // Runtime-generated per attempt
  attempt: number;
  stageRoot: string;
  homeRoot: string;
  tempRoot: string;
  ipcDirectory: string;
  resultSocket: string;
  diagnosticsDirectory: string;
  envAllowlist: Readonly<Record<string, string>>;
}
```

- `runtimeRoot` 可共享；
- `homeRoot` 每节点独立；
- `tempRoot` 每节点独立；
- `ipcDirectory` 每节点独立；
- ResultDraft 每节点独立；
- model credentials 只注入当前 node 的 backend；
- GitHub token 永远不注入；
- `AgentEnvironmentPlan.sandbox` 是 compiler-generated normalized field，不是 workflow 作者字段；runtime 以它作为唯一写权限输入，并校验所有 mount mode 与它一致；
- sandbox mode 只由 `context.scopes` 推导：`head`/`base`/`diff` → `read-only`，独占的 `worktree` → `workspace-write`；
- `context.results` 始终是 `/agent/context` 下的只读文件，不会改变 sandbox mode，也不会请求写权限；
- 单个 workflow run 的 ContextMaterializer 总上限是 2 MiB；
- workflow 作者只声明 `agent.tools`；HOME、TMPDIR、IPC、环境变量、网络策略和 timeout 都由 Host/Compiler 生成；
- native subagent 属于当前 node，内部继承规则由 backend policy 处理；
- HOME/TMPDIR/IPC/socket/draft/diagnostics 每个 attempt 独立；resume 复用同一 attempt，retry 全部重建；
- run-level Context 是 immutable 共享源，不按 attempt 重复复制；
- Agent node 的 `skills` 由 Host 复制到隔离的 `.agents/skills/<skill-name>-<random>/`，没有 workflow 默认 skills；reduce/publish 忽略 skills；
- 项目和后端 memory 保持 backend 默认加载行为，不增加项目级过滤或注入防御；
- model upstream keys 只存在于 Host；CLI 只拿到当前 backend 所需的临时凭据或网关 loopback credential，永不接收 GitHub token 或其他 backend key；
- symlink、`.git`、`.agent-ipc` mask 继续复用现有 sandbox 策略；
- `worktree` scope 首版只保留 schema，不实现 writable Agent flow。

## 12. 拓扑排序与有界并发执行计划

Compiler 只生成固定 evaluation order，不生成任意并发图。Runtime 在该顺序上构造 ready queue：

1. 计算所有节点的依赖集合；
2. 检测环；
3. 从 dependency-satisfied pending nodes 中求值 activation；
4. activation true → ready；false → skipped；invalid/unavailable → failed；
5. 按 YAML 声明顺序启动 ready nodes，直到达到 `AGENT_MAX_PARALLEL_NODES`；
6. 节点进入 terminal state 后重新计算 ready queue，并形成所有 dependencies 的确定性 join；
7. 直到所有节点 processed 或 fail-fast 触发。

Compiler 输出的是 `evaluationOrder` 候选顺序；运行时 activation 仍可能让节点 skipped。并发上限来自仓库设置，不属于 Flow YAML，`1` 表示历史串行行为。

### 12.1 Node 状态

首版使用以下节点状态：

| 状态        | 含义                                   | 是否终态 | 对应输出                                |
| ----------- | -------------------------------------- | -------- | --------------------------------------- |
| `pending`   | 已进入 scheduler，仍在等待依赖         | 否       | 无                                      |
| `ready`     | 依赖已完成且 activation=true，等待启动 | 否       | 无                                      |
| `running`   | 已激活，正在准备环境或执行 payload     | 否       | ResultDraft 只存在 Host 内存/临时区     |
| `succeeded` | payload 与 finalize 成功，结果已持久化 | 是       | canonical output 和 derived output 存在 |
| `failed`    | 激活、执行、校验或 Host invariant 失败 | 是       | 不产生 canonical output                 |
| `skipped`   | `when` 明确求值为 false                | 是       | 不产生 output                           |
| `cancelled` | workflow cancellation 在节点完成前发生 | 是       | 不产生 canonical output                 |

状态迁移：

```text
pending
  ├─ activation=true  -> ready -> running -> succeeded
  ├─ activation=false -> skipped
  └─ activation error -> failed

ready/running -> failed
pending/ready/running -> cancelled
```

规则：

- 节点进入 scheduler 时立即创建 `state/nodes/<nodeId>/meta.json`，初始状态为 `pending`，并记录 `enteredAt`。
- 每次状态迁移原子更新同一个文件，递增 `revision` 并更新 `updatedAt`；不能只在成功时写一次。
- `pending -> ready` 表示 activation=true，记录 `readyAt`。
- activation=false 时直接进入 skipped，不产生 readyAt。
- `ready -> running` 时记录 `startedAt`。
- 进入任意终态时记录 `finishedAt`，并写入从 monotonic runtime timer 计算出的耗时。
- `totalMs = finishedAt - enteredAt`；执行过 payload 的节点记录 `executionMs`；从未启动的 `skipped/cancelled` 节点 `executionMs = null`。
- 状态一旦进入终态就不可修改；attempt/resume 必须记录在节点元数据中，不能把未完成状态覆盖成成功。
- `succeeded` 后 result refs 才能被下游消费。
- `failed` 触发 fail-fast；不会伪装成 `null`，也不会继续发布部分结果。
- `skipped` 只允许由明确的条件求值 false 产生；`unavailable` 或非法条件仍是 failure，不是 skip。
- result-ref list 把 skipped 节点解析为 `null`；严格 result ref 读取 skipped output 时 fail closed。
- skipped 节点不创建 CLI、HOME、TMPDIR、IPC 或 Agent Context。
- Activation 是 `when` 的判定结果；Agent 不会因为 `when` 读取了某个 result 就自动获得该文件的 Context mount。
- 所有完成调度求值的节点都必须保存 `state/nodes/<nodeId>/meta.json`；`succeeded`、`failed`、`skipped`、`cancelled` 的终态和原因以 meta 为权威记录。
- `skipped`/`failed`/`cancelled` 节点只保存 meta（以及允许的诊断），不生成 canonical 或 derived output。
- output 文件是否存在不能替代节点状态；解析 result ref 必须先看 meta.status，再看 output 文件。

若存在以下情况，编译失败：

- 无法得到完整拓扑顺序；
- 依赖指向不存在节点；
- 多个节点引用同一 node output 的非法字段；
- 节点输出引用类型不兼容；
- chosen contract 不被 backend/validator 支持。

## 13. Result MCP 生命周期

每个已激活 `agent` node：

```text
prepare NodeExecutionContextPlan
  -> create stage IPC
  -> create ResultDraft
  -> bind item/result validators
  -> start Result MCP broker
  -> run CLI
  -> finalize ResultDraft
  -> write meta.json + canonical output
  -> generate derived outputs
  -> cleanup
```

如果 `submit_result` 无效：

- 不写 draft；
- 返回结构化错误；
- Agent 可继续修复。

如果 finalize 失败：

- 记录 failure；
- 如果 backend 支持 session resume，最多复用同一个 Result MCP/draft 一次；
- 仍失败则 node failure。

## 14. Error codes

```text
WF_SCHEMA_INVALID
WF_DUPLICATE_NODE_ID
WF_UNKNOWN_DEPENDENCY
WF_SELF_DEPENDENCY
WF_DEPENDENCY_CYCLE
WF_UNKNOWN_RESULT_REF
WF_UNKNOWN_OUTPUT
WF_OUTPUT_PATH_INVALID
WF_CONDITION_TYPE_MISMATCH
WF_UNKNOWN_PROMPT
WF_UNKNOWN_SKILL
WF_UNKNOWN_HANDLER
WF_UNSUPPORTED_RUNTIME
WF_UNSUPPORTED_SCOPE
WF_CONTRACT_NOT_REGISTERED
WF_CANONICAL_OUTPUT_INVALID
WF_DERIVED_OUTPUT_INVALID
WF_ENVIRONMENT_INVALID
WF_MOUNT_CONFLICT
WF_PUBLISHER_INVALID
```

## 15. 首版 non-goals

- 不开放任意 `nodes + edges` 用户脚本；
- 不开放任意 JavaScript expression；
- 不开放任意 function handler；
- 不开放 native subagent 作为独立 graph node；
- 不开放 parallel scheduler；
- 不开放 retry/backoff；
- `worktree` scope 在 schema/compiler 中保留，但首版没有生产流程选中；shell 仍关闭；
- 不开放 Windows/self-hosted runtime；
- 不开放用户自定义 MCP/settings。

## 16. D01 已确认摘要

- public scope 使用 `head` / `base` / `diff` / `worktree`，其中 `worktree` 必须独占；
- `settings.failFast` 固定为 `true`；
- Router finalize 要求至少一个 Specialist boolean 为 `true`；Normalizer 对全 `null` refs 产出空 candidates；
- `when` 只允许受限 AST；
- `context.results` 只允许 named output，`meta.json` 永不挂载；
- 每个 `succeeded` node 恰好一个 canonical output，其他 output 必须声明为 derived；
- Publisher receipt 保存为普通 canonical named output；
- 最终只有 `comment` 和 `pr-review` 两个 flow，均使用 `schemaVersion: 2`；不维护 v1/v2 双轨文件；
- workflow 不声明 author-facing `dependsOn`；依赖统一从 `when` result refs、`when.nodeStatus` 和各类 result inputs 推导。
