# PR review flow

`pr-review` 是当前唯一 PR review flow，用于 same-repository PR 的自动 opened review 和显式 `@agent review-pr`。它在同一份 immutable head/diff snapshot 上运行 Router、Router 选择的 Specialist、Normalizer、Judge、report compiler 和 Host publisher。

## 图

```text
router
  -> review-correctness?      (when router.selection.correctness)
  -> review-compatibility?    (when router.selection.compatibility)
  -> review-tests?            (when router.selection.tests)
  -> review-security?         (when router.selection.security)
  -> review-performance?      (when router.selection.performance)
  -> review-documentation?    (when router.selection.documentation)
  -> review-duplication?      (when router.selection.duplication)
  -> normalize-candidates
  -> judge
  -> compile-review-report
  -> publish-review
```

`?` 表示节点始终存在于编译后的固定图中，但只有 Router 对应字段为 `true` 时才激活。定义来源：[`config/flows/pr-review.yml`](../../../config/flows/pr-review.yml)。

## Node contract

| Node                    | 类型      | 输入                                                | Canonical output                     | 作用                                   |
| ----------------------- | --------- | --------------------------------------------------- | ------------------------------------ | -------------------------------------- |
| `router`                | `agent`   | `head`、`diff`                                      | `review-selection@1.selection`       | 选择适用的 Specialist                  |
| `review-*`              | `agent`   | `head`、`diff`                                      | `review-candidates@1.findings`       | 独立领域审查                           |
| `normalize-candidates`  | `reduce`  | 七个 candidates refs                                | `normalized-candidates@1.candidates` | 过滤 null、校验、去重、稳定排序        |
| `judge`                 | `agent`   | head、diff、Router selection、normalized candidates | `review-judge-report@1.report`       | 只裁决已有 candidate                   |
| `compile-review-report` | `reduce`  | Judge report、normalized candidates                 | `pr-review-report@1.report`          | 校验 candidate provenance 并生成发布稿 |
| `publish-review`        | `publish` | compiled report                                     | `publication-result@1.publication`   | 发布 GitHub `COMMENT` review           |

所有 LLM 节点使用 run-level `main` model role。它们是 Host 启动的 top-level Agent node，不通过 native subagent 编排；CodeBuddy 的内部 subagent 行为不改变这一 Host-owned graph。

## Specialist 选择

Router 输出七个 boolean：

```text
correctness
compatibility
tests
security
performance
documentation
duplication
```

可以采用任意适用组合，不设“最多两个”限制。未选中的 Specialist 产生 `skipped`，不产生 business output；reduce 将 skipped input 解析为 `null`。任一已选 Specialist 失败则 fail closed，不发布部分 review。

## Context 与隔离

- Public scope 固定为 `head` 和 `diff`。
- 每个 Agent attempt 有独立 HOME、TMPDIR、Result MCP socket、ResultDraft 和 diagnostics。
- Judge 只读取声明过的 `/agent/context/nodes/<nodeId>/<output>.json`，不读取 `meta.json` 或未声明 output。
- Agent 不接收 GitHub token、其他 backend key 或 publisher API。

## Limits 与 deadlines

| 项目                        | 限制                                  |
| --------------------------- | ------------------------------------- |
| Workflow deadline           | 7200s                                 |
| Agent node attempt          | 1800s，且不超过剩余 workflow deadline |
| Reduce / publish attempt    | 120s，且不超过剩余 workflow deadline  |
| Findings per specialist     | 20                                    |
| Global candidates           | 140                                   |
| Native subagent graph nodes | disabled                              |
| Automatic node retry        | 0                                     |
| Result MCP resume           | 最多 1 次                             |

## Result 与失败

- Router plan 必须通过 `review-selection@1` 校验。
- Specialist 输出必须通过路径、diff 行号、证据和数量限制。
- Normalizer 生成 Host-owned candidate ID；exact duplicates 合并，source evidence 保留。
- Judge 只能接受、拒绝、合并或排序已有 candidate，不能新增 finding。
- Compiler 在 accepted candidate ID 缺失、重复、未知或无法溯源时 fail closed。
- Publication 不在模型进程中执行；发布规则见 [PR review publication](pr-review-publication.md)。

## 相关文档

- [Trigger 和 wrapper 映射](README.md)
- [Workflow compiler](../workflow/compiler.md)
- [Scheduler](../workflow/scheduler.md)
- [Node state and named outputs](../workflow/node-state.md)
- [Result MCP](../workflow/result-mcp.md)
- [Result store and Context](../workflow/result-store-and-context.md)
- [Transform handlers](../workflow/transforms.md)
- [Runtime diagnostics](../workflow/diagnostics.md)
