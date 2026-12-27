# Current flow map

GitHub workflow 负责事件、权限和 Action 版本。`config/flows/*.yml` 声明 flow graph，由 Host workflow runtime 编译执行。`comment` 和 `pr-review` 使用只读仓库快照。`implement` 和 `implement-pr` 使用授权后的可写 Git 工作区。

## 从事件找到节点

| 事件或命令                                                                                           | GitHub workflow                                 | 执行图、Agent 提示和结果格式                                    | Host 交付                             |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------- | ------------------------------------- |
| Issue 或 PR 会话中的普通 `@agent`                                                                    | [comment](../../workflows/comment.md)           | [comment](../../workflows/prompt-assembly/comment.md)           | 一条会话回复                          |
| PR 会话中的 `@agent review-pr`，或同仓库 PR 首次打开的 head 经指定 CI 成功且通过 opening marker 校验 | [pr-review](../../workflows/pr-review.md)       | [pr-review](../../workflows/prompt-assembly/pr-review.md)       | 一条正式 `COMMENT` review             |
| Issue 中的 `@agent implement plan=<comment_id>`                                                      | [implement](../../workflows/implement.md)       | [implement](../../workflows/prompt-assembly/implement.md)       | 有改动时发布分支                      |
| Issue 中的 `@agent implement-pr plan=<comment_id>`                                                   | [implement-pr](../../workflows/implement-pr.md) | [implement-pr](../../workflows/prompt-assembly/implement-pr.md) | 有改动时发布分支并创建或复用 draft PR |

评论必须在第一个非空位置以 `@agent` 开始。Issue/PR body、Review body、inline review comment 和 `issues.opened` 不触发 Agent flow。自动 review 由 `workflow_run` 解析器校验首次打开的记录和当前 head。显式 review 直接检查当前 head。[共享调用契约](../../workflows/shared-agent-flows.md)涵盖四个入口。

## 写入流程的授权与恢复

写入默认关闭。Owner 在开放的 Issue 中引用已发布的计划评论。Host 在只读 job 中校验并冻结计划与 base。`issue-branch@1` 允许 implement，`issue-draft-pr@1` 同时允许两种写入命令。参见[配置](../../guides/configuration.md)和[授权实现](../../../src/flows/issue-implementation-authorization.ts)。

Agent 在本地提交，Host 先检查工作区和提交历史，再校验结果。dirty worktree 与缺失或无效结果共享同一 attempt 的恢复预算。发布中的分支或 PR 恢复由 [Host publisher](../../../src/flows/implementation-publication.ts) 处理，不消耗 Agent 的修正 turn。无改动不发布新分支或 PR。

## Backend 选择

一次 run 只有一个 backend 和一套 role model：

```text
explicit caller selection > caller repository AGENT_BACKEND > codex
```

Codex 使用 main/subagent role 配置；CodeBuddy 只使用一个主模型。Backend/model 不能按节点覆盖。

## 只读流程设计

- [Comment flow](comment.md)
- [PR review flow](pr-review.md)
- [PR review publication](pr-review-publication.md)

## 配置与实现入口

- [Agent prompt assembly](../agent-prompt-assembly.md)
- [Generated configuration reference](../../../config/README.md)
- [Workflow compiler](../workflow/compiler.md)
- [Scheduler](../workflow/scheduler.md)
- [Node state and named outputs](../workflow/node-state.md)
- [Result MCP](../workflow/result-mcp.md)
- [Transform handlers](../workflow/transforms.md)
- [Runtime diagnostics](../workflow/diagnostics.md)
