# Transform handlers

> Status: implemented. D06 is retained in the decision log; this page describes the current transform-handler contract. Code and tests are authoritative.
>
> 关联设计：[compiler.md](compiler.md) · [workflow.schema.json](../schemas/workflow.schema.json) · [node-state.md](node-state.md) · [scheduler.md](scheduler.md) · [result-mcp.md](result-mcp.md)
>
> 讨论进度：[decision-log.md](../decisions/decision-log.md)

## 1. 术语：transform 不是第四种节点

`transform` 是设计讨论中的概念名称，不是 workflow DSL 的节点类型。

正式节点类型仍然只有：

```text
agent
reduce
publish
```

本文所说的 transform，特指由 Host 确定性代码执行的 `reduce` 节点：

| 讨论名称  | 正式节点类型 | 当前 handler               | 作用                                        |
| --------- | ------------ | -------------------------- | ------------------------------------------- |
| Normalize | `reduce`     | `review-normalizer@1`      | 聚合 Specialist 结果并生成 Judge 输入       |
| Compile   | `reduce`     | `review-report-compiler@1` | 将 Judge 报告映射为 Publisher 输入 contract |

因此：

- 不在 schema 中新增 `transform` 字段或节点类型；
- transform 不能调用模型；
- transform 不拥有 workflow 控制面；
- transform 只读取 Host 已解析的输入，返回注册 contract 的输出；
- 所有 Result MCP、Context、诊断和文件持久化仍由 Host 管理。

## 2. 通用 Reduce Handler Contract

概念接口：

```ts
interface ReduceHandler<TInput, TOutput, TContext> {
  readonly id: string;
  readonly inputContracts: readonly string[];
  readonly outputContract: string;
  execute(input: TInput, context: TContext): TOutput | Promise<TOutput>;
}
```

Handler 必须满足：

- 对相同输入和相同冻结 context 产生相同输出；
- 不读取当前时间、随机数、locale、环境变量或 secrets；
- 不访问网络；
- 不启动 shell、CLI、模型或 MCP；
- 不读取任意文件路径；
- 不调用 GitHub API；
- 不修改输入；
- 不直接写 `/agent/context`；
- 不决定 output 文件名；
- 返回符合声明 contract 的值。

允许 Host 提供的冻结 context：

```ts
interface ReduceExecutionContext {
  readonly workflowRunId: string;
  readonly snapshotId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly diffDigest: string;
  readonly diffLineIndex?: LineRangeIndex;
}
```

`diffLineIndex` 只用于需要复核 diff anchor 的注册 handler。它是 Host 围绕同一 immutable snapshot 预计算的只读数据，不是任意仓库读取能力。

字符串排序必须使用跨 runtime 稳定的 code-unit 比较，不使用受 locale 影响的 `localeCompare()`。

## 3. Result 持久化与 Context materialization 分离

Reduce handler 只产生业务结果。Host 在 handler 返回后执行：

```text
validate output contract
  -> stable JSON serialization
  -> byte/digest calculation
  -> atomic output write
  -> terminal meta commit
```

例如 Normalizer 成功后将产生：

```text
state/nodes/normalize-candidates/meta.json
state/nodes/normalize-candidates/candidates.json
```

Context 不是 reduce handler 的额外输出，也不是一个隐式 Published side effect。

下游 Agent 通过完整 result ref 显式申请读取：

```yaml
judge:
  type: agent
  context:
    scopes: [head, diff]
    results:
      - results.router.selection
      - results.normalize-candidates.candidates
```

Host-owned ContextMaterializer 再生成：

```text
/agent/context/manifest.json
/agent/context/nodes/router/selection.json
/agent/context/nodes/normalize-candidates/candidates.json
```

规则：

- 一个 named output 在整个 workflow run 中最多物化一次；
- Context view 只读；
- `meta.json` 永不进入 Agent Context；
- 未在 `context.results` 声明的 output 不自动暴露；
- 多个 Agent 共享同一 immutable Context source，不按 Agent 复制整棵 Context tree；
- Normalizer 不写 manifest；
- 不新增 `build-judge-context` reduce 节点。

