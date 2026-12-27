# 声明式 Multi-Agent Workflow 决议记录

> 状态：D01-D12 已实现。这里保留已确认决策，作为实现和后续维护的决策审计记录；详细契约见 [README.md](../../README.md) 和各专题设计稿。
>
> 实现顺序：[implementation-backlog.md](../../history/2026-12-11-declarative-workflow/implementation-backlog.md)

## 状态说明

- `[x]` 已确认
- 本轮不再保留未决 discussion 项
- D01-D12 已在当前代码中实现

## 决议总览

| ID  | 主题                                     | 状态 | 主要产物                                                      |
| --- | ---------------------------------------- | ---- | ------------------------------------------------------------- |
| D01 | Workflow DSL 与编译计划                  | [x]  | [compiler.md](../workflow/compiler.md)                        |
| D02 | NodeResult / meta / named output         | [x]  | [node-state.md](../workflow/node-state.md)                    |
| D03 | Result MCP 交互与校验                    | [x]  | [result-mcp.md](../workflow/result-mcp.md)                    |
| D04 | NodeExecutionContextPlan                 | [x]  | [compiler.md](../workflow/compiler.md)                        |
| D05 | 拓扑调度与有界并发语义                   | [x]  | [scheduler.md](../workflow/scheduler.md)                      |
| D06 | Transform 节点与 Context materialization | [x]  | [transforms.md](../workflow/transforms.md)                    |
| D07 | Trigger 到 Workflow 的绑定               | [x]  | [README.md](../../README.md)                                  |
| D08 | Publication Node                         | [x]  | [pr-review-publication.md](../flows/pr-review-publication.md) |
| D09 | 运行状态、诊断与 Artifact                | [x]  | [diagnostics.md](../workflow/diagnostics.md)                  |
| D10 | 兼容、迁移与 rollout                     | [x]  | [README.md](../../README.md)                                  |
| D11 | 限制、成本与验收矩阵                     | [x]  | [README.md](../../README.md)                                  |
| D12 | 延期能力                                 | [x]  | [README.md](../../README.md)                                  |

## D01 · Workflow DSL 与编译计划

- [x] 使用 `schemaVersion: 2`，cutover 后只接受 v2。
- [x] 节点只有 `agent`、`reduce`、`publish`。
- [x] 使用 ALL-WHEN：不提供 author-facing `dependsOn`。
- [x] 依赖来自 `when`、`context.results`、reduce inputs 和 publish input。
- [x] 条件 AST 支持 `all/any/not/nodeStatus/equals/notEquals/contains/exists`。
- [x] 固定 topological evaluation order；ready node 按声明顺序选择。
- [x] Public scopes：`head/base/diff/worktree`；worktree 独占。
- [x] Zod 是 runtime/TS source；JSON Schema 只生成 shape。
- [x] Compiler 是纯阶段，不启动 CLI、不写 GitHub、不做 Context I/O。

## D02 · NodeResult / meta / named output

- [x] `state/nodes/<nodeId>/meta.json` 是节点状态唯一权威源。
- [x] Meta 从 pending 开始存在并原子更新。
- [x] 状态：pending/ready/running/succeeded/failed/skipped/cancelled。
- [x] 每个 succeeded node 恰好一个 canonical output。
- [x] 其他 output 必须 derived；derived graph 无环。
- [x] Skipped/failed/cancelled 不产生 business output。
- [x] 单 output 5 MiB、单 node 16 MiB、meta 256 KiB。
- [x] Digest 使用 `sha256:<hex>`。
- [x] 只在 finalize、publish preflight 和 explicit audit 重算 digest。

## D03 · Result MCP

- [x] Agent 面只有 `submit_result`、`update_result`。
- [x] 不开放 read、validate、finalize tool。
- [x] Host 在 CLI 正常退出后 finalize。
- [x] submit 时立即校验，无效 item 不进入 draft。
- [x] Automatic resume 最多一次。
- [x] Issue #155 扩展此决策。Agent node 显式配置 `RESULT_MISSING` / `RESULT_INVALID` 的注册提示词，可写且带 shell 的 implementation node 也可配置 `UNCOMMITTED_CHANGES`。
- [x] Resume 复用 same attempt/session/draft/socket。
- [x] Disconnect 不自动 finalize。
- [x] Result MCP 控制面不记录正文。完整会话的敏感数据边界见 [D09](../workflow/diagnostics.md)。

