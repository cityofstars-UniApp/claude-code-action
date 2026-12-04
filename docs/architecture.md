# 多后端 Action 架构

## 当前实现

仓库 workflow 和根 Action 各有自己的默认值。普通 Issue 的 `@agent` 评论和可复用 prompt 任务默认选 Codex。PR 评论和自动 PR review 走 Claude。直接调用根 Action 仍默认走 Claude 兼容路径。触发条件和配置入口见 [工作流](workflows/README.md) 与 [配置](guides/configuration.md)。

| 层               | 职责                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub workflow  | 根据事件和调用参数选择后端，检查调用者或 fork，向对应的 Action 步骤传入配置。执行 agent 的 job 使用 `ubuntu-24.04-firewall`。             |
| 根 Action        | 处理 GitHub 鉴权、事件权限、工作区、运行报告和分支交付。入口 `src/entrypoints/run.ts` 直接导入 `base-action/` 中的 TypeScript。           |
| 受管 CLI         | Linux x64 上准备 Codex `0.173.0` 或 CodeBuddy `2.188.1`，检查版本与 Bubblewrap 后启动 CLI。共享 runner 负责超时、取消、清理及规范化输出。 |
| 独立 base-action | 保留 Claude 兼容路径。SDK 适配器按 backend、平台和策略检查资格，生产入口缺少可信宿主时拒绝候选契约。                                      |

受管 Issue 任务从 Git 提交导出可写工作区。宿主在成功且有改动时提交并推送任务分支，跟踪评论和摘要报告交付状态。可复用的受管 prompt 任务使用只读快照，向调用方返回运行状态等标量。PR 创建和合并由维护者处理。

根 Action 和独立 base-action 各自通过分发根的 `node_modules` 解析固定 SDK。原来的 `base-action/runtime-sdks/<backend>` 清单和锁文件已在统一依赖布局时移除。

Codex 双平台网关由根 Action 按需启动。隔离区内的 Codex 通过临时环回地址发出 Responses 请求，只取得本次运行的网关 token。宿主按模型路由并使用各自的上游凭据。版本化清单配置 Allin AI 主模型与 OpenCode Go 子模型，使用 V1 委派。详情见 [网关配置](base-action/backend/codex.md#managed-codex-responses-gateway)。

Windows 本地验证覆盖替身网关、受管 CLI 和 workflow 检查。本机 Codex CLI `0.173.0` 已加载版本化模型清单。真实上游鉴权与 GitHub 托管 runner 上的安装、隔离、取消和委派待验收。相关入口见 [验证状态](README.md#verification-status)。

[Historical design and validation records](history/MULTI_CLI_ARCHITECTURE.md)