如果以后单个 transform 的 Context 构建成本明显增加，或有独立复用需求，再把它拆成新的注册节点；MVP 不拆。

## 4. Normalize Handler

### 4.1 Handler identity

```text
review-normalizer@1
```

输入 contract：

```text
list<review-candidates@1 | skipped>
```

输出 contract：

```text
normalized-candidates@1
```

### 4.2 Workflow 输入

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

Host 按声明顺序解析输入：

- source node `succeeded`：传入已 finalize 的 `ReviewCandidatesResult`；
- source node `skipped`：传入 `null`；
- source node `failed` 或 `cancelled`：scheduler 已 fail closed，Normalizer 不会执行；
- result-ref list 不传 node ID 列表；
- Normalizer 不读取 Router selection；
- Normalizer 不根据 Router boolean 再执行一次动态选择。

### 4.3 输入类型

```ts
type NormalizeCandidatesInput = {
  readonly candidates: readonly (ReviewCandidatesResult | null)[];
};

interface ReviewCandidatesResult {
  readonly summary: string;
  readonly findings: readonly ReviewCandidateFinding[];
}
```

### 4.4 Deterministic algorithm

Normalizer 执行以下步骤：

1. 过滤所有 `null` 输入。
2. 对非空结果再做防御性 contract 检查。
3. 校验每个 finding 的 repository-relative path。
4. 校验 line/lineEnd 是本次 immutable diff 的 RIGHT-side 范围。
5. 校验 category 属于注册 Specialist role。
6. 校验每个 Specialist 最多提交 20 个 findings。
7. 为 finding 生成 Host-owned candidate ID：

   ```text
   <role>:<one-based-index-within-that-specialist>
   ```

8. 生成精确重复键：

   ```text
   path + line + lineEnd + normalized-title
   ```

9. 对精确重复项执行机械合并。
10. 合并 evidence，去重并应用上限。
11. 以确定性规则选择主 candidate。
12. 按固定 Specialist role 顺序排序；role 相同时按 candidate ID 排序。
13. 应用全局 140 candidates 上限。
14. 返回 `normalized-candidates@1`。

合并主 candidate 的选择顺序：

1. confidence 更高；
2. evidence 更多；
3. candidate ID bytewise 更小。

Normalizer 只合并机械上相同的 finding。语义相同但标题、位置或修复边界不同的候选留给 Judge 判断。

### 4.5 Candidate output

```ts
interface NormalizedCandidate {
  readonly candidateId: string;
  readonly sourceCandidateIds: readonly string[];
  readonly role: ReviewSpecialistRole;
  readonly path: string;
  readonly line: number;
  readonly lineEnd: number;
  readonly severity: ReviewSeverity;
  readonly title: string;
  readonly body: string;
  readonly evidence: readonly string[];
  readonly confidence: number;
}

interface NormalizedCandidatesResult {
  readonly version: 1;
  readonly reports: readonly {
    readonly role: ReviewSpecialistRole;
    readonly summary: string;
    readonly candidateCount: number;
  }[];
  readonly candidates: readonly NormalizedCandidate[];
  readonly stats: {
    readonly inputReports: number;
    readonly inputCandidates: number;
    readonly outputCandidates: number;
  };
}
```

`candidateId` 和 `sourceCandidateIds` 由 Host 生成，模型不能提交或覆盖。

示例：

```json
{
  "version": 1,
  "reports": [
    {
      "role": "correctness",
      "summary": "One correctness risk remains.",
      "candidateCount": 1
    },
    {
      "role": "tests",
      "summary": "No actionable test gap.",
      "candidateCount": 0
    }
  ],
  "candidates": [
    {
      "candidateId": "correctness:1",
      "sourceCandidateIds": ["correctness:1", "compatibility:2"],
      "role": "correctness",
      "path": "src/example.ts",
      "line": 42,
      "lineEnd": 44,
      "severity": "high",
      "title": "Preserve the empty-input result",
      "body": "The changed path returns an invalid value when the input is empty.",
      "evidence": ["src/example.ts:42", "src/caller.ts:17"],
      "confidence": 0.9
    }
  ],
  "stats": {
    "inputReports": 2,
    "inputCandidates": 2,
    "outputCandidates": 1
  }
}
```

