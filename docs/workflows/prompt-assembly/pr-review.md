<!-- BEGIN GENERATED: prompt-assembly -->

# `pr-review` 的执行图与 Agent 提示

[四个 flow 总览](README.md) · [GitHub workflow](../pr-review.md) · [`config/flows/pr-review.yml`](../../../config/flows/pr-review.yml) · workflow version 2

## 执行图

按编译计划列出依赖。同行中的上游节点都结束后才能消费其结果。when 为假时跳过该节点。只有 agent 调用模型，reduce 和 publish 由 Host 执行。

| 节点                    | 类型      | 依赖                                                                                                                                                | 激活条件                                        | 角色或处理器               |
| ----------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------- |
| `router`                | `agent`   | —                                                                                                                                                   | —                                               | `router`                   |
| `review-correctness`    | `agent`   | `router`                                                                                                                                            | `results.router.selection.correctness = true`   | `correctness`              |
| `review-compatibility`  | `agent`   | `router`                                                                                                                                            | `results.router.selection.compatibility = true` | `compatibility`            |
| `review-tests`          | `agent`   | `router`                                                                                                                                            | `results.router.selection.tests = true`         | `tests`                    |
| `review-security`       | `agent`   | `router`                                                                                                                                            | `results.router.selection.security = true`      | `security`                 |
| `review-performance`    | `agent`   | `router`                                                                                                                                            | `results.router.selection.performance = true`   | `performance`              |
| `review-documentation`  | `agent`   | `router`                                                                                                                                            | `results.router.selection.documentation = true` | `documentation`            |
| `review-duplication`    | `agent`   | `router`                                                                                                                                            | `results.router.selection.duplication = true`   | `duplication`              |
| `normalize-candidates`  | `reduce`  | `review-correctness`、`review-compatibility`、`review-tests`、`review-security`、`review-performance`、`review-documentation`、`review-duplication` | —                                               | `review-normalizer@1`      |
| `judge`                 | `agent`   | `router`、`normalize-candidates`                                                                                                                    | —                                               | `judge`                    |
| `compile-review-report` | `reduce`  | `normalize-candidates`、`judge`                                                                                                                     | —                                               | `review-report-compiler@1` |
| `publish-review`        | `publish` | `compile-review-report`                                                                                                                             | —                                               | `github-pr-review`         |

## 段落顺序和责任

适用于本页全部节点。

**initial** · Host 权限与信任边界 → Host 工作流与 attempt 身份 → 角色资源的业务方法 → Host 工具与挂载 → Host 标注的任务目标 → 不可信 PR 证据（有快照时） → Host Result MCP 操作 → ResultContract 提交规则与示例 → Host 完成检查

**resume** · Host 权限与信任边界 → Host 工作流与 attempt 身份 → Host 错误码、阶段与预算 → 注册的修正资源 → Host 草稿进度与修正动作 → Host Result MCP 操作 → ResultContract 提交规则与示例 → Host 完成检查

## 节点与上下文

ro 表示只读，rw 表示可写。列出的工具为节点能力，Result MCP 另外提供提交和更新。任务、文件和上游结果均不能授予权限。

### `router`

- 角色 `router` · 模型角色 `main` · [`config/prompts/pr-review/router.md`](../../../config/prompts/pr-review/router.md)
- 输出 `selection` · contractId `review-selection@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`

### `review-correctness`

- 角色 `correctness` · 模型角色 `main` · [`config/prompts/pr-review/review-correctness.md`](../../../config/prompts/pr-review/review-correctness.md)
- 输出 `findings` · contractId `review-candidates@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`、`/agent/review/changes.diff`
- finding.category 固定为 `correctness`

### `review-compatibility`

- 角色 `compatibility` · 模型角色 `main` · [`config/prompts/pr-review/review-compatibility.md`](../../../config/prompts/pr-review/review-compatibility.md)
- 输出 `findings` · contractId `review-candidates@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`、`/agent/review/changes.diff`
- finding.category 固定为 `compatibility`

### `review-tests`

- 角色 `tests` · 模型角色 `main` · [`config/prompts/pr-review/review-tests.md`](../../../config/prompts/pr-review/review-tests.md)
- 输出 `findings` · contractId `review-candidates@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`、`/agent/review/changes.diff`
- finding.category 固定为 `tests`

