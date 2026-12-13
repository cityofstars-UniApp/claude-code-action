# Declarative Multi-Agent Workflow Design

> 状态：D01-D12 已实现。此目录是当前 declarative workflow v2 的设计依据和决策审计记录。

## Canonical documents

| 主题                           | 文档                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------- |
| Architecture overview          | [overview.md](overview.md)                                                                        |
| Workflow DSL 与编译            | [compiler.md](workflow/compiler.md)                                                               |
| Generated workflow schema      | [workflow.schema.json](schemas/workflow.schema.json)                                              |
| Node state 与 named output     | [node-state.md](workflow/node-state.md)                                                           |
| Generated node meta schema     | [node-meta.schema.json](schemas/node-meta.schema.json)                                            |
| Result MCP                     | [result-mcp.md](workflow/result-mcp.md)                                                           |
| Scheduler                      | [scheduler.md](workflow/scheduler.md)                                                             |
| Transform / Reduce handlers    | [transforms.md](workflow/transforms.md)                                                           |
| GitHub publication             | [pr-review-publication.md](flows/pr-review-publication.md)                                        |
| Runtime diagnostics / artifact | [diagnostics.md](workflow/diagnostics.md)                                                         |
| Result store and projections   | [result-store-and-context.md](workflow/result-store-and-context.md)                               |
| Decision log                   | [decision-log.md](decisions/decision-log.md)                                                      |
| Implementation backlog         | [implementation-backlog.md](../history/2026-12-13-declarative-workflow/implementation-backlog.md) |

历史方案探索见 [execution-order-options.md](../history/2026-12-13-declarative-workflow/execution-order-options.md)。该文件只记录曾讨论的执行顺序选项，不描述最终行为。

## Final public workflows

v2 只注册两个 public workflow：

```text
comment
pr-review
```

`pr-review` 内部执行 multi-review graph：

```text
router
  -> seven explicit specialists with when activation
  -> normalize-candidates
  -> judge
  -> compile-review-report
  -> publish-review
```

已删除的 IDs/semantics：

```text
pr-review-multi  -> removed
legacy pr-review -> removed
```

不存在 alias。旧 ID 必须明确失败。

## Final architecture decisions

### Workflow and scheduling

- 唯一 runtime：`linux-bubblewrap`。
- 只有三类节点：`agent`、`reduce`、`publish`。
- 固定 serial-topological 执行；一次最多一个 running node / Agent。
- Workflow DSL 使用 `schemaVersion: 2`；不保留 v1 runtime 或自动转换。
- 依赖从 `when`、`context.results`、reduce inputs、publish input 推导。
- `succeeded` 和 `skipped` 满足依赖；`failed/cancelled` fail closed。
- Router、七个 Specialist、Judge 都是显式 agent 节点。
- Router 输出七个 Specialist boolean；specialist 通过 `when` 动态激活。
- 未选中的 specialist 是 `skipped`，不是 failure。
- Reduce result-ref list 中 skipped source 解析为 `null`。

### State and outputs

- `state/nodes/<nodeId>/meta.json` 是节点状态唯一权威来源。
- `meta.json` 从节点进入 scheduler 开始存在，并在每次状态迁移原子更新。
- Node 目录固定为：

  ```text
  state/nodes/<nodeId>/
    meta.json
    <output-name>.json
  ```

- 每个 succeeded 节点恰好一个 canonical output；其他 output 必须是 derived。
- Skipped/failed/cancelled 节点不产生 business output。
- v1 单 output 上限 `5 MiB`，单 node output 上限 `16 MiB`，meta 上限 `256 KiB`。
- Digest 使用 `sha256:<hex>`；只在 node finalize、publish preflight 和显式 integrity audit 重算。

### Result MCP

- Agent 面只有 `submit_result` 和 `update_result`。
- Result MCP 永不提供 read、validate 或 finalize tool。
- Host 在 CLI 正常退出后调用 `finalize()`。
- 自动 resume 最多一次，只处理 `missing-result` / `invalid-item`。
- Resume 复用同一 node attempt、session、ResultDraft 和 socket。
- Node retry 是新 attempt；首版没有自动 node retry/backoff。

### Context and isolation

- Public scopes：

  ```text
  head -> /agent/workspace read-only
  base -> /agent/base read-only
  diff -> /agent/review read-only
  worktree -> /agent/workspace read-write
  ```

- `worktree` 必须独占；首版不实现 writable workflow。
- Agent 只声明 scopes 和完整 result refs；mount path 由 Host 固定推导。
- `meta.json` 永不挂载给 Agent。
- Context materialization 上限 `2 MiB`，每个 output 每个 run 最多物化一次。
- ContextMaterializer 是通用 Host 阶段，不属于 reduce handler。
- Backend memory 保持默认加载；单人仓库不增加恶意 memory 防御或过滤。
- Skills 复制到隔离路径；没有 workflow 默认 skills。
- Upstream keys 只在 Host；Agent 不拿 GitHub token 或其他 backend key。

### Transform handlers

两个确定性 reduce handler：

```text
review-normalizer@1
review-report-compiler@1
```

`review-normalizer@1`：

- 输入七个 `review-candidates@1 | null` refs；
- 输出 `normalized-candidates@1`：

  ```text
  reports + candidates + stats
  ```