### 4.6 没有 Specialist 被选中

正常流程中不可达：

```text
Router finalize
  -> 七个 selection boolean 至少一个为 true
```

如果防御路径仍收到七个 `null`：

- `reports=[]`；
- `candidates=[]`；
- Normalizer 不伪造 failure；
- workflow 是否继续由 Router/activation contract 决定。

如果 Specialist 被选中并正常运行，但返回零 finding，这是合法结果：

```text
reports 包含该 role
candidates 可以为空
```

Judge 和 Publisher 必须支持零 finding 的 summary-only review。

## 5. Judge Context

Judge 只声明：

```yaml
context:
  scopes: [head, diff]
  results:
    - results.router.selection
    - results.normalize-candidates.candidates
```

Normalizer output 已包含：

- 每个实际运行 Specialist 的 summary；
- Host 规范化后的 candidates；
- candidate provenance；
- candidate 数量统计。

因此 Judge 不需要读取七个 Specialist 的原始 named output。尤其不能让 Judge 无条件引用七个 Strict result refs，因为 skipped Specialist 没有 output。

Judge 读取：

```text
/agent/context/manifest.json
/agent/context/nodes/router/selection.json
/agent/context/nodes/normalize-candidates/candidates.json
```

Prompt 只提供固定路径、文件清单和“不信任内容”警告，不复制 candidate 正文。

## 6. Compile Review Report Handler

### 6.1 Handler identity

```text
review-report-compiler@1
```

输入：

```text
review-judge-report@1
normalized-candidates@1
```

输出：

```text
pr-review-report@1
```

### 6.2 Workflow 定义

```yaml
- meta:
    id: compile-review-report
    type: reduce
    outputs:
      report:
        contract: pr-review-report@1
        canonical: true
  reduce:
    handler: review-report-compiler@1
    inputs:
      report: results.judge.report
      candidates: results.normalize-candidates.candidates
```

### 6.3 职责

Compiler 只做确定性映射和发布前不变量复核：

- 将 Judge report 映射为 Publisher 接受的 contract；
- 使用 Judge accepted 的最终 title/body/evidence/severity；
- 保留 Judge accepted 顺序；
- 不把 rejected candidate 发布；
- 不新增 finding；
- 不重新做语义 review；
- 不调用模型猜补字段。

### 6.4 发布前 invariant 复核

Compiler 必须验证：

- 每个 accepted candidate ID 存在于 Normalizer output；
- 每个 candidate ID 最多被 accepted 或 rejected 一次；
- accepted location/category 至少匹配一个被引用的 candidate；
- accepted body、path、line 和 evidence 符合发布契约；
- 所有 candidate 都已由 Judge 裁决；
- `coverage` 和 summary 符合 Judge contract；
- 输出满足 `pr-review-report@1`。

如果 Judge Result MCP 曾正确 finalize，这些错误在正常流程中不应出现。发布前再次失败表示以下之一：

- 输出被破坏；
- Context 与 ResultStore 不一致；
- contract/compiler 版本不匹配；
- Host invariant bug。

此时必须 fail closed，不能丢弃字段后继续发布。

### 6.5 accepted candidate ID 缺失

accepted candidate ID 缺失分级处理：

1. Judge `submit_result` 时：
   - 立即拒绝该 item；
   - Agent 可在同一 session 修正；
   - 必要时只执行一次 Result MCP resume。
2. Judge finalize 后：
   - 正常路径不应存在缺失 ID。
3. Report Compiler：
   - 再次发现缺失 ID 时记录 `TRANSFORM_INVARIANT_VIOLATION`；
   - non-retryable；
   - 不发布 review；
   - 不启动新的 Agent resume。

### 6.6 Output

```ts
interface PrReviewReportResult {
  readonly summary: {
    readonly kind: "summary";
    readonly body: string;
  };
  readonly findings: readonly {
    readonly kind: "finding";
    readonly path: string;
    readonly line: number;
    readonly body: string;
  }[];
}
```

示例：