## D04 · Context 与 Node Environment

- [x] Agent 声明 scopes 和完整 result refs。
- [x] Host 固定推导 mount path，不接受 `mountAt`。
- [x] ContextMaterializer 是 Host 通用阶段。
- [x] 每个 output 每个 run 只物化一次。
- [x] Context 上限 2 MiB。
- [x] `meta.json` 永不挂载。
- [x] HOME/TMPDIR/IPC/socket/draft 按 attempt 隔离。
- [x] Resume 复用 attempt；retry 重建 attempt resources。
- [x] Skills 隔离复制；无 workflow 默认 skills。
- [x] Backend memory 保持默认加载，不做恶意 memory 过滤。
- [x] Upstream keys 只在 Host，Agent 无 GitHub/other backend credentials。

## D05 · Scheduler

- [x] `AGENT_MAX_PARALLEL_NODES` 限制同时运行的节点数为 `1..8`；默认 `1` 保持串行行为。
- [x] Ready node 按声明顺序启动；下游等待全部 succeeded/skipped dependencies。
- [x] 所有节点共用 workflow deadline，仓库上限为 7200s。
- [x] Activation false -> skipped；invalid/unavailable -> failed。
- [x] succeeded/skipped satisfy dependencies；failed/cancelled fail closed。
- [x] Fail-fast=true；首个失败停止启动新节点、中止并等待 active siblings，未调度节点保持 pending。
- [x] 没有 automatic node retry/backoff。
- [x] Explicit retry 创建新 attempt。
- [x] Resume 不新建 attempt、不重置 deadline。
- [x] Cleanup failure不撤销已提交 terminal result；publish 前 fail closed。

## D06 · Transform Nodes

- [x] `review-normalizer@1` 输入七个 nullable `review-candidates@1` refs。
- [x] Normalizer 输出 `normalized-candidates@1`，包含 reports/candidates/stats。
- [x] Host 生成 `review:<hash>` 规范化候选 ID，`<role>:<hash>` 只用于追溯来源。
- [x] Exact duplicate 按 path/line/lineEnd/normalized title 合并。
- [x] 保留 source candidate IDs 和合并 evidence。
- [x] 使用稳定 bytewise ordering，不使用 localeCompare。
- [x] `review-report-compiler@1` 输入 Judge report + normalized candidates。
- [x] Compiler 使用 Judge accepted 最终字段。
- [x] Accepted candidate ID 缺失/重复/未知 fail closed。
- [x] 不拆 Context materialization reduce 节点。
- [x] 零个角色与已选角色零 finding 均可产生空候选，reports 不同。
- [x] Transform 不自动 retry；deterministic invariant failure 不可 retry。
- [x] Transform 不读任意文件、不访问网络/模型/GitHub、不写 Context。

## D07 · Trigger Binding

- [x] 当前[四个 flow](../flows/README.md)含两个只读入口和两个默认关闭的授权写入入口。
- [x] 删除 `pr-review-multi` public ID。
- [x] 删除旧单 Agent `pr-review`。
- [x] 普通 Issue 评论以 `@agent` 开头触发 `comment`。`implement` 与 `implement-pr` 命令先校验计划及授权。
- [x] 普通 PR conversation 评论以 `@agent` 触发 `comment`。
- [x] 开头 `@agent review-pr` 触发 `pr-review`。
- [x] Issue #16 曾在 `CI All` 对当前 head 成功后触发 review。Issue #153 将自动 review 限定为首次打开的 head。
- [x] Issue/PR body、Review body 不触发。
- [x] Inline review comment 不触发。
- [x] `issues.opened` 不触发。
- [x] External reusable caller 已自行配置 event dispatcher。
- [x] Flow、target 和 prompt 从 caller event 自动推导。
- [x] 一次 run 选择一个 backend。Codex 使用角色模型，CodeBuddy 使用单模型。
- [x] Backend precedence：explicit caller > caller AGENT_BACKEND > codex。
- [x] 不允许 per-node backend/model。