- candidate ID 由 Host 生成，格式 `<role>:<ordinal>`；
- exact duplicate 按 path/line/lineEnd/normalized title 合并；
- evidence 合并并保留来源；
- 结果使用跨 runtime 稳定排序。

`review-report-compiler@1`：

- 输入 Judge report 和 normalized candidates；
- 输出 `pr-review-report@1`；
- 使用 Judge accepted 的最终 title/body/evidence；
- accepted candidate ID 缺失、重复或无法溯源时 fail closed；
- 不新增 finding。

两个 transform 都是纯 Host handler，不读任意文件、不访问网络、不调用模型或 GitHub，不直接写 Context。

### Trigger binding

只支持：

| Trigger                                        | Workflow    | Publication              |
| ---------------------------------------------- | ----------- | ------------------------ |
| Issue 评论以 `@agent` 开始                     | `comment`   | Issue conversation reply |
| PR conversation 评论以普通 `@agent` 开始       | `comment`   | PR conversation reply    |
| PR conversation 评论以 `@agent review-pr` 开始 | `pr-review` | formal COMMENT review    |
| `pull_request.opened`                          | `pr-review` | formal COMMENT review    |

不触发：

- Issue body；
- PR body；
- Review body；
- inline review comment；
- `pull_request_review_comment`；
- `issues.opened`。

评论必须在整条评论第一个非空位置以 `@agent` 开始。`review-pr` 后可接任意 focus 文本。

外部 reusable workflow 只可以选择已注册的 `comment` 或 `pr-review`。Caller 已配置事件 dispatcher；workflow 从 caller event 自动推导 flow、目标和 prompt，不要求每次传号码或 flow ID。

一次 workflow run 只有一个 backend：

```text
explicit caller selection > caller repository AGENT_BACKEND > codex
```

Backend 和 main/subagent model 都是 run 级，不能按节点配置。

### Publication

`pr-review` 的发布固定为：

```text
GitHub COMMENT review
  + summary body
  + 0..N inline findings
```

规则：

- 不 APPROVE、REQUEST_CHANGES、merge、branch write；
- inline findings 只允许 current diff 的 RIGHT-side lines；
- 发布前重新读取 PR，比较 repository/base/head/open/merged；
- stale 不写入，publish node succeeded，receipt status 为 `skipped-stale`；
- 使用 Host-owned publication key 和隐藏 marker；
- 同一 trigger 的 rerun 返回 existing，不重复发布；
- 不同 trigger/head 可以发布新 Review；
- Publication receipt 作为 canonical named output 持久化；
- Agent 永远不能得到 GitHub token 或 Publisher API。

### Diagnostics and artifacts

Artifact 使用稳定节点路径：

```text
agent-workflow-diagnostics/
  workflow.json
  stages.json
  summary.md
  nodes/<nodeId>/
    meta.json
    <output>.json
    diagnostics/attempt-N/
```

- `workflow.json` 是不可变 run/plan manifest。
- `meta.json` 是节点状态权威源。
- `stages.json` 和 `summary.md` 是派生视图。
- `summary` 模式上传脱敏、bounded node outputs，不只上传 digest。
- `full` 增加 `native.jsonl` 和更长 command tails，但不保存 raw prompt/HTTP/headers/token。
- 复用现有 diagnostic mode、文件名、redaction、7 天 retention 和 root Action 接口。
- Output 上传上限：单文件 `5 MiB`，单 node `16 MiB`；超限保留 digest 和 bounded preview。

### Limits and acceptance

```text
max nodes: 32
max edges: 256
selected specialists: 7
findings per specialist: 20
global candidates: 140
scheduler concurrency: 1
native subagents in multi-review: disabled
```

Timeout：

```text
workflow deadline: 3600s
Agent node attempt: min(1800s, remaining deadline)
Reduce node attempt: min(120s, remaining deadline)
Publish node attempt: min(120s, remaining deadline)
automatic node retry: 0
Result MCP resume: at most 1
```

验收：

- 三 backend 都有 deterministic / fake-provider tests；
- Claude 只做单元测试，不做真实 WSL/hosted 模型运行；
- CodeBuddy 在 WSL 执行真实多 Reviewer 全流程；
- Codex 执行 hosted opened-PR 和 explicit review-pr；
- hosted 验收覆盖 publication、idempotency、stale、artifact、redaction、no-write；
- hosted acceptance 在合并后、启用 caller pin 前完成。

### Migration

- `comment` 和 `pr-review` 同时 cutover 到 v2。
- 没有 runtime feature flag、dual-run 或 v1 fallback。
- 删除旧单 Agent PR review 和旧命令式编排。
- 旧测试意图迁移到 compiled workflow，不减少覆盖。
- 当前行为文档改为 v2；`docs/history/` 保持历史。
- Action/reusable/caller pin 在 v2 合并后按新完整 SHA 更新。

## Deferred capabilities

首版不实现：

- parallel nodes / concurrency；
- node retry/backoff；
- degraded partial review；
- per-node backend/model；
- arbitrary loop/branch/map-reduce；
- user-defined handler；
- arbitrary MCP/settings/schema；
- native subagent as graph node；
- Windows/self-hosted runner；
- writable worktree or branch delivery；
- persistent session across workflow runs；
- runtime-mutated dynamic DAG。
