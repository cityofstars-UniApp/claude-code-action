# Issue #43 · Agent 执行配置与 Backend Driver（历史设计）

**历史设计。** 本文中的 v1 flow 配置、旧 `pr-review` 和 `pr-review-multi` 路由已被 v2 声明式 `comment`/`pr-review` 取代；现行行为以 [architecture](../../architecture.md)、仓库代码、测试和生成文档为准。

## 1. 触发入口与运行职责

GitHub workflow 选择流程和触发条件。`pr-review` 和 `comment` 各有一份执行配置。`comment` 首版使用 `head` 只读目标仓库并发表评论，共用 prompt、agent 集合和输出契约。事件提供输入与回复目标。代码修改流程后续适配。将来 PR 评论需要独立行为时，可登记自己的流程。仓库级配置提供 backend、主模型、子模型、超时和诊断级别。

宿主准备目标文件、初始化工作目录、启动结果 MCP 和主 CLI，最后发布通过校验的结果。Backend Driver 封装后端工具映射、模型路由、原生 agent 和 skill 安装位置，以及 CLI 的启动和恢复。运行期复用已有进程监督、取消和清理。 [现有入口](../../../src/entrypoints/run.ts) · [Managed runner](../../../src/managed-agent.ts) · [CLI 参数构造](../../../base-action/src/backends/cli-stream.ts)

## 2. 流程执行配置 v1

