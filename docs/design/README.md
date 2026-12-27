# Declarative workflow design

> 状态：已实现。本目录解释当前 v2 运行时的设计边界和取舍；TypeScript/Zod、测试与运行时行为是最终权威。

## 本地 Fake Backend 验收

生产 workflow 拓扑、节点隔离、Result MCP、transform、publish 映射和诊断由同一套运行时执行；只有模型后端和 Octokit 网络边界在本地测试中替换。实现与 WSL 操作说明见 [本地 Fake Backend 设计](testing/local-fake-backend.md)、[WSL E2E 操作指南](../../guides/local-fake-e2e-wsl.md) 和 [实现拆分](../../history/2026-12-13-local-fake-backend/implementation-backlog.md)。

Fake 场景不访问网络、不读取 provider 凭据，也不构成 hosted acceptance。

## 文档职责

| 层次           | 负责内容                                                           | 入口                                                                                      |
| -------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| 当前生产行为   | 生产路径、触发 wrapper、运行边界                                   | [Current architecture](../architecture.md) · [Workflow reference](../workflows/README.md) |
| 当前 flow 配置 | 实际 YAML、prompt、skill、节点和资源路径                           | [Configuration reference](../../config/README.md)                                         |
| 当前设计       | 编译器、调度、状态、Result MCP、Context、transform、诊断和发布契约 | 本目录                                                                                    |
| 决策记录       | D01-D12 的确认过程与对应专题                                       | [Decision log](decisions/decision-log.md)                                                 |
| 历史设计       | 已被替代的流程、架构和验收记录                                     | [History index](../history/README.md)                                                     |

`docs/workflows/*.md` 描述 GitHub workflow wrapper；内部 flow graph 以 `docs/design/flows/` 为准。

## 推荐阅读顺序

1. [Architecture overview](overview.md)
2. [Flow map](flows/README.md)
3. [Comment flow](flows/comment.md)
4. [PR review flow](flows/pr-review.md)
5. [PR review publication](flows/pr-review-publication.md)
6. [Workflow compiler](workflow/compiler.md)
7. [Scheduler](workflow/scheduler.md)
8. [Node state and named outputs](workflow/node-state.md)
9. [Result MCP](workflow/result-mcp.md)
10. [Result store and Context](workflow/result-store-and-context.md)
11. [Transform handlers](workflow/transforms.md)
12. [Runtime diagnostics and artifacts](workflow/diagnostics.md)
13. [Managed Agent prompt assembly and result recovery](agent-prompt-assembly.md)

## Flow 文档

| Flow           | 文档                                                    | 发布结果                                               |
| -------------- | ------------------------------------------------------- | ------------------------------------------------------ |
| `comment`      | [comment.md](flows/comment.md)                          | Issue/PR conversation reply                            |
| `pr-review`    | [pr-review.md](flows/pr-review.md)                      | GitHub `COMMENT` review with optional inline findings  |
| `implement`    | [implement.yml](../../config/flows/implement.yml)       | Authorized Issue implementation and branch publication |
| `implement-pr` | [implement-pr.yml](../../config/flows/implement-pr.yml) | Authorized implementation with a draft PR              |

`pr-review-multi` 和旧单 Agent `pr-review` ID 均已删除，不提供 alias 或 fallback。

## Workflow runtime 契约

- 唯一 runtime：`linux-bubblewrap`。
- 节点类型只有 `agent`、`reduce`、`publish`。
- 编译后的计划仍使用固定的 topological evaluation order；运行时按依赖形成 ready queue，并由 `AGENT_MAX_PARALLEL_NODES` 限制同时运行的节点数（`1..8`，默认 `1`）。
- 依赖从 `when`、`context.results`、reduce inputs 和 publish input 推导。
- 每个 Agent attempt 独占 HOME、TMPDIR、IPC socket、ResultDraft 和 diagnostics。
- Agent 只能通过 Host-owned Result MCP 提交结构化结果；不能发布 GitHub 内容。
- Backend 和 main/subagent model 是 run 级设置，不允许 per-node 覆盖。

- Agent node 可按错误码配置恢复提示词，复用同一 attempt、session 和 worktree。详见 [Configurable agent resume prompts](workflow/resume-prompts.md)（Issue #155，已实现）。

## Schemas

- [Workflow DSL schema](schemas/workflow.schema.json)
- [Node meta schema](schemas/node-meta.schema.json)

JSON Schema 只生成 shape contract；跨字段语义由 Zod `superRefine` 和 Compiler 校验，文件完整性由 Host verifier 校验。

## 决策与历史

- [Decision log](decisions/decision-log.md) 保留 D01-D12 的确认和实现映射。
- [Declarative workflow history](../history/2026-12-11-declarative-workflow/README.md) 保留已完成的实现计划和被替代的执行顺序分析。
- [PR review history](../history/2026-12-06-pr-review/README.md) 保留 Issue #43、v1 multi-reviewer 和旧 hosted acceptance。
