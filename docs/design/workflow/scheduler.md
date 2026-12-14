# Workflow scheduler

> Status: implemented. This page describes the current bounded ready-queue scheduler. Code and tests are authoritative.
>
> Implementation entry points: `src/flows/workflow-runtime.ts`, `src/flows/workflow-production-runtime.ts`, and `src/flows/settings.ts`.
>
> 关联设计：[compiler.md](compiler.md) · [node-state.md](node-state.md) · [result-mcp.md](result-mcp.md)

## 1. 目标

Scheduler 使用确定性的拓扑 ready queue：

```text
topological evaluation order
  -> dependency-ready nodes
  -> declaration-order tie-breaker
  -> up to AGENT_MAX_PARALLEL_NODES active nodes
```

仓库变量：

```text
AGENT_MAX_PARALLEL_NODES
  -> Action input max_parallel_nodes
  -> RepositorySettings.maxParallelNodes
  -> WorkflowRuntimeOptions.maxParallelNodes
```

规则：

- 默认 `1`，合法范围 `1..8`。
- `1` 完全保持原有串行节点顺序和错误阶段。
- 所有 Agent、reduce、publish 节点都计入并发上限。
- 并发上限不写入 Flow YAML；Flow 只声明节点、依赖和 `when`。

## 2. Timeout 来源

```text
AGENT_TIMEOUT_SECONDS
  -> Action input timeout_seconds
  -> RepositorySettings.timeoutSeconds
```

Workflow deadline 在调度开始时冻结：

```text
workflowDeadline = schedulerStart + settings.timeoutSeconds
```

`pr-review` 当前仓库上限为 `7200` 秒。每个 attempt 使用：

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

Resume 不重新计时；retry 创建新 attempt，但仍受 workflow deadline 限制。Workflow deadline 到期后不再启动新节点，active attempts 由各自 deadline/parent abort 收敛。

## 3. Ready queue 与 join

每次调度迭代：

1. 按 plan evaluation order 扫描 pending nodes。
2. 只考虑全部 dependencies 已 terminal 的节点。
3. dependency 为 `failed`/`cancelled` 时 fail closed。
4. 求值 `when`；`false` 立即标记 `skipped` 并继续扫描。
5. activation=true 的节点进入 ready queue。
6. 按声明顺序启动节点，直到 active 数达到并发上限。
7. 有节点 terminal 后重新计算 ready queue。

下游节点必须等待全部 dependencies；不存在 partial join。多个互不依赖的节点可以在上限内同时进入 running。

## 4. Managed runtime 预热

一个 workflow run 共享一次 Host-owned managed CLI runtime preparation：

```text
first managed Agent caller
  -> prepares runtime
  -> signals runtime-ready
concurrent Agent callers
  -> wait for runtime-ready
  -> execute with reuseRuntime=true
```

每个节点仍拥有独立的 stage root、HOME、TMPDIR、Result MCP socket、draft、diagnostics、进程、attempt deadline 和 cleanup。共享 runtime 只消除并发安装冲突，不共享 Agent session 或业务临时目录。

## 5. Fail-fast

固定 `failFast=true`：

```text
first active failure
  -> write terminal meta
  -> cleanup failed attempt
  -> stop scheduling new nodes
  -> abort active siblings
  -> await sibling cancellation/cleanup
  -> no publication of partial results
```

未启动节点保持 `pending`。Workflow conclusion 为 failed，不因 sibling 被 abort 而改写为 cancelled。

## 6. Node timeout、workflow timeout 与 cancellation

### Node timeout

```text
attempt deadline reached
  -> NODE_TIMEOUT
  -> fail-fast
```

### Workflow timeout

```text
workflow deadline reached
  -> WORKFLOW_TIMEOUT
  -> no new nodes
  -> active attempts converge through timeout/abort
```

### Explicit cancellation

```text
parent workflow signal aborted
  -> abort active attempts
  -> cancelled terminal status
  -> unscheduled nodes remain pending
  -> workflow cancelled
  -> no publish
```

Timeout 与 external cancellation 必须保持不同 status/error code。

## 7. Retry、Resume 与 Cleanup

- Resume 是 attempt 内部操作，只允许一次，复用同 session/draft/socket/environment。
- Retry 追加新 attempt，并重建 attempt-local resources。
- Succeeded/skipped node 不允许 retry。
- Cleanup failure 不撤销已提交 terminal business result。
- Publication 前 cleanup failure 仍然 fail closed。
- Terminal meta/output 不因 cleanup 删除。

## 8. 确定性输出

完成顺序可以不同，但以下视图始终按 plan evaluation order 归一化：

- `WorkflowRunResult.nodes`；
- `executedNodeIds`；
- `unstartedNodeIds`；
- diagnostics `stages.json`；
- per-node artifact ordering；
- publication report 的 candidate/source ordering。

`WorkflowRunResult` 记录：

```ts
serial: maxParallelNodes === 1;
maxParallelNodes: settings.maxParallelNodes;
```

## 9. 不变量

- Workflow 同时运行的节点数不超过 `maxParallelNodes`。
- 下游节点等待所有 dependencies。
- 一个 node 同时最多一个 active writer。
- Attempt resources 独立，只有 immutable upstream Context 和已安装 CLI runtime 可共享只读。
- Failure 后不发布部分结果。
- Cancellation 后不发布。
- `maxParallelNodes=1` 的顺序、错误和输出与历史串行行为一致。
- Scheduler 顺序和最终 diagnostics 可重放、可审计。