| 字段                       | 约束                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`、`version` | 首版 schema 为 `1`。配置版本为正整数。配置、工具映射和结果契约通过静态 schema 或注册项公开，供运行时和文档生成器共用。 |
| `scope`                    | 只读组合包含 `head`，可加入 `diff` 和 `base`。可写组合只有 `worktree`。                                                |
| `prompt`                   | 注册的任务 prompt，负责说明子 agent 的调用时机和结果提交协议。                                                         |
| `agents`                   | 一个主 agent、零个或多个具名原生子 agent。声明指令和逻辑工具，按主／子模型角色解析。                                   |
| `skills`                   | 流程选用的已登记 skills。                                                                                              |
| `output`、`publish`        | 流程注册的输出契约和宿主发布方式。                                                                                     |

例如，`pr-review` 可以声明 `head` 和 `diff`、一个主审查 agent 和一个测试覆盖子 agent，输出契约选 `pr-review-report@1`。`comment` 首版声明 `head` 和一个主 agent，输出契约选 `comment-reply@1`，事件数据提供评论内容和回复目标。[两份执行配置草案见第 12 节](#12-comment-与-pr-review-执行配置草案)。

## 3. 文件范围与工作目录

| 条目       | 含义                                                       | 挂载   |
| ---------- | ---------------------------------------------------------- | ------ |
| `head`     | 目标提交的快照，也是只读运行的默认工作目录。               | 只读   |
| `base`     | 需要对照时提供的基准提交快照。                             | 只读   |
| `diff`     | 宿主生成的差异文件。                                       | 只读   |
| `worktree` | 为本次任务准备的可修改工作区，也是可写运行的默认工作目录。 | 可读写 |

Compiler 校验范围的组合，并推导 CLI 的 `cwd` 和 Bubblewrap 挂载表。只读任务的 `head`、`base` 和 `diff` 各自独立挂载。可写任务仅挂载本次任务的 `worktree`。宿主 checkout 和其他任务的目录都留在外层。配置层的文件写权限由 `scope` 唯一推导。`agents.tools` 可选择是否提供专用编辑工具。开放通用 shell 时，可写工作区里的 shell 命令也能写文件。

## 4. 工作目录初始化与 Backend Driver

宿主先准备源代码和差异，再从宿主受信任的资源中选取执行配置声明的 skills、agent 定义和 prompt。Driver 生成后端所需格式，在 CLI 启动前将文件放进其可发现的项目位置。只读任务在快照暂存阶段初始化，再以只读方式挂载。可写任务由宿主挂载初始化资源，以只读方式提供给 CLI。宿主采集变更时排除初始化资源。

| 后端           | 项目子 agent 定义        | 项目 skill 位置   |
| -------------- | ------------------------ | ----------------- |
| Codex          | `.codex/agents/*.toml`   | `.agents/skills/` |
| Claude Code    | `.claude/agents/*.md`    | `.claude/skills/` |
| CodeBuddy Code | `.codebuddy/agents/*.md` | `.agents/skills/` |

表中是各 CLI 自身发现项目资源的位置。三家共用宿主仓库的 `.agents/skills/` 作为 skill 源目录。Claude Driver 将选中的 skill 安装到隔离的 `$CLAUDE_CONFIG_DIR/skills/`，子 agent 安装到同一配置根下的 `agents/`。Claude Code 的项目加载路径是 `.claude/skills/`。在本机 `2.1.333` 的对照测试中，开启项目配置来源后发现了 `.claude/skills/` 中的 skill，项目根的 `.agents/skills/` 中的 skill 未被发现。将隔离配置根命名为 `.agents` 并通过 `CLAUDE_CONFIG_DIR` 指定后，该目录下的 `skills/` 可以加载。 [Claude Code skill 目录](https://code.claude.com/docs/en/skills#where-skills-live)

CodeBuddy 使用 `.agents/skills/` 的项目加载路径需在 Linux 锁定版验收。各 CLI 的启动限制见第 9 节。Driver 应从宿主控制的资源加载定义。宿主给注入的 skill 和子 agent 名称追加一段任务级随机后缀，安装路径、定义和 prompt 引用使用同一个实际名称。宿主在同次任务恢复时复用该名称映射。目标仓库里的项目配置是否被 CLI 自动加载，仍需纳入 Linux 验收。Driver 使用真实的后端工具映射，Codex 查读依赖 `exec_command`，Claude Code 和 CodeBuddy 使用 `Glob`、`Read`、`Grep`。文件写入由外层挂载控制。配置要求的能力无法落实时，预检返回能力错误。

## 5. 原生子 agent 调度

流程提供可调用的子 agent 定义，任务 prompt 指定何时调用、传什么任务和如何使用结果。主 agent 在原生 CLI 会话里发起调用与等待，子 agent 通过原生机制回传结果。发布结果由主 agent 调用结果 MCP 交付。子 agent 共用本次运行的外层文件边界。各后端的工具、模型与结果 MCP 限制见第 9 节。Driver 落实后端支持的工具约束，任务 prompt 定义流程调度。

## 6. 结果交接与会话

### 逐条提交与宿主收尾

结果 MCP 每次任务启动一次，在内存中保存有界草稿、条目编号和请求回执。`pr-review` 和 `comment` 各自注册版本化的输出契约与校验函数。宿主根据流程和 `output` 为 MCP 绑定契约和任务快照。主 agent 只能访问本次任务的结果工具，校验器接收已绑定的上下文。

| 接口             | 调用方                                  | 行为                                                                                                |
| ---------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `submit_result`  | 主 agent                                | 提交一条结构化结果。MCP 调用 `validateItem`，通过后暂存并立即返回编号，失败时返回字段和原因。       |
| `update_result`  | 主 agent                                | 按编号修改或撤回本任务的条目。修改通过同一条目校验后替换，失败时保留原条目。                        |
| `validateResult` | 结果 MCP 代表宿主调用当次流程绑定的函数 | 主 CLI 正常结束且已接收的工具请求处理完毕后，组装并校验整份草稿。完成后由宿主锁定并取得结构化结果。 |

同一提交请求重试时复用原回执。`pr-review-report@1` 可分别提交总结和每条 finding，校验路径和行号时使用本次 diff。整份报告要求总结，允许 findings 为空。`comment-reply@1` 要求一条有效回复正文，第二次新增正文可以提示 agent 通过原编号修改。

### 漏交、恢复与发布

`comment` 的回复正文只通过 `submit_result` 进入草稿。CLI 自己输出的终止文本只属于运行记录。主 CLI 正常结束后草稿缺少有效正文，宿主记录 `missing-result`。Driver 支持恢复且流程仍有剩余时间时，宿主在原会话发起一次补交，保留原 MCP 进程、草稿及条目编号。其他整稿校验失败可走同一补救回合。补交后仍失败时按输出失败结束。

Codex 首版省略 `--ephemeral`。恢复使用原会话 ID、隔离目录和同一任务文件范围，沿用原截止时间。宿主启动并监督结果 MCP，使结果进程跨 CLI 退出和补交保持存活。CLI 重连时复用草稿。结果 MCP 异常退出时，内存草稿随进程丢失，本次任务交付失败。任务结束后关闭结果进程并清理隔离目录。 [现有启动参数](../../../base-action/src/backends/cli-stream.ts) · [现有清理阶段](../../../src/managed-agent.ts)

结果通过校验后由宿主执行 `publish`。`comment` 共用一个流程，普通 Issue 或 PR 会话评论回到原会话，PR 行内评论回到原线程。涉及 PR 的结果发布前，宿主重新核对 PR 状态、base 和 head，快照过期时结束本次发布。输出及发布失败分别记录。平台发布由现有宿主接口负责。 [现有验证与发布](../../../src/github/pr-agent-review.ts)

## 7. 诊断

沿用现有 managed diagnostics，记录执行配置版本、`scope`、所选 backend 和模型角色、阶段、耗时和稳定错误码。条目正文、源码、diff、prompt 和运行凭据留在各自的运行边界内。可从后端获得的子 agent 生命周期事件用于诊断。 [现有 diagnostics](../../base-action/diagnostics.md)

## 8. 实现与验收

1. 用新版流程执行配置声明 `scope`。`AGENT_PR_REVIEW_CONTEXT` 仍为 obsolete；`managed_pr` 和 `managed_pr_context` 已从当前路由面移除，scope 只来自 `config/flows/*.yml`。
2. 验证 `scope` 组合、挂载与默认工作目录，核对初始化文件加载及待交付变更。按锁定 CLI 验证原生子 agent、主／子模型分配和工具映射。
3. 验证结果 MCP 的逐条回执、修改与撤回、CLI 正常退出后收尾、漏交时复用草稿，以及 MCP 进程终止时的失败行为。
4. 把配置、工具映射和结果契约接入自动文档生成，按仓库本地检查要求验证。 [本地检查](../../guides/development-environment.md#local-checks)

## 9. 锁定版本的本地验证

在 Windows x64 用锁定版本 CLI、独立配置目录和合成项目执行非交互探针。回环服务用模拟模型响应触发原生子 agent，并记录实际请求的模型 ID。项目 agent 加载以自定义定义出现在请求中且子调用执行该定义为准。Skill 加载以其说明进入模型上下文为准。

| 后端                     | 非交互加载实测                                                                                                                                                                                                                              | 子模型实测                                                                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex `0.173.0`          | 受信任的合成项目加载 `.codex/agents/*.toml` 和 `.agents/skills/`。独立 `CODEX_HOME/agents` 也加载了子 agent。保留当前 `--ignore-user-config` 的未受信任项目样例只加载 skill，未发现项目子 agent。`--trust` 与 `--ignore-user-config` 互斥。 | 主请求为 `gpt-5.4`，子请求使用 TOML 里的 `gpt-5.4-mini`。该定义也优先于探针中的 `agents.default_subagent_model`。                                                                         |
| Claude Code `2.1.332`    | `--setting-sources project` 加载 `.claude/agents/` 和 `.claude/skills/`。保留现有 `--setting-sources user` 时，宿主准备的隔离 `CLAUDE_CONFIG_DIR` 也能加载 agent 和 skill，单放项目目录则未加载。                                           | 主请求为 `claude-opus-4-8`。强制模型测试中，`CLAUDE_CODE_SUBAGENT_MODEL` 配合 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` 选中 `claude-sonnet-4-6`，覆盖 agent 定义中的 `haiku`。                |
| CodeBuddy Code `2.188.1` | 本地探针开放 `Agent` 和 `Skill` 后加载 `.codebuddy/agents/` 与 `.codebuddy/skills/`。现有只读启动清单仅开放 `Read,Glob,Grep`。                                                                                                              | 主请求为 `hy4std`。只在 agent 定义声明 `hy4flash` 时，子请求仍使用 `hy4std`。设置 `CODEBUDDY_CODE_SUBAGENT_MODEL=glm-5.4` 后，子请求使用 `glm-5.4`，也覆盖工具调用显式传入的 `hy4flash`。 |

CodeBuddy 首版的仓库配置只使用 `CODEBUDDY_MODEL`，主 agent 和子 agent 继承同一模型。表中的 `CODEBUDDY_CODE_SUBAGENT_MODEL` 由本地探针临时注入，仅用于验证锁定版 CLI 的模型选择。

这次验证覆盖 CLI 加载和请求路由。Linux runner 上的 Bubblewrap 集成、真实模型接入、skill 执行以及 CLI 恢复后重连同一个结果 MCP 仍需验收。结果 MCP 的候选方式是宿主启动任务级本地服务，必要时由 stdio 适配进程转发。

### 结果 MCP 的继承与按角色限制

在 Windows x64 使用上表的三个锁定版本，分别运行非交互主会话与具名原生子 agent。回环模型探针向主、子 agent 发起带不同标记的 `submit_result`，记录模型可见的工具和 stdio MCP 实际收到的调用。默认配置下，三家 MCP 均收到主、子各一条。

| 后端                     | 限制方式与实测结果                                                                                                                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex `0.173.0`          | 子 agent TOML 将同名 MCP 设为 `enabled = false` 后，子 agent 仍可见并成功调用。MCP 收到的 `_meta.x-codex-turn-metadata.thread_source` 区分 `user` 和 `subagent`。探针用这个字段在服务端接受主调用、拒绝子调用，子 agent 收到错误回执。                          |
| Claude Code `2.1.332`    | 子 agent 定义用 `disallowedTools` 列出 `mcp__result__submit_result` 后，工具从子 agent 的工具列表消失。模拟模型显式请求该名称时收到工具不可用错误，MCP 只收到主调用。子 agent 用 `tools: Read` 的对照组也只收到主调用。                                         |
| CodeBuddy Code `2.188.1` | 默认可通过 `ToolSearch` 发现，随后用 `DeferExecuteTool` 调用。子 agent 定义用 `disallowedTools` 列出 `mcp__result__submit_result` 后，工具从该子 agent 的延迟工具索引消失，按名称调用也失败。主调用仍然成功。子 agent 用 `tools: Read` 的对照组也只收到主调用。 |

实现主 agent 专用的提交和修改权限时，Claude 和 CodeBuddy Driver 可在每个子 agent 定义中排除 `submit_result` 与 `update_result` 的实际工具名。Codex 的候选实现是在宿主侧根据受控 MCP 通道提供的调用来源校验权限。当前探针验证了 stdio 上的来源字段和拒绝回执。Linux 部署需验证适配层保留来源、会话恢复后的行为，以及宿主如何绑定可信的主会话身份。上述测试覆盖 CLI 工具调用路径，主、子 agent 仍共用任务的外层文件边界。

[Codex 子 agent 配置](https://developers.openai.com/codex/subagents) · [Claude Code 子 agent 工具约束](https://code.claude.com/docs/en/sub-agents#restrict-which-tools-a-subagent-can-use)

## 10. 文档自动生成

沿用 [`scripts/generate-docs.ts`](../../../scripts/generate-docs.ts) 的生成区块和现有命令。实现功能时，同一份结构化定义同时供运行时和文档生成器使用。

| 生成内容                                                                        | 来源                                                                                                     |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 仓库级和流程执行配置字段、类型、必填项、可选值、默认值和说明                    | 运行时 schema 与字段元数据。描述放在对应定义旁。现有 Action 输入、变量及 workflow 绑定从实际 YAML 读取。 |
| `pr-review` 和 `comment` 的配置示例                                             | 各流程的版本化执行配置，以及使用同一 schema 校验的公开示例。                                             |
| 逻辑能力到三家后端工具的映射、支持条件和限制                                    | Backend Driver 启动及预检使用的映射定义。表格包含条件项，例如 Codex 文件查读依赖 `exec_command`。        |
| CLI 参数、启动示例和初始化资源位置                                              | 调用实际参数构造函数，输入使用固定的公开样例和占位值。初始化资源位置读取 Driver 定义。                   |
| `submit_result`、`update_result` 的参数、回执、错误码，以及各流程输出契约的字段 | MCP 注册时使用的请求与回执 schema，以及流程自己的输出契约注册项。业务校验说明随校验器登记。              |

供生成器读取的 schema、注册项和构造函数可离线导入。使用固定顺序和占位值渲染，保证生成结果可重复。实现时把新表格和示例接入现有生成区块，由 `bun run docs:generate` 更新，并由 CI 的 `bun run docs:check` 检查。

## 11. 首版接口草案

### 11.1 GitHub 入口、配置解析与 runner

| 接口               | 输入                                                               | 输出                                                                        |
| ------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `runFlow`          | workflow 选定的 `flowId`，仓库级设置，归一化 GitHub 事件，取消信号 | 任务状态、结果校验状态、发布状态和诊断引用                                  |
| `resolveExecution` | `flowId` 对应的流程执行配置，仓库级设置，事件目标                  | 解析后的 backend 和模型角色、文件范围、逻辑工具、资源引用、输出契约与发布器 |
| `prepareTask`      | 解析后的执行配置、宿主解析并固定的目标提交                         | 本次任务目录、宿主侧校验所需的快照，以及 CLI 侧的工作目录和挂载表           |

`flowId` 是 workflow 选择的配置登记名，当前有 `pr-review` 和 `comment`。两份流程执行配置各自声明 `scope`、`prompt`、`agents`、`skills`、`output` 和 `publish`。仓库级设置提供 `backend`、`mainModel`、`subagentModel`、`timeoutSeconds` 和 `diagnostics`。宿主把这两份配置组装成一次执行。工作目录和挂载权限由 `scope` 推导。凭据由宿主从现有输入或 Secrets 解析，通过运行时注入。

归一化事件包含目标仓库、事件输入和可选的发布目标。宿主按事件固定 `headSha`，PR 事件还记录 `baseSha`。发布目标包含 Issue 或 PR 编号，行内回复还包含宿主解析的线程锚点。runner 复用现有安装、进程监督、取消和诊断。Driver 只接收启动所需的任务路径及选定后端的运行环境。 [现有 runner 入口](../../../src/managed-agent.ts) · [现有 PR 快照](../../../src/github/pr-agent-review.ts)

### 11.2 Backend Driver

| 接口               | 输入                                                                                                        | 输出                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `prepareResources` | 已解析的 prompt、主 agent 和子 agent 定义、skills、逻辑工具及模型角色，宿主准备的任务路径、随机后缀         | 供宿主落盘的资源安装清单，包含源路径或模板内容、任务内目标路径、逻辑名到实际名称的映射和生效的工具映射 |
| `prepareLaunch`    | 已安装的资源映射，CLI 侧 `cwd` 和隔离配置路径，渲染后的 prompt，模型连接配置，可选的结果 MCP 连接，启动模式 | CLI 可执行路径、参数、必要环境变量、输入方式和输出解析方式                                             |
| `readRunOutcome`   | CLI 退出状态和非交互事件流                                                                                  | 统一的完成、失败、超时或取消状态，以及可选的会话 ID 和诊断                                             |

宿主从固定版本 Action 查找已登记的资源，并将同一个任务随机后缀应用到 skill 和子 agent 名称。Driver 负责各 CLI 的安装布局和名称格式。例如，Claude 从宿主的 `.agents/skills/` 取源文件，生成安装到隔离的 `$CLAUDE_CONFIG_DIR/skills/` 的清单，子 agent 定义则进入同一配置根下的 `agents/`。宿主按清单落盘，再用名称映射渲染 prompt。主 agent 用实际名称调度原生子 agent。

启动模式为首次运行或恢复原会话。恢复时传入 Driver 返回的会话 ID 和补交说明，复用原任务目录、名称映射、MCP 连接和截止时间。Driver 用能力检查报告当前启动方式能否落实流程声明，恢复能力由后端的实际运行结果决定。Codex 的查读能力沿用架构概要中的原生工具映射。 [工具映射](issue-43-flow-overview.md#4-接口工具怎么映射到三家后端)

### 11.3 流程输出契约与结果 MCP

每个流程登记自己的条目结构、整稿结构和两层校验。建议首版由 `output` 选择契约并启用结果 MCP。宿主启动 MCP 时绑定任务、契约版本和校验上下文。调用参数中的业务内容由各流程定义，任务及调用方从受控连接和后端提供的来源信息解析。

| 接口             | 调用方向                                | 参数与返回                                                                                                                                           |
| ---------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validateItem`   | 结果 MCP → 流程注册的校验器             | 接收条目及宿主绑定的上下文，例如 PR 的 diff 行范围。返回校验后的条目，或字段路径与原因。                                                             |
| `submit_result`  | 主 agent → 结果 MCP                     | 接收 `requestId`、`item`。成功返回 `resultId`，失败返回稳定错误码、可读原因和可选的字段错误。                                                        |
| `update_result`  | 主 agent → 结果 MCP                     | 接收 `requestId`、`resultId` 和 `operation`。`replace` 需提交该条目的完整新值，`withdraw` 按编号撤回。成功回执带原编号，校验失败时保留该条目的原值。 |
| `validateResult` | 结果 MCP → 流程注册的校验器，由宿主触发 | 接收当前有效条目及绑定上下文。返回可发布结果，或整稿错误。主 CLI 正常退出且在途调用处理完毕后执行。                                                  |

`requestId` 由调用方为每次操作生成。同一任务内重发相同请求时返回原回执，复用旧 ID 发送不同内容时返回冲突。结果 MCP 按任务串行更新内存草稿，条目通过校验才生效。建议首版错误码覆盖 `invalid-item`、`unknown-result`、`request-conflict`、`forbidden` 和 `missing-result`。整稿通过后锁定草稿供宿主发布。漏交时按第 6 节的规则恢复一次。

Claude 和 CodeBuddy 的 Driver 可在子 agent 定义中排除两个结果工具。Codex 的宿主侧调用方校验按第 9 节的方案验收，部署时由宿主校验可信来源。三家的 CLI 探针见第 9 节。 [继承与隔离实测](#结果-mcp-的继承与按角色限制)

| `output`             | `item` 可选类型和字段                                                                        | 整稿规则                                   |
| -------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `pr-review-report@1` | `summary` 含 `body`，`finding` 含仓库相对 `path`、diff 右侧 `line` 和 `body`，用 `kind` 区分 | 一条总结，零条或多条 finding。校验行锚点。 |
| `comment-reply@1`    | `reply` 含 `kind` 和 `body`                                                                  | 一条有效回复。更正通过原编号修改。         |

例如，主 agent 提交一条 finding 获得编号后，可以用 `replace` 只重交这条 finding。其它已接收的条目随同一任务草稿保留。

### 11.4 宿主发布

`publishResult` 接收通过整稿校验的结果、宿主绑定的 GitHub 发布目标和提交快照。发布器在沙箱外使用 job token。PR 相关发布先复核状态、base 和 head，再按发布目标提交 review、回复原行内线程或发到 Issue / PR 会话。返回 `published`、`skipped-stale` 或 `failed`，以及 GitHub 有返回时的记录 ID 或链接。发布客户端由宿主选择，并沿用架构概要中的发布约定。 [发布约定](issue-43-flow-overview.md)

流程与仓库配置的字段、Driver 工具和资源映射、MCP 请求及回执都从运行时使用的 schema 和登记表生成文档，沿用第 10 节的生成入口。

## 12. `comment` 与 `pr-review` 执行配置草案

每段 YAML 对应一份由固定版本 Action 加载的执行配置。GitHub workflow 通过 `flowId` 选择其中一份。`agents.main.tools` 声明主 agent 的逻辑工具，`agents.subagents` 以已登记的子 agent 名为键。`skills` 列出宿主为本次任务安装的资源。下列 prompt、skill 和发布器名称是拟登记的 ID。模型与 backend 来自仓库级设置。

### 12.1 `comment`

```yaml
schemaVersion: 1
version: 1
scope: [head]
prompt: comment-reply
agents:
  main:
    tools: [list, read, search]
  subagents: {}
skills: []
output: comment-reply@1
publish: github-reply
```

- `head` 对普通 Issue 是宿主固定的仓库默认分支提交，对 PR 评论是本次任务固定的 PR head。工作目录由 `scope` 推导。
- `comment-reply` 接收触发评论、可用的会话上下文和目标快照信息。主 agent 读仓库回答问题。收到改代码请求时，可以在回复中说明建议改动。
- 主 agent 通过结果 MCP 提交一条 `reply`。`github-reply` 根据宿主绑定的触发位置，发到原 Issue 或 PR 会话，或回复原行内线程。PR 快照过期时跳过发布。

### 12.2 `pr-review`

```yaml
schemaVersion: 1
version: 1
scope: [head, diff]
prompt: pr-review
agents:
  main:
    tools: [list, read, search]
  subagents:
    test-coverage-reviewer:
      tools: [list, read, search]
skills: [pr-review-checklist]
output: pr-review-report@1
publish: github-pr-review
```

- 首稿提供 `head` 和 `diff`。如果流程需要检查变更前的完整文件，可在自己的 `scope` 中加 `base`。Diff 供 agent 定位改动，也供宿主校验行内意见。
- 主 agent 从 diff 识别变更涉及的行为，用 `head` 验证可能的问题。当改动涉及测试或关键行为时，prompt 指示主 agent 调用 `test-coverage-reviewer`，让它检查相关回归路径和测试覆盖。子 agent 将结论交还主 agent。
- `pr-review-checklist` 拟作为宿主共享的 skill，说明如何核实发现、定位变更行和去重。主 agent 逐条提交确认后的 `finding` 与一条 `summary`。没有发现时只提交总结。`github-pr-review` 在复核 PR 快照后发布一份带行内意见的 `COMMENT` review。

两份草案按第 11.3 节的提议由 `output` 启用结果 MCP。实现时，文档生成器直接读取登记的两份配置，生成这两段 YAML 和字段说明。
