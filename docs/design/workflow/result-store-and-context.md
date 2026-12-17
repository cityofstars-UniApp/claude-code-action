# Result store and Context projections

> Status: implemented. D02/D03/D04/D06/D09 are summarized here; the linked topic documents remain the detailed contracts.
>
> 本文不再维护独立待定项。

## 1. 三层结果边界

### Result MCP draft

Agent 只能写：

```text
submit_result
update_result
```

Draft 在 Host 内存中，不提供读取 API。

### Persistent NodeResult

Host finalize 后写入：

```text
state/nodes/<nodeId>/
├── meta.json
├── <canonical-output>.json
└── <derived-output>.json
```

`meta.json` 是节点状态和 output registry 的权威来源。

### Agent Context projection

下游 Agent 只通过 workflow 中声明的完整 result refs 获得只读 Context：

```yaml
context:
  scopes: [head, diff]
  results:
    - results.router.selection
    - results.normalize-candidates.candidates
```

`meta.json` 永不进入 Context。

## 2. 写入流程

```text
Agent submit/update
  -> immediate item validation
  -> Host-owned finalize
  -> canonical output serialization
  -> digest/bytes
  -> atomic output write
  -> terminal meta commit
```

无效 submit 不进入 draft。Agent node 通过 `agent.resume.prompts` 为 `RESULT_MISSING`、`RESULT_INVALID` 选择注册的修正提示词。带 shell 的可写 implementation node 也可为 `UNCOMMITTED_CHANGES` 配置提示词。所有错误共享 `maxResumes` 预算，默认最多一次。未配置的错误直接结束该 attempt。

Resume 复用同一 attempt、session、draft、socket、worktree 和 deadline。可写 implementation 每轮先完成 Host seal 和清洁检查，再 finalize。恢复 turn 重新验证授权和 base，重新 seal 后才能提交 canonical output。

## 3. Context projection

ContextMaterializer 是通用 Host 阶段：

- 每个 output 每个 run 只物化一次；
- 只物化声明过的 output；
- 固定 mount path；
- 只读；
- 上限 2 MiB；
- 不挂载 state、meta、diagnostics 或未声明 output；
- 多个 Agent 共享 immutable Context source，不复制整棵树。

Reduce/Publish 不创建 Agent Context。Reduce 只产生普通 named output。

## 4. Result-store consumers

### Conditions

读取 typed result field 判断 activation：

```text
results.router.selection.security == true
```

读取 condition result 只形成 dependency，不自动挂载文件。

### Reduce

Reduce 输入由 Host resolver 解析：

- succeeded -> value；
- skipped in result-ref list -> `null`；
- failed/cancelled -> workflow fail closed；
- missing output/digest mismatch -> Host invariant failure。

### Agent Context

Agent 必须读取 JSON 文件自行解释字段。Prompt 不复制全部上游正文。

### Publish

Publisher 读取 compile-review-report 的 canonical output，重新验证发布前不变量。

## 5. 当前 multi-review 映射

```text
router
  -> explicit specialist nodes
  -> normalize-candidates
  -> judge
  -> compile-review-report
  -> publish-review
```

当前实现中的：

```text
StageArtifact<T>
context/stage-results/*.json
context/candidates/*.json
writeContextBundle()
```

将迁移为：

```text
meta.json + named outputs
generic ContextMaterializer
normalized-candidates@1
review-judge-report@1
pr-review-report@1
publication-result@1
```

迁移完成后不保留两套结果模型。

## 6. 禁止事项

- Result MCP read/list/query API；
- Agent 直接访问 Host state；
- Agent 指定 output path；
- `context.results` 字段级路径；
- Context 自动暴露所有上游 result；
- reduce 读取任意文件或网络；
- publish 使用模型凭据或 Agent 进程发布；
- 将 `meta.json` 或 diagnostics 挂载给 Agent。

## 7. Related canonical documents

- [Node Meta 与 Named Output](node-state.md)
- [Result MCP](result-mcp.md)
- [Workflow Compilation](compiler.md)
- [Transform Nodes](transforms.md)
- [Runtime Diagnostics](diagnostics.md)
