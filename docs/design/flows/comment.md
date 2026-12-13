# Comment flow

`comment` 是只读问答 flow，用于 Issue 或 PR conversation 中以普通 `@agent` 开始的评论。它回答一个聚焦问题，不创建 branch、不会 commit/push，也不能向 PR 发布 review finding。

## 图

```text
comment-agent
  -> publish-reply
```

定义来源：[`config/flows/comment.yml`](../../../config/flows/comment.yml)。

## Node contract

| Node            | 类型      | 输入 scope            | Canonical output                   | 作用                           |
| --------------- | --------- | --------------------- | ---------------------------------- | ------------------------------ |
| `comment-agent` | `agent`   | `head`                | `comment-reply@1.reply`            | 只读检查目标仓库并提交一条回复 |
| `publish-reply` | `publish` | `comment-agent.reply` | `publication-result@1.publication` | 在 Host 侧回复触发评论         |

Agent 使用 `main` model role 和 `read`、`glob`、`grep` 工具。`head` 是唯一 materialized scope，挂载为只读 `/agent/workspace`。

## Result MCP

- Agent 只能调用 `submit_result` 或 `update_result`。
- Host 在 CLI 正常退出后 finalize；缺失或无效结果最多触发一次同 attempt resume。
- 无效结果不会进入 publication。
- Agent 不接收 GitHub token，也不能直接调用 GitHub API。

## Timeouts 与失败

| 阶段            | Deadline |
| --------------- | -------- |
| Workflow        | 3600s    |
| `comment-agent` | 1800s    |
| `publish-reply` | 120s     |

Flow 使用 `failFast=true`。Agent 失败、contract 校验失败或发布失败都会终止 run；不会产生部分回复。

## 相关文档

- [Trigger 和 wrapper 映射](README.md)
- [Node state](../workflow/node-state.md)
- [Result MCP](../workflow/result-mcp.md)
- [Scheduler](../workflow/scheduler.md)
- [Runtime diagnostics](../workflow/diagnostics.md)
