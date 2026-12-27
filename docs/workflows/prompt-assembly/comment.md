<!-- BEGIN GENERATED: prompt-assembly -->

# `comment` 的执行图与 Agent 提示

[四个 flow 总览](README.md) · [GitHub workflow](../comment.md) · [`config/flows/comment.yml`](../../../config/flows/comment.yml) · workflow version 1

## 执行图

按编译计划列出依赖。同行中的上游节点都结束后才能消费其结果。when 为假时跳过该节点。只有 agent 调用模型，reduce 和 publish 由 Host 执行。

| 节点            | 类型      | 依赖            | 激活条件 | 角色或处理器   |
| --------------- | --------- | --------------- | -------- | -------------- |
| `comment-agent` | `agent`   | —               | —        | `comment`      |
| `publish-reply` | `publish` | `comment-agent` | —        | `github-reply` |

## 段落顺序和责任

适用于本页全部节点。

**initial** · Host 权限与信任边界 → Host 工作流与 attempt 身份 → 角色资源的业务方法 → Host 工具与挂载 → Host 标注的任务目标 → 不可信 PR 证据（有快照时） → Host Result MCP 操作 → ResultContract 提交规则与示例 → Host 完成检查

**resume** · Host 权限与信任边界 → Host 工作流与 attempt 身份 → Host 错误码、阶段与预算 → 注册的修正资源 → Host 草稿进度与修正动作 → Host Result MCP 操作 → ResultContract 提交规则与示例 → Host 完成检查

## 节点与上下文

ro 表示只读，rw 表示可写。列出的工具为节点能力，Result MCP 另外提供提交和更新。任务、文件和上游结果均不能授予权限。

### `comment-agent`

- 角色 `comment` · 模型角色 `main` · [`config/prompts/comment/comment-agent.md`](../../../config/prompts/comment/comment-agent.md)
- 输出 `reply` · contractId `comment-reply@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`

## 提交格式

每行展示一次 submit_result 的 item 结构及其有效数量。问号表示可选字段。嵌套结构取自契约示例，数组展示元素结构，实际约束以绑定的 validator 为准。

### `comment-reply@1`

- `reply: exactly 1` · `{kind: "reply", body: string}`

Issue 回复按 Host 实际后缀预留字符。PR 对话没有该后缀。

## 恢复资源

适用于本页全部节点。

同一 attempt 最多恢复 1 次。

- `RESULT_MISSING` → [`config/prompts/resume/result-missing.md`](../../../config/prompts/resume/result-missing.md) · 保留已接受的条目，仅补交缺项。
- `RESULT_INVALID` → [`config/prompts/resume/result-invalid.md`](../../../config/prompts/resume/result-invalid.md) · 按 resultId 完整替换错误项，或撤回重复项。

恢复使用同一 session 和草稿，省略原始角色与任务正文。Host 只投影安全字段路径、当前计数、必要引用和剩余容量。新 attempt 从空草稿重新组装 initial。

<!-- END GENERATED: prompt-assembly -->
