# Current flow map

GitHub workflow 负责事件、权限和 Action 版本。`config/flows/*.yml` 声明 flow graph，由 Host workflow runtime 编译执行。`comment` 和 `pr-review` 使用只读仓库快照。`implement` 和 `implement-pr` 使用授权后的可写 Git 工作区。

## Trigger 到 flow

| 事件                                           | GitHub workflow wrapper                                                 | Flow                                                | 发布                     |
| ---------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------- | ------------------------ |
| Issue conversation 评论以 `@agent` 开始        | [`claude.yml`](../../../.github/workflows/claude.yml)                   | `comment`                                           | Issue conversation reply |
| PR conversation 评论以普通 `@agent` 开始       | [`claude.yml`](../../../.github/workflows/claude.yml)                   | `comment`                                           | PR conversation reply    |
| PR conversation 评论以 `@agent review-pr` 开始 | [`pr-review-multi.yml`](../../../.github/workflows/pr-review-multi.yml) | `pr-review`                                         | 正式 `COMMENT` review    |
| Same-repository PR `opened`                    | [`pr-review-multi.yml`](../../../.github/workflows/pr-review-multi.yml) | `pr-review`                                         | 正式 `COMMENT` review    |
| Event-routed reusable caller                   | [Shared workflow contract](../../workflows/shared-agent-flows.md)       | `comment`、`pr-review`、`implement`、`implement-pr` | 对应 publisher           |

评论必须在第一个非空位置以 `@agent` 开始。Issue/PR body、Review body、inline review comment 和 `issues.opened` 不触发 Agent flow。

## 两类文档

- [`docs/workflows/`](../../workflows/README.md) 描述 GitHub workflow wrapper：事件、权限、runner、Action pin 和 artifact upload。
- 本目录描述内部 flow：节点图、scope、Result MCP、contracts、transform 和 publisher。

## Backend 选择

一次 run 只有一个 backend 和一套 role model：

```text
explicit caller selection > caller repository AGENT_BACKEND > codex
```

Codex 使用 main/subagent role 配置；CodeBuddy 只使用一个主模型。Backend/model 不能按节点覆盖。

## Flow 文档

- [Comment flow](comment.md)
- [PR review flow](pr-review.md)
- [PR review publication](pr-review-publication.md)

## 配置与实现入口

- [Generated configuration reference](../../../config/README.md)
- [Workflow compiler](../workflow/compiler.md)
- [Scheduler](../workflow/scheduler.md)
- [Node state and named outputs](../workflow/node-state.md)
- [Result MCP](../workflow/result-mcp.md)
- [Transform handlers](../workflow/transforms.md)
- [Runtime diagnostics](../workflow/diagnostics.md)
