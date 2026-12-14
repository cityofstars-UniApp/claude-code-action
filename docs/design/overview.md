# 声明式 Multi-Agent Workflow 架构总览

> 状态：D01-D12 已实现。本文是当前高层架构总览，不重复全部契约。
>
> Canonical decision index：[README.md](README.md)
>
> 全部决议：[decision-log.md](decisions/decision-log.md)
>
> 实现顺序：[implementation-backlog.md](../history/2026-12-11-declarative-workflow/implementation-backlog.md)

## 1. 目标

当前架构提供：

- 可版本化的 workflow DSL；
- 编译期固定的节点和依赖图；
- Host-owned 调度、Context、Result MCP、诊断和发布；
- 可由 Router 数据动态激活的显式 Specialist 节点；
- 所有 Agent 结果先由 Host 校验、持久化，再交给下游；
- 模型永远不拥有 GitHub 写入权限。

v2 只服务两个 public workflow：

```text
comment
pr-review
```

Flow-specific details：[flow map](flows/README.md) · [comment](flows/comment.md) · [pr-review](flows/pr-review.md) · [publication](flows/pr-review-publication.md)

## 2. 三种节点

| 类型      | 执行者          | 作用                                      |
| --------- | --------------- | ----------------------------------------- |
| `agent`   | Managed CLI     | Router、Specialist、Judge 等所有 LLM 工作 |
| `reduce`  | Host 确定性代码 | 聚合、规范化、契约映射                    |
| `publish` | Host Publisher  | 唯一允许 GitHub 外部写入                  |

不新增 `transform`、`parallel`、`join`、`condition` 节点类型。`transform` 只是 reduce handler 的讨论名称。

## 3. Current flow graphs

### `comment`

```text
comment-agent -> publish-reply
```

### `pr-review`

```text
router
  -> review-correctness?
  -> review-compatibility?
  -> review-tests?
  -> review-security?
  -> review-performance?
  -> review-documentation?
  -> review-duplication?
  -> normalize-candidates
  -> judge
  -> compile-review-report
  -> publish-review
```

`?` 表示节点始终存在于编译后的固定图中，但由 Router 输出通过 `when` 激活。

未选中的 Specialist：

```text
status = skipped
result = null when consumed by reduce result-ref list
```

Specialist failure：

```text
fail fast
no partial publication
```

## 4. ALL-WHEN 执行模型

Workflow 不提供 author-facing `dependsOn`。依赖由以下内容推导：

```text
when result refs
when nodeStatus
context.results
reduce.inputs
publish.input
```

条件示例：

```yaml
when:
  ref: results.router.selection.security
  equals: true
```

规则：

- `succeeded` 和 `skipped` 都满足依赖；
- `failed/cancelled` fail closed；
- `when=false` 才产生 skipped；
- missing/unavailable/type error 是 failure，不是 skip；
- `when` 读取 result 不会自动挂载 Context；
- AST 只支持 `all/any/not/nodeStatus/equals/notEquals/contains/exists`。

## 5. 编译

Compiler 输入：

```text
workflow YAML
+ registry
+ repository settings
+ trigger context
```

Compiler 输出不可变 `WorkflowPlan`：

```text
workflow id/version
plan digest
runtime
scope
serial-topological order
node plans
derived dependencies
publication plans
limits
```

Compiler 只做：

- Zod/schema validation；
- registry checks；
- result-ref resolution；
- dependency extraction；
- cycle/topological checks；
- contract and scope compatibility；
- environment and Context plans；
- immutable plan generation。

Compiler 不启动 CLI、不写 GitHub、不读取上游 result。

详细规则：[compiler.md](workflow/compiler.md)。

## 6. Node state 与 output

目录：

```text
state/nodes/<nodeId>/
├── meta.json
├── <canonical-output>.json
└── <derived-output>.json
```

- `meta.json` 从 pending 开始存在；
- 每次状态迁移 atomic replace，revision 递增；
- `meta.json` 是节点状态唯一权威源；
- 每个 succeeded node 恰好一个 canonical output；
- skipped/failed/cancelled 不产生 business output；
- retry 复用 node directory，但创建新 attempt；
- cutover 后的 ResultStore 只接受 schemaVersion 2 workflow。

详细规则：[node-state.md](workflow/node-state.md)。

## 7. Result MCP

Agent 只能看到：

```text
submit_result
update_result
```

Host 在 CLI 正常退出后执行 finalize。

```text
valid result
  -> succeeded

missing-result / invalid-item
  -> one automatic resume in the same attempt/session/draft/socket

still invalid
  -> failed
```

不实现 node 自动 retry/backoff。显式 retry 创建新 attempt。

详细规则：[result-mcp.md](workflow/result-mcp.md)。

## 8. Context 与环境

Public scopes：

| Scope      | Sandbox path       | Mode       |
| ---------- | ------------------ | ---------- |
| `head`     | `/agent/workspace` | read-only  |
| `base`     | `/agent/base`      | read-only  |
| `diff`     | `/agent/review`    | read-only  |
| `worktree` | `/agent/workspace` | read-write |

首版只实现只读 workflow；`worktree` 保留 schema，不开放 writable Agent。

Agent 只声明：