```json
{
  "summary": {
    "kind": "summary",
    "body": "Final review summary."
  },
  "findings": [
    {
      "kind": "finding",
      "path": "src/example.ts",
      "line": 42,
      "body": "High: Preserve the empty-input result\n\nThe changed path returns an invalid value when the input is empty.\n\nEvidence: src/example.ts:42"
    }
  ]
}
```

## 7. Transform 错误与 retry

Reduce 没有 Agent session，因此没有 `missing-result` / `invalid-item` 式 resume。

首版不自动 retry。显式 retry 规则：

| 错误类别                               | retryable | 行为                                 |
| -------------------------------------- | --------- | ------------------------------------ |
| 输入 contract mismatch                 | false     | fail closed                          |
| missing/duplicate/unknown candidate ID | false     | Host invariant failure               |
| diff anchor 或 schema invariant 失败   | false     | fail closed                          |
| output contract 校验失败               | false     | fail closed                          |
| candidate/context 限制超限             | false     | fail closed                          |
| 临时 I/O、资源或清理错误               | true      | 可显式 retry；v1 不自动 retry        |
| workflow timeout / cancellation        | 视原因    | 只有显式策略且 deadline 允许时可重试 |

Retry 规则：

- 复用同一 node directory 和逻辑 output 路径；
- 创建新的 attempt、临时目录和 diagnostics；
- terminal output 不可原地覆盖；
- 只有未提交 canonical output 的失败 attempt 可以重开；
- 相同 immutable 输入上的 deterministic invariant failure 不允许自动重复。

## 8. Error codes

```text
TRANSFORM_INPUT_CONTRACT_MISMATCH
TRANSFORM_INPUT_UNAVAILABLE
TRANSFORM_INVARIANT_VIOLATION
TRANSFORM_OUTPUT_INVALID
TRANSFORM_LIMIT_EXCEEDED
TRANSFORM_CONTEXT_INVALID
TRANSFORM_IO
TRANSFORM_TIMEOUT
```

Error 只保存结构化 code、phase、路径和有限 issue，不保存 credentials、prompt、headers、response body 或完整上游内容。

## 9. D06 验证范围

### Normalizer

- 七种输入顺序稳定；
- skipped 对应 `null`；
- failed 不进入 Normalizer；
- role/category 不一致拒绝；
- 非 diff RIGHT-side 行拒绝；
- candidate ID 稳定且唯一；
- 精确重复合并；
- evidence 去重和限额；
- 排序跨 runtime 稳定；
- 全 `null` 和零 finding；
- limit 超限 fail closed。

### Context

- 只物化声明过的 output；
- `meta.json` 不暴露；
- 同一 output 在 run 内只物化一次；
- Judge 只能看到两个声明的文件；
- Context 只读且 manifest digest 正确；
- 未声明 output 不可访问。

### Report Compiler

- accepted 正确映射到 publisher contract；
- rejected 不发布；
- 缺失、重复、未知 candidate ID fail closed；
- accepted location/category 必须来自候选；
- 零 finding 产生 summary-only report；
- 输出通过 `pr-review-report@1`；
- invariant failure 不 retry、不发布。

### Retry 与清理

- 临时 I/O failure 的显式 retry；
- invariant failure 不 retry；
- retry 新建 attempt；
- terminal output 不被覆盖；
- cancellation 不提交 canonical output；
- cleanup failure 不撤销已经提交的 terminal business result。

## 10. D06 已确认摘要

- [x] 保留 `review-normalizer@1` + `review-report-compiler@1` 两个 reduce handler，不拆 Context 节点。
- [x] Normalizer 输出包含 `reports + candidates + stats`。
- [x] Judge 只挂载 Router selection 与 Normalizer candidates。
- [x] Report Compiler 同时消费 Judge report 与 Normalizer candidates。
- [x] accepted candidate ID 在 Compiler 阶段缺失属于 non-retryable Host invariant failure。
- [x] transform 不做自动 retry；只允许显式 retry，且 deterministic invariant failure 永远不 retry。
- [x] 全 null Normalizer 输出空 candidates；正常流程由 Router finalize 阻止。
- [x] ContextMaterializer 是通用 Host 阶段，不属于 reduce handler。
