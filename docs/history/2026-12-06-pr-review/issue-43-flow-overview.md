# Issue #43 · Agent 流程与执行配置（历史概览）

> **历史状态。** 本文描述 v2 cutover 前的流程。当前生产只有声明式 `comment` 与 v2 `pr-review`；现行行为以 [architecture](../../architecture.md)、仓库代码、测试和生成文档为准。

## 1. 触发入口、执行配置与仓库设置

| 配置            | 职责                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub workflow | 定义触发时机和要调用的流程，例如 `pr-review` 或 `comment`。                                                                                      |
| 流程执行配置    | 每个流程各有一份配置，定义任务范围、prompt、可用资源和结果交付。`comment` 首版共用一套配置，以 `head` 只读仓库并发表评论。代码修改流程后续适配。 |
| 仓库级配置      | 为各流程提供 backend、主模型、子模型、超时和诊断级别。                                                                                           |

## 2. 流程执行配置字段

| 字段                       | 可选值或形状                                                       | 用途                                                   |
| -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `schemaVersion`、`version` | `schemaVersion` 首版为 `1`，`version` 为正整数                     | 标识配置格式和执行配置版本。                           |
| `scope`                    | `head` 加可选的 `diff`、`base`，或单独的 `worktree`                | 决定可见任务目录、默认工作目录以及文件写权限。         |
| `prompt`                   | 已登记的任务 prompt                                                | 说明任务目标、何时调用哪些子 agent，以及如何交付结果。 |
| `agents`                   | 一个主 agent，零个或多个具名原生子 agent                           | 声明 agent 指令和工具。宿主从仓库级配置解析对应模型。  |
| `agents.tools`             | `list`、`read`、`search`、`write`、`shell.exec` 的子集             | 选择后端工具。`write` 仅能用于 `worktree`。            |
| `skills`                   | 已登记的 skill 引用列表，可为空                                    | 宿主初始化工作目录时安装所选资源。                     |
| `output`                   | 已登记的版本化契约，例如 `pr-review-report@1` 或 `comment-reply@1` | 选择主 agent 向宿主提交的结构化结果及其校验规则。      |
| `publish`                  | 已登记的发布方式，例如回复、审查报告或工件                         | 选择宿主处理通过校验的结果的方式。                     |

| 范围                        | 可见的任务内容                             | 默认工作目录      | 任务文件权限 |
| --------------------------- | ------------------------------------------ | ----------------- | ------------ |
| `head`，可加 `diff`、`base` | 目标提交快照和选中的差异资料、基准提交快照 | `head` 根目录     | 只读         |
| 单独的 `worktree`           | 本次任务的目标仓库工作区                   | `worktree` 根目录 | 可读写       |

宿主从 `scope` 推导挂载权限和默认工作目录。Bubblewrap 只暴露选中的任务目录，宿主 checkout 留在沙箱外。CLI 启动前，宿主将所选 skills 和子 agent 定义装到后端可发现的位置，主 agent 按任务 prompt 调用子 agent。 [现有挂载实现](../../../base-action/src/runtime/isolated-cli.ts)

## 3. 仓库级配置字段

| 字段             | 可选值或形状                                                                                               | 对应现有设置                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `backend`        | `codex`、`claude`、`codebuddy`。默认 `codex`。                                                             | `AGENT_BACKEND`                                              |
| `mainModel`      | Codex 和 Claude 使用与后端协议兼容的模型目录引用。CodeBuddy 使用可选的原生模型 ID，缺省时用 CLI 默认模型。 | `CODEX_MAIN_MODEL`、`CLAUDE_MAIN_MODEL` 或 `CODEBUDDY_MODEL` |
| `subagentModel`  | 适用于 Codex 和 Claude，使用与后端协议兼容的模型目录引用。CodeBuddy 首版沿用与主 agent 相同的模型。        | `CODEX_SUBAGENT_MODEL` 或 `CLAUDE_SUBAGENT_MODEL`            |
| `timeoutSeconds` | 正整数秒数。当前默认 `1800`。                                                                              | `AGENT_TIMEOUT_SECONDS`                                      |
| `diagnostics`    | `summary`、`full`。默认 `summary`。                                                                        | `AGENT_DIAGNOSTIC_MODE`                                      |

