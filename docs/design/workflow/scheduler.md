# Workflow scheduler

> Status: implemented. D05 is retained in the decision log; this page describes the current scheduler contract. Code and tests are authoritative.
>
> Implementation entry points: `src/flows/workflow-runtime.ts`, `src/flows/workflow-production-runtime.ts`, and `src/flows/settings.ts`.
>
> 关联设计：[compiler.md](compiler.md) · [node-state.md](node-state.md) · [result-mcp.md](result-mcp.md)

## 1. 目标

首版 scheduler 使用确定性、串行、拓扑顺序：

```text
one workflow
  -> one active node
  -> one managed Agent process or one Host payload
```

不开放并行节点、并行 Agent 或并发 Reduce/Publish。

## 2. Timeout 来源

仓库级变量已经存在：

```text
AGENT_TIMEOUT_SECONDS
  -> Action input timeout_seconds
  -> RepositorySettings.timeoutSeconds
```

当前默认值：

```text
3600 seconds
```

`pr-review` workflow limit：

```text
min(AGENT_TIMEOUT_SECONDS, 3600 seconds)
```

首版不新增 timeout 仓库变量，直接复用现有变量和解析逻辑。

### Workflow deadline

在 workflow 开始调度时冻结绝对 deadline：

```text
workflowDeadline = schedulerStart + settings.timeoutSeconds
```

它覆盖：

- 初始节点执行；
- Result MCP finalize；
- 一次自动 resume；
- Reduce；
- Publish。

### Node / attempt deadline

每个 attempt 使用：

```text
attemptDeadline =
  min(attemptStart + node.timeoutSeconds, workflowDeadline)
```

默认节点上限：

```text
Agent node: min(1800 seconds, workflowDeadline)
Reduce node: min(120 seconds, workflowDeadline)
Publish node: min(120 seconds, workflowDeadline)
```

规则：

- `node.timeoutSeconds` 是单次 attempt 的执行上限。
- Resume 属于同一 attempt，继续使用原 attemptDeadline，不重新计时。
- Retry 创建新 attempt，可以重新获得该节点 timeout，但仍不能超过 workflowDeadline。
- Reduce/Publish 同样受节点 timeout 和 workflowDeadline 限制。
- Workflow deadline 到期后不再启动任何新节点。

## 3. Ready Node 排序

Scheduler 每次：

1. 计算所有 pending node 已满足的 dependencies；
2. 从 dependency-satisfied 节点求值 activation；
3. activation=true 的节点进入 ready；
4. 按 workflow YAML 声明顺序选择第一个 ready node；
5. 该节点进入 running；
6. 进入 terminal 后才选择下一个。

YAML declaration order 只作为 ready-node tie-breaker，不能替代依赖关系。

## 4. Fail-fast

首版固定 `failFast=true`：

```text
active node failure
  -> write terminal meta
  -> cleanup current attempt
  -> stop scheduling new nodes
  -> no publication of partial results
```

尚未开始的下游节点：

- 保持 `pending`；
- 不创建 attempt；
- 不创建 CLI/HOME/TMPDIR/Context/Result MCP；
- 不写业务 output；
- 不新增 `not-run` 状态。

Run-level summary 记录这些节点因上游失败未执行。Workflow conclusion 为 failed。

## 5. Node Timeout、Workflow Timeout 与 Cancellation

### Node timeout

```text
node attempt deadline reached
  -> current attempt failed
  -> error.code = NODE_TIMEOUT
  -> error.phase = execution
  -> retryable = true
  -> fail-fast
```

### Workflow timeout

```text
workflowDeadline reached
  -> current node/attempt failed
  -> error.code = WORKFLOW_TIMEOUT
  -> error.phase = execution or host
  -> no new nodes
  -> workflow failed
```

### Explicit cancellation

```text
parent workflow signal aborted
  -> terminate current process
  -> current attempt status = cancelled
  -> discard ResultDraft
  -> remove non-terminal outputs
  -> unscheduled nodes remain pending
  -> no publish
  -> workflow conclusion cancelled
```

Timeout 和 explicit cancellation 必须区分，不能都映射成同一 status。

## 6. Retry 与 Resume

### Resume

- Resume 是 Node internal operation，不产生新的 attempt。
- 只允许一次。
- 只处理 `missing-result` / `invalid-item`。
- 复用同 session、draft、socket、Context 和 attempt-specific resources。
- 受相同 attemptDeadline 和 workflowDeadline 限制。

### Retry

- 首版不自动 retry。
- `failed/cancelled` node 可以由显式 Host policy/命令重开。
- Retry 追加新的 attempt。
- Retry 新建 attempt-local HOME/TMPDIR/IPC/socket/draft/diagnostics。
- Retry 复用同一 node directory 和逻辑 output path。
- Retry 使用新的 node timeout，但受 workflowDeadline 限制。
- Succeeded/skipped node 不允许 retry。

## 7. Cleanup

每个激活 attempt 使用 `try/finally`：

```text
create attempt resources
  -> run payload
  -> finalize
  -> commit terminal meta
  -> cleanup process/socket/home/temp/context view
```

规则：

- Cleanup 失败不撤销已经提交的 terminal business result。
- Cleanup failure 写入 diagnostics 和 run-level warning/error。
- 如果 cleanup failure 发生在 publication 之前，publish node fail closed，不发布。
- Publish 已经发生后的 cleanup failure 无法回滚外部副作用，但 workflow 仍记录失败/告警。
- Terminal meta/output 不因 cleanup 删除。

## 8. Failure 分类

```text
node failure
  -> activation/context/execution/finalize

host invariant failure
  -> meta schema/status/timing inconsistency
  -> output missing/digest/bytes mismatch
  -> mount/revision/attempt inconsistency

workflow failure
  -> fail-fast, workflow timeout or cleanup failure before publish

publication failure
  -> GitHub publisher/stale head/idempotency failure
```

所有失败都使用结构化 `error.phase/code`，不依赖自由文本判断。

## 9. 不变量

- Workflow 同时最多一个 running node。
- Workflow 同时最多一个 Agent CLI。
- Reduce/Publish 不与 Agent 同时运行。
- 一个 node 同时最多一个 active writer。
- Attempt resources 独立。
- Immutable upstream Context 可共享只读 mount。
- 未调度节点保持 pending。
- Failure 后不发布部分结果。
- Cancellation 后不发布。
- Scheduler 顺序可重放、可审计。

## 10. 复用现有实现

直接复用：

- `createFlowDeadlineSignal`
- `createStageDeadlineSignal`
- `prepareFlowRun`
- `runFlowStage`
- `executeDraft` 的单次 resume
- `stageRoot/homeRoot/tempRoot/ipcDirectory` 生成
- Result MCP socket/draft 生命周期
- Resource cleanup helpers

需要新增或调整：

- 将现有 flow/stage deadline 映射到 declarative `WorkflowDeadline` / `AttemptDeadline`。
- Scheduler 在 node terminal 后再选择下一个 ready node。
- Fail-fast 后保持未调度节点 pending。
- Cleanup failure 产生结构化 run-level outcome。