## D08 · Publication Node

- [x] `github-pr-review` 是唯一 PR review publisher。
- [x] Review 为 formal `COMMENT` + summary + inline findings。
- [x] 不 APPROVE/REQUEST_CHANGES/merge/branch write。
- [x] Inline findings 只允许 RIGHT-side diff lines。
- [x] 发布前检查 repository/base/head/open/merged。
- [x] Stale 不写入；node succeeded，receipt `skipped-stale`。
- [x] publicationKey 不包含 `reportDigest`。
- [x] 同 trigger rerun 返回 existing，不重复发布。
- [x] 不同 trigger/head 可以发布新 Review。
- [x] Hidden HTML marker 用于 idempotency/reconciliation。
- [x] Receipt 持久化为 canonical publication output。
- [x] Zero finding 发布 summary-only review。
- [x] 首版直接 createReview；Publisher 不内部 backoff。

## D09 · Runtime Diagnostics 与 Artifact

- [x] Artifact 使用稳定 `nodes/<nodeId>/`。
- [x] `workflow.json` 是不可变 run/plan manifest。
- [x] `meta.json` 是节点状态权威源。
- [x] `stages.json` 和 `summary.md` 是派生视图。
- [x] Summary 上传 bounded、sanitized node outputs，不只 digest。
- [x] Full 增加 native.jsonl 和更长 command tails。
- [x] Full 捕获实际 prompt、输出、工具与 MCP 会话，仅屏蔽 Host GitHub 凭据及认证形式。网关不采集 HTTP 正文。
- [x] Retry 使用 attempt-N diagnostics。
- [x] Reuse 现有 diagnostic files/redaction/limits/7-day retention。
- [x] Artifact build failure 不改变 terminal business result。

## D10 · Migration 与 Rollout

- [x] `comment` 和 `pr-review` 同时 cutover 到 v2。
- [x] 没有 feature flag、dual-run 或 runtime fallback。
- [x] Rollback 通过 Action/reusable pin 回退到旧 SHA。
- [x] 删除旧命令式编排和旧单 Agent review。
- [x] 删除 schemaVersion 1 runtime 和 loader fallback。
- [x] Old flow IDs explicit failure。
- [x] 旧测试意图迁移到 compiled workflow，不减少覆盖。
- [x] 当前行为文档改为 v2；docs/history 不改。
- [x] Action/reusable/caller example pin 在 v2 合并后升级。
- [x] External callers必须更新到新 SHA 和新 flow IDs。

## D11 · Limits 与 Acceptance

- [x] Max nodes 32、max edges 256。
- [x] Selected specialists 7。
- [x] Findings per specialist 20。
- [x] Global candidates 140。
- [x] Context 2 MiB。
- [x] Scheduler 并发默认 1，可设为 1 至 8。独立审查节点由 Host 编排。
- [x] 当时的 Claude 验证仅覆盖确定性测试。当前后端范围见[后端说明](../../base-action/backend/README.md)。
- [x] CodeBuddy 在 WSL 跑真实全流程。
- [x] Codex 跑 hosted opened PR 和 explicit review-pr。
- [x] Hosted acceptance 在 merge 后、启用 caller pin 前完成。
- [x] 验收覆盖 publication/idempotency/stale/artifact/redaction/no-write。

## D12 · Deferred Capabilities

下列能力在 v2 首版延期。后续已上线的并发与写入流程分别见[调度器](../workflow/scheduler.md)和[触发映射](../flows/README.md)。

- [x] Node retry/backoff。
- [x] Degraded partial review。
- [x] Per-node backend/model。
- [x] Arbitrary loop/branch/map-reduce。
- [x] User-defined function handler。
- [x] Arbitrary MCP/settings/schema。
- [x] Native subagent as graph node。
- [x] Windows/self-hosted runner。
- [x] Cross-run persistent session。
- [x] Runtime-mutated dynamic DAG。
