<!-- BEGIN GENERATED: prompt-assembly -->

# `implement-pr` 的执行图与 Agent 提示

[四个 flow 总览](README.md) · [GitHub workflow](../implement-pr.md) · [`config/flows/implement-pr.yml`](../../../config/flows/implement-pr.yml) · workflow version 1

## 执行图

按编译计划列出依赖。同行中的上游节点都结束后才能消费其结果。when 为假时跳过该节点。只有 agent 调用模型，reduce 和 publish 由 Host 执行。

| 节点               | 类型      | 依赖             | 激活条件 | 角色或处理器       |
| ------------------ | --------- | ---------------- | -------- | ------------------ |
| `implement`        | `agent`   | —                | —        | `implement`        |
| `publish-branch`   | `publish` | `implement`      | —        | `publish-branch`   |
| `publish-draft-pr` | `publish` | `publish-branch` | —        | `publish-draft-pr` |

## 段落顺序和责任

适用于本页全部节点。

**initial** · Host 权限与信任边界 → Host 工作流与 attempt 身份 → 角色资源的业务方法 → Host 工具与挂载 → Host 标注的任务目标 → Host Result MCP 操作 → ResultContract 提交规则与示例 → Host 完成检查

**resume** · Host 权限与信任边界 → Host 工作流与 attempt 身份 → Host 错误码、阶段与预算 → 注册的修正资源 → Host 草稿进度与修正动作 → Host Result MCP 操作 → ResultContract 提交规则与示例 → Host 完成检查

## 节点与上下文

ro 表示只读，rw 表示可写。列出的工具为节点能力，Result MCP 另外提供提交和更新。任务、文件和上游结果均不能授予权限。

### `implement`

- 角色 `implement` · 模型角色 `main` · [`config/prompts/implementation/implement.md`](../../../config/prompts/implementation/implement.md)
- 输出 `implementation` · contractId `implementation-result@1` · promptVersion 1
- `workspace-write` · `read`、`glob`、`grep`、`write`、`shell`
- 挂载 `/agent/workspace (rw)`、`/agent/context (ro)`
- Host 指引读取 `/agent/context/issue.json`、`/agent/context/plan.md`、`/agent/context/request.md`、`/agent/context/pr-description.md`

## 提交格式

每行展示一次 submit_result 的 item 结构及其有效数量。问号表示可选字段。嵌套结构取自契约示例，数组展示元素结构，实际约束以绑定的 validator 为准。

### `implementation-result@1`

- `implementation: exactly 1` · `{prTitle?: string, prBody?: string}`

seal 后确认有改动时必须提供 prTitle 和 prBody。已接受空对象时完整替换原项，正文引用授权 Issue 编号。无改动交空对象。

## 恢复资源

适用于本页全部节点。

同一 attempt 最多恢复 1 次。

- `RESULT_MISSING` → [`config/prompts/resume/result-missing.md`](../../../config/prompts/resume/result-missing.md) · 保留已接受的条目，仅补交缺项。
- `RESULT_INVALID` → [`config/prompts/resume/implement-pr-result-invalid.md`](../../../config/prompts/resume/implement-pr-result-invalid.md) · 按 resultId 完整替换错误项，或撤回重复项。
- `UNCOMMITTED_CHANGES` → [`config/prompts/resume/uncommitted-changes.md`](../../../config/prompts/resume/uncommitted-changes.md) · 先核查并提交应保留的改动，确认工作区干净，再按草稿进度补交或更新。

恢复使用同一 session 和草稿，省略原始角色与任务正文。Host 只投影安全字段路径、当前计数、必要引用和剩余容量。新 attempt 从空草稿重新组装 initial。

<!-- END GENERATED: prompt-assembly -->