### `review-security`

- 角色 `security` · 模型角色 `main` · [`config/prompts/pr-review/review-security.md`](../../../config/prompts/pr-review/review-security.md)
- 输出 `findings` · contractId `review-candidates@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`、`/agent/review/changes.diff`
- finding.category 固定为 `security`

### `review-performance`

- 角色 `performance` · 模型角色 `main` · [`config/prompts/pr-review/review-performance.md`](../../../config/prompts/pr-review/review-performance.md)
- 输出 `findings` · contractId `review-candidates@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`、`/agent/review/changes.diff`
- finding.category 固定为 `performance`

### `review-documentation`

- 角色 `documentation` · 模型角色 `main` · [`config/prompts/pr-review/review-documentation.md`](../../../config/prompts/pr-review/review-documentation.md)
- 输出 `findings` · contractId `review-candidates@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`、`/agent/review/changes.diff`
- finding.category 固定为 `documentation`

### `review-duplication`

- 角色 `duplication` · 模型角色 `main` · [`config/prompts/pr-review/review-duplication.md`](../../../config/prompts/pr-review/review-duplication.md)
- 输出 `findings` · contractId `review-candidates@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`、`/agent/review/changes.diff`
- finding.category 固定为 `duplication`

### `judge`

- 角色 `judge` · 模型角色 `main` · [`config/prompts/pr-review/judge.md`](../../../config/prompts/pr-review/judge.md)
- 输出 `report` · contractId `review-judge-report@1` · promptVersion 1
- `read-only` · `read`、`glob`、`grep`
- 挂载 `/agent/workspace (ro)`、`/agent/review (ro)`、`/agent/context/nodes/router/selection.json (ro)`、`/agent/context/nodes/normalize-candidates/candidates.json (ro)`
- Host 指引读取 `/agent/review/metadata.json`、`/agent/review/changed-files.json`、`/agent/review/changes.diff`

## 提交格式

每行展示一次 submit_result 的 item 结构及其有效数量。问号表示可选字段。嵌套结构取自契约示例，数组展示元素结构，实际约束以绑定的 validator 为准。

### `review-selection@1`

- `plan: exactly 1` · `{kind: "plan", plan: {version: number, decision: string, risk: string, roles: [{role: string, mandatory: boolean, reason: string, budget: string}], judgeRequired: boolean, context: {mode: string, needsBase: boolean, reason: string}, skipReason: null}}`

run 时 skipReason 为 null，skip 时提供原因字符串。Router 只做规划，不检查 diff hunk。

### `review-candidates@1`

- `summary: exactly 1` · `{kind: "summary", summary: string}`
- `finding: 0 to 20` · `{kind: "finding", path: string, line: number, lineEnd: number, severity: string, category: string, title: string, body: string, evidence: [string], confidence: number}`

新草稿先交 summary，再逐条交 finding。校验允许 summary 后到。已有 finding 时补缺失的 summary，重复的 summary 按 resultId 撤回。

### `review-judge-report@1`

- `report: exactly 1` · `{kind: "report", report: {version: number, summary: string, accepted: [{candidateIds: [string], path: string, line: number, lineEnd: number, severity: string, category: string, title: string, body: string, evidence: [string], confidence: number}], rejected: [{candidateId: string, reason: string, detail: string}], coverage: {degraded: boolean, missingRoles: array, notes: string}}}`

Judge 只裁决挂载的规范化候选。每个 candidateId 必须恰好出现一次。

## 恢复资源

适用于本页全部节点。

同一 attempt 最多恢复 1 次。

- `RESULT_MISSING` → [`config/prompts/resume/result-missing.md`](../../../config/prompts/resume/result-missing.md) · 保留已接受的条目，仅补交缺项。
- `RESULT_INVALID` → [`config/prompts/resume/result-invalid.md`](../../../config/prompts/resume/result-invalid.md) · 按 resultId 完整替换错误项，或撤回重复项。

恢复使用同一 session 和草稿，省略原始角色与任务正文。Host 只投影安全字段路径、当前计数、必要引用和剩余容量。新 attempt 从空草稿重新组装 initial。

<!-- END GENERATED: prompt-assembly -->