Codex 的角色模型目前可选 `allin-ai/gpt-6.2-sol` 或 `opencode/deepseek-v4.1-flash`。Claude 当前目录中可选 `opencode/deepseek-v4.1-flash`。两家现有配置都要求填写两个角色。凭据仍来自 GitHub Secrets，由宿主解析和注入。 [配置参考](../../guides/configuration.md#what-to-configure) · [模型目录](../../../src/providers/model-catalog.json) · [角色解析](../../../src/providers/model-routing.ts)

## 4. 接口工具怎么映射到三家后端

首版由 Backend Driver 将 `agents.tools` 声明的能力映射到后端自带工具。统一文件工具的 MCP 接口留待后续评估。

| 接口能力                    | Codex                                 | Claude Code     | CodeBuddy Code  |
| --------------------------- | ------------------------------------- | --------------- | --------------- |
| `list` · 按路径模式查找文件 | `exec_command`，例如运行 `rg --files` | `Glob`          | `Glob`          |
| `read` · 读取文件内容       | `exec_command`，例如运行 `sed`        | `Read`          | `Read`          |
| `search` · 搜索文件内容     | `exec_command`，例如运行 `rg`         | `Grep`          | `Grep`          |
| `write` · 新建或修改文件    | `apply_patch`                         | `Write`、`Edit` | `Write`、`Edit` |
| `shell.exec` · 执行命令     | `exec_command`                        | `Bash`          | `Bash`          |

Codex 的 `list`、`read` 和 `search` 都需要开放 `exec_command`。即使执行配置只声明 `read`，Codex 侧拿到的仍是通用命令工具。只读运行由宿主以只读方式挂载工作区，并通过运行时沙箱约束写入。

[现有 CLI 配置](../../../base-action/src/backends/cli-stream.ts) · [Codex 工具与运行配置](../../base-action/backend/codex.md) · [CodeBuddy 工具策略](../../base-action/backend/codebuddy.md)

## 5. 数据怎么流动

### 5.1 Linux runner 启动宿主

GitHub workflow 接收 PR 或评论事件，在 `ubuntu-24.04-firewall` 上调用固定版本的 Action，并指定 `pr-review` 或 `comment`。Action 自己的代码目录提供执行配置、Driver 和流程资源。workflow 的 checkout、Action 自己的代码目录、交给 agent 的目标快照各自有独立用途。

宿主先读取该流程的执行配置，再合并仓库级的 backend、模型与超时设置。它从事件确定要审查的仓库、提交以及应回复的 Issue 或 PR，从 `scope` 算出要准备哪些文件、CLI 从哪里启动，以及各目录的挂载权限。选定的 CLI 由宿主按项目锁定版本准备。 [现有 workflow](../../../.github/workflows/claude-review.yml) · [宿主入口](../../../src/entrypoints/run.ts)

### 5.2 拉取目标提交，准备远端目录

宿主在 runner 上为每次任务创建一个独立的临时根目录。Git 拉取在沙箱外完成。先固定本次任务的目标提交，有 PR 基准时也固定比较用的提交，再导出所选快照。若 `scope` 包含 `diff`，宿主用固定的 PR 比较范围生成 diff，同时把同一份 diff 留给结果校验器定位行号。

#### Linux runner 上的文件布局

目录名是当前多 Reviewer flow 的实现示意。`$GITHUB_ACTION_PATH` 指固定版本的宿主 Action，`$GITHUB_WORKSPACE` 是 workflow 执行 checkout 时使用的工作区。宿主在 `$RUNNER_TEMP` 下为每次任务创建独立目录。

```text
$GITHUB_ACTION_PATH/
├── src/                                宿主入口、Driver、校验器和发布器
├── 流程执行配置、prompt 和子 agent 定义
└── .agents/skills/<skill>/             宿主维护的 skill，含 SKILL.md 和随附资源

$GITHUB_WORKSPACE/                      workflow checkout，如该 job 执行了 checkout

$RUNNER_TEMP/agent-pr-review-multi-<id>/
├── snapshot/
│   ├── workspace/                      目标提交快照，含 Driver 注入的项目资源
│   ├── base/                           可选的基准提交快照
│   └── review/                         可选的 PR diff 与文件元数据
├── context/                            Host 校验后的 stage-results 与 candidates
├── stages/<stageId>/
│   ├── ipc/result.sock                 stage 专属 Result MCP socket
│   └── home/                           stage 专属 CLI HOME
├── temp/<stageId>/
│   └── agent-runs/<run-id>/            managed CLI 临时 events/result/native
├── runtime/
│   ├── runtime/                        Host 注入的 CLI 与 bin
│   └── install/                        共享安装暂存区
```

只读多 Reviewer 任务创建共享的 `snapshot/workspace/` 和按配置选中的 `snapshot/base/`、`snapshot/review/`。`comment` 和 legacy `pr-review` 仍使用各自的 `$RUNNER_TEMP/agent-<flow>-<id>/` 单 stage 布局，其中 head 位于 `scopes/head/`。结果 MCP 在宿主侧运行，ResultDraft 只保存在该进程的内存中。脱敏诊断位于独立的 `$RUNNER_TEMP/agent-diagnostics/` 根目录，`agent.json` 提供身份，`stages.json` 提供多 Agent 索引；它们不属于上面的 review-run 树。

#### Bubblewrap 内的任务文件布局

Driver 将 flow scope 映射到 `/agent`。下图并列列出三家后端的资源位置。每次任务只注入所选 backend 和流程声明的资源。

```text
/agent/
├── workspace/                          CLI 的 cwd
│   ├── 目标仓库文件                     来自 snapshot/workspace（只读）或 worktree（可读写）
│   ├── .agents/
│   │   └── skills/<skill>/
│   │       ├── SKILL.md                Codex 和 CodeBuddy 的项目 skill
│   │       └── …                       skill 随附资源
│   └── .codebuddy/
│       └── agents/<agent>.md           CodeBuddy 原生子 agent 定义
├── base/                               选中 base 时挂载，只读
└── review/
    └── changes.diff                    选中 diff 时挂载，只读

<CLI runtime>/bin/                      当前 CLI 和运行依赖，只读
<CLI home>/                             当前任务的隔离 HOME，会话状态可写
├── <CODEX_HOME>/agents/<agent>.toml    Codex 原生子 agent 定义
└── <CLAUDE_CONFIG_DIR>/
    ├── agents/<agent>.md               Claude 原生子 agent 定义
    └── skills/<skill>/SKILL.md          Claude 的 skill 入口及随附资源

/tmp/                                   沙箱私有临时目录
```

`<CLI runtime>` 和 `<CLI home>` 对应宿主任务目录中的共享 `runtime/` 和 stage 专属 `stages/<stageId>/home/`，具体挂载点由 Driver 设置。当前只读 flows 将 head/workspace scope 映射为 `/agent/workspace`。宿主的 Action 代码、Git 拉取目录、诊断目录和 GitHub 凭据留在沙箱外。 [现有目录隔离](../../../base-action/src/runtime/isolated-cli.ts) · [现有 PR 快照准备](../../../src/github/pr-agent-review.ts)

### 5.3 拷贝 skills，生成 agent 定义

宿主按执行配置中的 `skills`、`agents` 和 `prompt`，从固定版本 Action 管理的资源里选取本次任务所需的文件。Driver 复制 skill 的说明及其引用的随附文件，把具名子 agent 定义生成对应后端的格式，并写好模型、工具和结果 MCP 的启动配置。宿主给自己注入的 skill 和子 agent 名称追加本次任务的随机后缀，Driver 用实际名称生成目录、定义和 prompt 中的引用。主任务 prompt 在启动 CLI 时传入，包含事件输入、可读路径、子 agent 调度说明和结果交付要求。

- Codex 的子 agent 定义为 TOML。启动时优先使用宿主准备的独立 `CODEX_HOME/agents`。Skill 可按 Driver 的加载方式暂存到工作目录下的 `.agents/skills/`。
- Claude 的 skill 源文件也维护在宿主的 `.agents/skills/`。Driver 将选中的 skill 拷贝到独立的 `$CLAUDE_CONFIG_DIR/skills/`，并将子 agent 定义放进同一配置根下的 `agents/`，以用户配置来源加载。
- CodeBuddy Code 的项目 skill 和 Codex 共用 `.agents/skills/` 布局，子 agent 定义放在 `.codebuddy/agents/`。流程声明子 agent 或 skill 时，Driver 需要开放对应的 `Agent` 或 `Skill` 工具。主 agent 和子 agent 沿用同一个 `CODEBUDDY_MODEL`。

项目级文件在任务快照的暂存阶段放入 CLI 可发现的位置，再挂成只读。可写任务可由宿主把初始化资源单独挂为只读，后续采集改动时排除这些资源。三家的非交互加载已有 Windows 探针记录。CodeBuddy 锁定版的探针使用 `.codebuddy/skills/`。Linux 验收需覆盖设计采用的 `.agents/skills/` 加载路径，以及各后端对目标仓库项目配置的自动加载行为。 [锁定版本探针](issue-43-execution-config.md#9-锁定版本的本地验证)

### 5.4 在 Bubblewrap 内启动 CLI

宿主先启动本次任务的结果 MCP，并绑定流程的 `output` 契约、校验函数及目标提交信息。Driver 再用 Bubblewrap 挂载本次任务的文件、初始化资源和 CLI 运行目录，设置默认工作目录，然后启动非交互 CLI。GitHub job token 和宿主 checkout 留在外层，CLI 只接收所选后端运行所需的配置和凭据。Driver 把本次 MCP 的连接配置交给 CLI。若需恢复会话，仍连接由宿主持有的同一结果进程。

主 agent 用后端原生工具读任务文件。需要分工时，它按照 prompt 调用本次已加载的原生子 agent。子 agent 在同一任务的外层文件边界内运行，通过后端原生机制把结论交还主 agent。本地探针确认三家默认继承结果 MCP。Claude 和 CodeBuddy 可以在子 agent 定义中过滤结果工具，Codex 已验证可在宿主侧按调用来源拒绝子 agent。Linux 集成待验收。 [MCP 探针](issue-43-execution-config.md#结果-mcp-的继承与按角色限制)

### 5.5 逐条交付，CLI 退出后由宿主收尾

主 agent 调用 `submit_result` 逐条提交结果。MCP 对每条调用当前流程的校验器，成功就存入内存并返回条目编号，失败就当场返回字段和原因。主 agent 可按编号用 `update_result` 修改或撤回。`pr-review` 可分开交总结和各条 finding，允许只有总结。`comment` 交一条回复正文。

CLI 正常退出且已接收的请求处理完毕后，宿主要求结果 MCP 组装并校验整份草稿。若缺少有效回复或其他必填内容，支持恢复且还有剩余时间的 Driver 可以恢复原会话补交一次，继续使用同一个 MCP、草稿和条目编号。整稿通过时，宿主取得结构化结果。补交后仍失败或 MCP 已异常退出时，宿主记录本次交付失败。

### 5.6 宿主把结果发回 GitHub，再清理任务

宿主根据 `publish` 准备 GitHub 请求。请求的目标仓库和会话取自宿主绑定的事件上下文，正文和行内意见取自已校验的结果。

- `pr-review` 发布前重新核对 PR 状态、base 和 head。提交仍匹配时，宿主核对行内意见在本次 diff 中的文件和行号，再把总结及意见作为一份 review 提交到该 PR。提交已更新时记录过期，结束本次发布。
- `comment` 按触发位置发布。普通 Issue 或 PR 会话评论回到原会话，PR 行内评论回到原线程。PR 回复发布前复核状态、base 和 head，快照过期时结束本次发布。

发布在沙箱外使用当前 job token。按 `gh` 发布的方案，由宿主以 `GH_TOKEN` 调用 `gh api`，向 PR review、行内线程回复或会话评论接口发送请求，以 GitHub 返回的结果记录发布状态。现有宿主发布器使用 Octokit 调用同一组接口。 [现有发布实现](../../../src/github/pr-agent-review.ts)

发布结束，或任务因超时、取消、执行或交付失败而终止时，宿主停止本次运行的进程并关闭结果 MCP，释放内存草稿，清理快照、diff、初始化资源和 CLI 会话。宿主向 workflow 返回任务及发布状态，保留脱敏诊断。 [现有运行收尾](../../../src/managed-agent.ts)

## 6. 结果交接与会话

`submit_result` 每次提交一条。结果 MCP 当场校验，通过后返回编号并存入内存。`update_result` 按编号修改或撤回。`pr-review` 和 `comment` 各自提供校验函数，由 MCP 通过统一接口调用。

`comment` 的回复正文以 `submit_result` 为唯一入口。CLI 正常退出后，宿主要求 MCP 校验整份结果。缺少有效回复时，支持恢复的后端可在原会话补交一次。结果 MCP 由宿主启动，同一任务内跨 CLI 退出和补交复用草稿。结果 MCP 进程退出时，内存草稿随之释放。

Codex 首版省略 `--ephemeral`，会话留在当前任务的隔离目录里。宿主在任务结束后清理会话并关闭结果 MCP。

## 7. 文档自动生成

沿用 [`scripts/generate-docs.ts`](../../../scripts/generate-docs.ts)。流程和仓库配置的字段、可选值、默认值，工具与后端的映射，以及结果工具的参数和回执，由运行时使用的配置 schema 和注册表生成。CLI 启动示例由实际参数构造函数生成。实现时把这些内容接到现有生成区块，由 `bun run docs:generate` 更新，CI 用 `bun run docs:check` 检查。

[详细接口、运行边界与后端验收](issue-43-execution-config.md) · [首版接口草案](issue-43-execution-config.md#11-首版接口草案) · [两份流程执行配置草案](issue-43-execution-config.md#12-comment-与-pr-review-执行配置草案)