```yaml
context:
  scopes: [head, diff]
  results:
    - results.router.selection
    - results.normalize-candidates.candidates
```

Host 固定推导 mount path。ContextMaterializer：

- 每个 output 每 run 只物化一次；
- 上限 2 MiB；
- 只读；
- 不挂载 `meta.json`；
- 不按 Agent 复制整棵 Context tree。

每个 Agent attempt 独占：

```text
HOME
TMPDIR
IPC socket
ResultDraft
diagnostics
```

详细规则：[compiler.md](workflow/compiler.md)。

## 9. Transform handlers

### `review-normalizer@1`

输入：

```text
results.review-correctness.findings
...
results.review-duplication.findings
```

每个输入为 validated `review-candidates@1` 或 `null`。

输出：

```text
normalized-candidates@1
  reports
  candidates
  stats
```

职责：

- filter null；
- defensive validation；
- Host-owned candidate IDs；
- exact duplicate merge；
- evidence merge；
- stable sorting；
- candidate limits。

### `review-report-compiler@1`

输入：

```text
judge.report
normalize-candidates.candidates
```

输出：

```text
pr-review-report@1
```

职责：

- use Judge accepted final fields；
- verify every accepted candidate ID；
- reject missing/duplicate/unknown candidates；
- do not add findings。

详细规则：[transforms.md](workflow/transforms.md)。

## 10. Scheduler

固定：

```text
one workflow
topological evaluation order
ready nodes start in declaration order
maximum active nodes = AGENT_MAX_PARALLEL_NODES (1..8, default 1)
all dependencies form a deterministic join
```

Deadline：

```text
workflow: 7200s
Agent attempt: min(1800s, remaining)
Reduce attempt: min(120s, remaining)
Publish attempt: min(120s, remaining)
automatic retry: 0
Result MCP resume: at most 1
```

Fail-fast：

```text
active failure
  -> terminal meta
  -> cleanup attempt
  -> stop scheduling
  -> abort and await active siblings
  -> no partial publish
```

未调度节点保持 `pending`。

详细规则：[scheduler.md](workflow/scheduler.md)。

## 11. Publication

`pr-review` 只发布：

```text
GitHub COMMENT review
  + summary body
  + 0..N inline findings
```

规则：

- inline findings 是 RIGHT-side diff lines；
- 不 APPROVE/REQUEST_CHANGES/merge；
- 不写 branch；
- 发布前 re-read PR；
- repository/base/head/open/merged 任一变化则 stale；
- stale 不写 GitHub，publish receipt 为 `skipped-stale`；
- stable publication key + hidden marker；
- 同 trigger rerun 使用 existing review，不重复创建；
- 不同 comment trigger/head 可以创建新 review。

详细规则：[pr-review-publication.md](flows/pr-review-publication.md)。

## 12. Diagnostics 与 artifact

Stable artifact：

```text
agent-workflow-diagnostics/
├── workflow.json
├── stages.json
├── summary.md
└── nodes/<nodeId>/
    ├── meta.json
    ├── <output>.json
    └── diagnostics/attempt-N/
```

权威关系：

```text
workflow.json -> immutable run/plan
meta.json -> node state
stages.json -> derived index
summary.md -> derived view
```

Summary/full：

- `summary` 上传 bounded node outputs；
- `full` 增加 native records 和更长 command tails；
- 两者都不保存 raw prompt/HTTP/headers/token；
- 7 天 retention；
- secret redaction 在 truncation 前执行。

详细规则：[diagnostics.md](workflow/diagnostics.md)。

## 13. Trigger binding

| Trigger                                     | Flow        |
| ------------------------------------------- | ----------- |
| Issue 评论开头 `@agent`                     | `comment`   |
| PR conversation 评论开头普通 `@agent`       | `comment`   |
| PR conversation 评论开头 `@agent review-pr` | `pr-review` |
| `pull_request.opened`                       | `pr-review` |

不触发：

- Issue/PR/Review body；
- inline review comment；
- `issues.opened`。

External reusable caller 已配置 event dispatcher。Flow、target 和 prompt 从 caller event 自动推导，不需要每次传 flow/号码/prompt。

一次 run 只有一个 backend/model：

```text
explicit caller selection > caller AGENT_BACKEND > codex
```

详细规则：[flow map](flows/README.md)。

## 14. Migration

v2 是 breaking cutover：

- `comment` 和 `pr-review` 同时迁移；
- 删除 `pr-review-multi` public ID；
- 删除旧单 Agent `pr-review`；
- 删除 v1 flow runtime/loader fallback；
- 不提供 feature flag、dual-run 或自动 v1 conversion；
- 旧测试意图迁移到 compiled workflow；
- Action/reusable/example pin 在合并后按完整 SHA 升级；
- `docs/history/` 保留历史。

## 15. Deferred

首版不实现：

- parallel nodes；
- node retry/backoff；
- degraded partial review；
- per-node backend/model；
- arbitrary loops/branches/map-reduce；
- user-defined handler；
- arbitrary MCP/settings/schema；
- native subagent graph node；
- Windows/self-hosted；
- writable worktree/branch delivery；
- persistent cross-run sessions；
- dynamic DAG。
