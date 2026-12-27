<!-- BEGIN GENERATED: prompt-assembly -->

# Flow 执行图与 Agent 提示编排

[文档首页](../../README.md) · [触发与授权](../../design/flows/README.md) · [GitHub workflow](../README.md) · [Flow 配置](../../../config/README.md)

从 [workflow registry](../../../src/flows/registry.ts) 枚举 flow，编译受审查的配置，按节点读取真实 ResultContract，并从 [Host builder](../../../src/flows/agent-prompt.ts) 提取首次和恢复段落的顺序。当前 promptVersion 为 1。

| Flow                            | Agent 数量 | 节点（声明顺序）                                                                                                                                                       |
| ------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [comment](comment.md)           | 1          | `comment-agent`                                                                                                                                                        |
| [pr-review](pr-review.md)       | 9          | `router`、`review-correctness`、`review-compatibility`、`review-tests`、`review-security`、`review-performance`、`review-documentation`、`review-duplication`、`judge` |
| [implement](implement.md)       | 1          | `implement`                                                                                                                                                            |
| [implement-pr](implement-pr.md) | 1          | `implement`                                                                                                                                                            |

## 如何阅读

先查看执行图中的依赖和激活条件，再按 node ID 找到角色资源、模型角色、挂载与 contractId。同一页面共用的段落顺序、提交格式和修正资源只列一次。

排查失败时，先区分 [Result MCP 单项回执和整组校验](../../design/workflow/result-mcp.md)，再核对[恢复预算与 session](../../design/workflow/resume-prompts.md)。[诊断参考](../../base-action/diagnostics.md#reading-full-sessions)说明如何关联 attempt、turn 和版本。

角色 Markdown 定义业务方法，Host 提供权限、能力、契约和恢复动作。只读请求及可选 PR 快照按单行 JSON 分隔，写入任务通过只读上下文挂载传入。when 依赖不会自动挂载。

submit_result 每次提交一个 item。update_result 通过当前 resultId 完整替换或撤回。accepted 回执确认单项，Host 负责最终校验和发布。被拒的写入在当轮修正，不占用自动恢复次数。

动态的 Issue 编号、请求、文件内容、会话和草稿由运行时填入。此处仅生成结构和规则，不读取运行记录。详见[设计与恢复矩阵](../../design/agent-prompt-assembly.md)。

运行 `bun run docs:generate` 更新本目录，用 `bun run docs:check` 检查漂移。

<!-- END GENERATED: prompt-assembly -->
