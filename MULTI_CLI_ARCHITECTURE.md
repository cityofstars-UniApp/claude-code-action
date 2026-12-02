# base-action 多 CLI 分发架构

状态：步骤 0–8 的离线实现、独立分发检查与文档收口已完成，各步分别本地提交（5a/5b 分开）。根适用全套已通过（1344 pass / 0 fail / 8 skip / 171 个原始基线对照的平台排除）；先前 exec-git 未定失败经原始对照与 MSYS/native PID 实证解决，保留未过滤全套的平台失败记录，不声明所有平台全绿。所有 backend/platform/profile 仍为关闭的 candidate，没有真实模型或生产资格声明。具体证据与限制见第 18 节，设计要求不代表已验证支持。步骤 8 之后另有统一三个 SDK 生产依赖、按拥有分发包动态解析以及固定 reusable workflow 的迁移；当前迁移状态见第 18 节末尾，历史 0–8 证据保持原样，候选资格结论不变。

日期：2026-12-01。

范围：`base-action` 既作为独立 GitHub Action，也作为外层 action 直接导入的执行库。目标执行环境包括远程 Linux runner，以及操作者电脑上的原生 Windows 自托管 runner。

修订说明：本版明确“保留外层逻辑”的边界，补齐执行契约、失败语义与分阶段支持条件。双目标路由和平台支持仍是待实现要求，不代表当前 action 已支持原生 Windows。文中的源码路径均相对于本仓库根目录；源码行号对应本次评审时的版本。

术语：本文将 **cc** 解释为通过 `claude` 启动的 **Claude Code**。规范 backend ID 为 `claude`、`codex`、`codebuddy`，`cc` 仅作为 `claude` 的输入别名。“分发”表示一次运行选择一个 backend，不表示并发调用多个 agent，也不表示跨 backend 转移会话。本文将共享执行协调器称为“共享 runner”，将承载 GitHub job 的机器/应用称为“GitHub runner”。

## 1. 建议方案与边界

保持 `base-action` 自包含，引入 **共享 runner + backend 适配器 + 各自官方 Agent SDK + 版本化执行契约**。Claude 继续使用 `@anthropic-ai/claude-agent-sdk`，Codex 使用 `@openai/codex-sdk`，CodeBuddy 使用 `@tencent-ai/agent-sdk`。这些是控制编码 agent 的 SDK，不是通用模型 API SDK；Codex 和 CodeBuddy 的 SDK 仍依赖本地 CLI 运行时。

首版不同时实现 SDK 与直接 CLI 两套传输。先验证官方 SDK；只有 SDK 缺少所需能力时，再针对缺口评估直接 CLI 或其他官方协议，不能在执行失败后自动切换传输重跑。SDK 减少进程通信、参数组装和基础协议解码工作，不替代公共契约、策略验证、规范化事件、产物与宿主进程监管。

用户指出 CodeBuddy 很可能参照 Claude 开发；本设计将其作为复用评估线索，不认定未经证实的产品来源。官方 SDK 确实在 `query()`、消息分块、权限、MCP 和控制方法上呈现相似结构。优先抽取已验证等价的纯文本块处理、事件映射辅助函数和契约测试，但保留独立的 SDK 导入、选项校验、终态归约、鉴权与策略实现；不以类型强转或替换可执行文件的方式让 Claude SDK 驱动 CodeBuddy。

公共抽象是执行请求和执行结果，不是 Claude CLI 参数字符串，也不是 Anthropic SDK 的 `Options` 或 `SDKMessage` 类型。

独立入口与外层 action 使用同一个共享 runner。在迁移现有消费者期间，保留 Claude 旧输入、导出函数、输出和执行记录格式，同时提供规范化产物；不要为其他 backend 伪造 Claude 消息。

不要求同时安装三个 CLI。agent 开始运行后，不自动切换 backend：工具可能已经修改文件或发布评论。首版支持一次性 CI 执行；持久交互守护进程属于后续独立能力。

交付分为两个里程碑：

1. 独立 `base-action` 能通过可移植的请求/结果契约分发三个 backend。
2. 外层 action 完成 prompt、MCP、信任控制、报告和可选 Anthropic 后处理适配后，能够分发相应 backend。

完成里程碑 1 不代表完成里程碑 2。两个里程碑都必须分别声明 Linux 远程与 Windows 本地的支持状态；Linux 适配器通过验证，不代表 Windows 对应组合已通过。

### 1.1 保留外层逻辑的具体含义

保留外层 `src` 的业务编排：事件触发、身份授权、权限检查、GitHub 数据获取、分支管理、初始跟踪评论、Git/session 文件恢复，以及独立的 token 撤销和 SSH 签名清理。

允许并要求修改以下集成边界：执行请求构建、backend 初始化、工具/权限/MCP 配置编译、可信配置发现与恢复、执行结果消费，以及对应的输入输出声明。

当前外层直接导入 `base-action` 的函数，在 `src/entrypoints/run.ts` 自行安装 Claude、配置鉴权和插件，再调用 `runClaude()`。它不经过 `base-action/src/index.ts`。因此：

- 仅修改独立 `base-action` 的入口，只能完成独立 action 的分发；外层仍只运行 Claude。
- 外层要支持多 backend，至少需要第 12 节所列的集成修改，不要求重写 GitHub 编排流程。
- 不在旧 `runClaude()` 中隐藏多 backend 分发。它保持 Claude 专用、仅负责执行的兼容接口；新的公共入口是 `runAgent()`。

### 1.2 两个独立的分发决定

workflow 决定 job **在哪里运行**，action 决定该机器上**运行哪个 CLI**：

```text
workflow_dispatch.execution_target
  linux-remote  -> runs-on: ubuntu-24.04-firewall
  windows-local -> runs-on: [self-hosted, Windows, X64, harness-local]
                       |
                       v
               base-action.agent_backend
               claude | codex | codebuddy
```

`execution_target` 是拟议的 workflow 输入，不是能迁移运行中 job 的 action 输入。GitHub 在 action 启动前，将 checkout、环境准备、CLI 执行和清理一起调度到所选 GitHub runner。共享 runner 不通过 SSH 转发任务，也不将 agent 进程隧道回桌面。每次调用只有一个目标和一个 backend；机器离线时不回退到另一目标。

| 目标            | 实际执行位置                                                     | 环境准备                                                                     | 工作区与状态                                                               | 宿主控制                                                                |
| --------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `linux-remote`  | 注册为 `ubuntu-24.04-firewall` 的现有远程 runner                 | 按需准备已验证的 Bun/Node，仅安装或复用所选、固定版本的 Linux CLI            | runner checkout 和每次运行的临时文件；不能假设自定义 runner 是一次性的     | 保留强制出站网络白名单、workflow 权限和 backend 策略                    |
| `windows-local` | 操作者电脑上的原生 Windows runner 应用，优先使用专用非管理员账户 | 预先配置 Git、PowerShell 7、兼容 Bun/Node 和所选原生 CLI，每次验证路径与版本 | 独立的 runner `_work` checkout，与个人开发目录分开；未清理的状态会持久存在 | 可信手动任务、作用域凭据、Windows ACL、backend 控制和单独配置的网络隔离 |

Windows 目标指原生 Windows，不是 WSL 或 Windows 上的 Linux Docker 容器。后两者可在以后作为独立目标验证。自托管标签只是路由信息，不是隔离证明；`harness-local` 是拟分配给指定 runner 的自定义标签，非 x64 机器应使用真实架构标签。

### 1.3 本地 Windows runner 准备

1. 在目标可信仓库打开 **Settings → Actions → Runners → New self-hosted runner**，选择 Windows 和机器架构，按 GitHub 生成的指令注册。短期注册 token 不写入仓库或本文。
2. 优先使用专用账户和 `C:\actions-runner` 等独立目录。runner 工作目录与个人开发目录分离；checkout 只包含已提交代码，不会自动读取编辑器中尚未提交的改动。
3. 分配 `harness-local` 标签，并在可用时限制仓库/runner group 访问。首次验证以前台启动。Windows 服务是可选项；安装服务需要管理员权限，job 应使用受限账户。
4. 在该账户可访问的位置准备 Git、PowerShell 7（`pwsh`）、兼容 Bun/Node 和原生 CLI。服务账户与交互账户可能具有不同 PATH、home、凭据和代理；必须在实际 runner 身份下验证，不能假定 IDE 登录可供服务使用。
5. 通过 GitHub Actions secrets 或明确配置的 runner 账户凭据源提供所选 backend 的凭据，优先使用每个 job 的环境凭据。不得复制个人用户的整个凭据目录。
6. 保持电脑唤醒、联网且 runner 在线。离线 job 可以排队，但不能转到其他机器。设置执行超时，主动取消不再需要的排队任务；执行超时不等于排队期限。

注册与机器配置属于操作者部署步骤，本次文档修改不执行这些操作。

## 2. 当前实现与约束

下表是源码观察，不是拟议 API。

| 区域             | 当前实现                                                                                                                              | 架构影响                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 独立 action 启动 | `base-action/action.yml:112` 配置 Node/Bun；第 144 行安装 Claude Code `2.1.332`；第 177 行以 `run_claude` step ID 启动 `src/index.ts` | 保留 Bun 准备与输出绑定，将单厂商安装替换为所选 backend 的解析           |
| 独立入口生命周期 | `base-action/src/index.ts:29` 准备 Anthropic 联合身份、验证鉴权、修改 Claude settings、安装插件、准备 prompt 并执行                   | 这些操作改由适配器拥有，由共享 runner 协调                               |
| 编程接口         | `base-action/src/run-claude.ts:7` 导出 `ClaudeOptions`；第 23 行导出 `runClaude(promptPath, options)`                                 | 保留兼容导出，另增 `runAgent()`                                          |
| 执行实现         | `base-action/src/run-claude-sdk.ts:4` 导入 SDK `query`；第 13 行定义 `ClaudeRunResult`                                                | SDK 类型不进入公共契约                                                   |
| Prompt 传输      | `base-action/src/run-claude-sdk.ts:43` 隐式读取相邻的 `claude-user-request.txt`，构建上下文/请求分块                                  | 新 API 显式传文件路径；旧接口保留原行为                                  |
| 参数与环境       | `base-action/src/parse-sdk-options.ts` 处理 Claude 参数语法、MCP 合并、settings 来源和环境过滤                                        | 保留为 Claude 专用解析器，不作为通用解析器                               |
| 执行产物         | `base-action/src/execution-file.ts` 将原始 SDK 消息数组保存到 `RUNNER_TEMP/claude-execution-output.json`                              | 这是现有公共格式，不是可移植事件协议                                     |
| 外层执行         | `src/entrypoints/run.ts:367` 自行安装 Claude；第 378 行准备联合身份；第 489 行直接调用 `runClaude()`                                  | 只改独立入口不会改变外层                                                 |
| 外层策略         | `src/modes/tag/index.ts`、`src/modes/agent/parse-tools.ts`、`src/github/operations/config-paths.ts` 生成或解析 Claude 权限/MCP 参数   | 外层应生成中立意图或调用 backend 专用策略构建器                          |
| 外层消费者       | `src/entrypoints/format-turns.ts`、`src/entrypoints/update-comment-link.ts` 读取 Claude 事件字段                                      | 启用新 backend 前迁移相关消费者                                          |
| 额外模型调用     | `src/entrypoints/post-buffered-inline-comments.ts:48` 可直接调用 Anthropic 分类评论                                                   | 执行器切换不会移除这项依赖，需单独确定分类策略                           |
| 分发发布         | `.github/workflows/sync-base-action.yml` 只复制 `base-action` 到独立镜像仓库                                                          | 公共契约、适配器、发布所需 fixture 和运行依赖都必须位于 `base-action` 内 |

需要保留或有意修正的现有细节：

- `ClaudeRunResult.conclusion` 允许 `failure`，但当前 SDK runner 通常在保存消息后抛异常。旧接口保留该异常语义；新入口返回失败结果时，外层必须显式设置失败退出状态。
- 当前 SDK runner 遇到首个 `result` 即停止，不能将此规则复制到所有长流协议。
- 外层将强制 deny 与用户参数分开传递，因为用户参数末尾注释可能吞掉追加文本；新策略契约必须保持这一边界。
- `parse-sdk-options.ts:305` 从 agent 环境移除 GitHub OIDC 签发变量和 `ALL_INPUTS`。所有 backend 及扩展初始化子进程都要保留此保护。
- 独立入口 catch 内的 `process.exit(1)` 会使 `finally` 清理不可靠。新入口应等待清理完成后使用 `process.exitCode`。
- 当前产物恢复只检查固定文件名，可能误读先前运行；新执行只能恢复当前 run 的产物。
- `structured_output` 需要按字段是否存在判断，不能用真值判断丢弃 `false`、`0`、`null`。
- 当前报告依赖 Claude 事件，缺失费用时使用零，并使用固定成功展示；规范化报告应按真实状态展示，未知费用不伪造为零。
- 行内评论缓冲文件目前固定为 `/tmp/inline-comments-buffer.jsonl`，持久 runner 和 Windows 迁移时必须改为当前 run 专属路径，同时修改 MCP 写入端与后处理读取端。
- `base-action/CLAUDE.md` 中的产物位置/超时描述已经落后于实现，实施时应以代码和测试为准更新。
- 运行时仍是 Bun，本设计不要求迁移到 Node 或新增已发布 npm 包。

## 3. 分层职责

```mermaid
flowchart TD
    A[独立 action 输入] --> C[输入规范化]
    B[外层 GitHub 编排] --> C
    C --> D[共享 runner]
    D --> E[backend 注册表与预检]
    E --> F[Claude 适配器：Agent SDK]
    E --> G[Codex 适配器：Codex SDK]
    E --> H[CodeBuddy 适配器：Agent SDK]
    F --> I[规范化事件与 backend 执行结果]
    G --> I
    H --> I
    I --> D
    D --> J[产物写入与最终结果]
    J --> K[action 输出、外层报告与跟踪评论]
    D --> L[清理栈与取消]
```

职责划分：

- **Action 入口**：将输入和环境转换为类型化请求，提供经过授权的宿主上下文，发布 GitHub outputs，并设置 step 退出状态；不实现厂商安装逻辑。
- **共享 runner**：验证、选择适配器、创建 run 目录、管理生命周期、收集事件、执行清理，并唯一生成最终 outcome。
- **适配器**：解析可执行文件、验证 backend 鉴权、生成配置、编译策略、调用 backend、解码原生事件并判断 backend 终态；返回执行结果，不提交最终 outcome。
- **平台运行时**：检测真实 OS/架构、解析可执行文件及配置/临时目录、控制文件权限、原生启动和终止进程；与 backend 选择独立。
- **传输层**：首版优先由各官方 SDK 处理 CLI 启动和基础通信。适配器连接取消与事件流，平台运行时补充宿主进程监管。逐 SDK 验证环境继承、stderr 缓冲、异常、流关闭和后代清理；SDK 未暴露原始流或进程句柄时，不宣称已获得对应控制，也不另写一套重复传输来掩盖缺口。
- **产物层**：保存规范化事件、最终结果和可选受限原生记录，不导入厂商 SDK 类型。
- **外层 action**：拥有 GitHub 授权、checkout/分支选择、可信配置恢复、GitHub MCP 定义、Git/session 文件保护、评论发布与 token 撤销。

区分 backend 和模型/API 路由。Claude 的 Bedrock、Vertex、Foundry 属于 Claude 适配器内部路由；模型名或 OpenAI 兼容 endpoint 不决定 CLI backend。

## 4. 拟议内部契约

以下为设计接口，不是已存在导出。实现时可按职责拆文件。新增字段明确安装、系统提示、MCP、取消与宿主证据的传递方式；具体 backend 选项仍需运行时校验。

```ts
export type BackendId = "claude" | "codex" | "codebuddy";
export type InstallPolicy = "auto" | "managed" | "preinstalled";
export type RunStatus = "success" | "failure" | "cancelled" | "timed_out";
export type PolicyProfile =
  | "read-only"
  | "workspace-write"
  | "external-sandbox";

export interface ResumeHandle {
  backend: BackendId;
  id: string;
}

export interface McpServerDefinition {
  id: string;
  required: boolean;
  transport:
    | {
        type: "stdio";
        command: string;
        argv: readonly string[];
        cwd?: string;
      }
    | {
        type: "http";
        url: string;
      };
  envRefs: Readonly<Record<string, string>>;
  headerRefs?: Readonly<Record<string, string>>;
  toolGrants: readonly string[];
}

export interface AgentRunRequest {
  backend: BackendId;
  cwd: string;
  prompt: {
    contextFile?: string;
    requestFile: string;
    appendSystemPromptFile?: string;
  };
  installation: {
    version?: string;
    executablePath?: string;
    policy: InstallPolicy;
  };
  model?: string;
  argv: string[];
  timeoutSeconds?: number;
  resume?: ResumeHandle;
  outputSchemaFile?: string;
  executionFormat: "auto" | "legacy-claude" | "normalized-v1";
  captureNativeOutput: boolean;
  policy: {
    profile: PolicyProfile;
    requiredControls: string[];
  };
  mcpServers?: readonly McpServerDefinition[];
  backendOptions: Record<string, unknown>;
}

export interface VerifiedExternalControl {
  id: string;
  controls: readonly string[];
  verifier: string;
  evidenceRef: string;
  expiresAt: string;
}

export interface TrustedHostPolicy {
  target: "linux-remote" | "windows-local";
  approvedWorkspaceRoots: readonly string[];
  approvedTempRoots: readonly string[];
  stateJournalRoot?: string;
  requiredControls: readonly string[];
  enforcedNativeDenyRules: Partial<Record<BackendId, readonly string[]>>;
  protectedMcpServerIds: readonly string[];
  trustedConfigPaths: readonly string[];
  toolEnvGrants: readonly string[];
  verifiedExternalControls: readonly VerifiedExternalControl[];
}

export interface TrustedHostContext {
  policy: TrustedHostPolicy;
  mcpServers: readonly McpServerDefinition[];
}

export interface RunAgentOptions {
  signal?: AbortSignal;
  host: TrustedHostContext;
}

export interface AgentRunOutcome {
  schemaVersion: 1;
  runId: string;
  backend: BackendId;
  backendVersion?: string;
  sdkPackage?: string;
  sdkVersion?: string;
  status: RunStatus;
  conclusion: "success" | "failure";
  phase: "preflight" | "install" | "configure" | "execute" | "finalize";
  session?: ResumeHandle;
  finalText?: string;
  structuredOutput?: unknown;
  durationMs: number;
  exitCode?: number;
  error?: {
    code: string;
    message: string;
  };
  cleanupErrors?: readonly {
    code: "CLEANUP_ERROR";
    message: string;
    critical: boolean;
  }[];
  warnings?: readonly string[];
  artifacts: {
    resultFile?: string;
    eventsFile?: string;
    legacyExecutionFile?: string;
    nativeFile?: string;
  };
}

export interface BackendContext {
  runId: string;
  runDir: string;
  signal: AbortSignal;
  host: TrustedHostContext;
  registerCleanup: (
    cleanup: () => void | Promise<void>,
    options: { critical: boolean; timeoutMs: number },
  ) => void;
}

export interface BackendDescriptor {
  id: BackendId;
  version: string;
  sdkPackage?: string;
  sdkVersion?: string;
  platform: "linux" | "win32";
  architecture: string;
  capabilities: ReadonlySet<string>;
}

export interface BackendExecutionResult {
  status: RunStatus;
  session?: ResumeHandle;
  finalText?: string;
  structuredOutput?: unknown;
  exitCode?: number;
  error?: {
    code: string;
    message: string;
  };
}

export type BackendEvent =
  | { kind: "session.started"; data: { session: ResumeHandle } }
  | {
      kind: "message";
      data: {
        role: "assistant" | "user";
        text: string;
        nativeId?: string;
      };
    }
  | {
      kind:
        | "tool.started"
        | "tool.finished"
        | "file.changed"
        | "usage.updated"
        | "diagnostic";
      data: Record<string, unknown>;
    };

export interface PreparedBackend {
  descriptor: BackendDescriptor;
  execute: (
    emit: (event: BackendEvent) => Promise<void>,
  ) => Promise<BackendExecutionResult>;
}

export interface AgentBackend {
  id: BackendId;
  prepare: (
    request: AgentRunRequest,
    context: BackendContext,
  ) => Promise<PreparedBackend>;
}

export declare function runAgent(
  request: AgentRunRequest,
  options: RunAgentOptions,
): Promise<AgentRunOutcome>;
```

### 4.1 校验与可信边界

`Record<string, unknown>` 只是尚待细化的扩展位置。实施时按 backend 校验 `backendOptions`，将工具、文件、usage、diagnostic 事件细化为有运行时 schema 的判别联合。适配器不能发出 `run.started` 或 `run.finished`；共享 runner 负责补充版本、run ID、序号、时间戳和 backend。

请求中的 `mcpServers` 是用户提出的定义，不等于授权。外层生成的 GitHub MCP 放入 `options.host.mcpServers`，与用户定义分开验证和合并；受保护 ID 不得覆盖，同名冲突直接拒绝。`toolGrants` 表达语义授权，由适配器编译为原生工具命名。命令、URL 和参数都须校验，不能内嵌凭据；`envRefs`/`headerRefs` 只引用宿主批准的内部凭据标识，运行时在使用点解析。

凭据值不存入请求、描述符、事件或 outcome。内部凭据上下文按使用点解析秘密。`TrustedHostContext` 只能由宿主入口完成授权和信任检查后构建，不能从 `agent_config`、argv、prompt 或模型输出反序列化。外部控制证据必须由宿主核验，只有有效、未过期且覆盖所需控制的记录才能进入 `verifiedExternalControls`；普通声明不能满足外部隔离要求。

有效限制是宿主要求与用户附加限制的并集：强制 deny 不可移除，保护路径不可放宽，环境变量授权必须由宿主批准。其他 backend 的原生 deny 字符串不直接透传；缺少等价控制时返回 `UNSUPPORTED_POLICY`。

`appendSystemPromptFile` 承载外层现有的附加系统指令，不能混入用户请求后假定语义等价。适配器应使用经验证的原生系统提示能力；无法保持宿主要求的语义时，执行前拒绝。不承诺所有 CLI 提供相同指令优先级，也不把系统提示当作安全隔离。

### 4.2 生命周期与结果所有权

`prepare()` 包括可执行文件解析、版本检查、鉴权、策略校验和作用域配置。每获取一项资源立即注册清理，后续准备失败也能释放已获取资源。外层必须先完成可信配置恢复，再进入任何可能运行扩展的适配器准备步骤。

`BackendExecutionResult` 只表达原生执行观察；共享 runner 综合取消、期限、协议状态、进程退出、本地 schema 校验、产物写入与清理结果，唯一生成 `AgentRunOutcome`。适配器不决定最终产物路径、最终耗时或清理后的成功状态。已知失败返回类型化结果；预期的准备错误携带已定义错误码，未知异常归为 `ADAPTER_ERROR`，保留部分产物。

`runAgent()` 接收宿主 `AbortSignal`，与总期限组成一个内部 signal，传递到安装、配置和执行；保留取消原因以区分 `cancelled` 与 `timed_out`。已取消的调用不得启动 agent。清理使用自身有界期限，不因执行 signal 已取消而跳过。最终结果提交后到达的取消不能改写已提交状态。

**`runAgent()` 拥有 backend 初始化和最终化；旧 `runClaude()` 保持仅执行。** 抽取阶段，旧 Claude 路径继续自行 setup，再调用兼容接口；该接口可共享事件归约和产物代码，但不得重复获取联合身份、安装或运行插件。每个入口切换到 `runAgent()` 时，同一次迁移删除旧 setup。外层继续保留自己的 Git/session 保护和 GitHub token 生命周期。不提供公共 `skipSetup` 开关或可序列化的已准备运行时来绕过预检。

## 5. Action 公共配置

### 5.1 新输入

| 拟议输入                   | 默认值     | 契约                                                                                                                                                                |
| -------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_backend`            | `claude`   | 接受 `claude`、`cc`、`codex`、`codebuddy`，立即规范化别名                                                                                                           |
| `agent_version`            | 空         | 使用所选 backend 的仓库已验证固定版本，不隐式解析为 `latest`                                                                                                        |
| `path_to_agent_executable` | 空         | 显式指定可执行文件，跳过下载，但仍验证路径、版本、协议和策略                                                                                                        |
| `install_policy`           | `auto`     | `auto`、`managed`、`preinstalled`；auto 在 Linux 选择 managed，在 Windows 选择 preinstalled                                                                         |
| `agent_args`               | `[]`       | 参数 token 的 JSON 数组，不是 shell 命令；仅接受可安全转换到所选 SDK 的已支持选项，不承诺任意 CLI 参数透传                                                          |
| `agent_config`             | 空         | 非秘密、版本化 JSON 配置文件，相对路径以选定工作目录解析                                                                                                            |
| `working_directory`        | 仓库工作区 | 显式工作目录，旧路径回退见第 5.2 节                                                                                                                                 |
| `model`                    | 空         | backend 原生模型 ID，不做跨 backend 模型名翻译                                                                                                                      |
| `timeout_seconds`          | 空         | 显式正整数；从进入 `runAgent()` 起计总期限，覆盖安装、配置和执行；Bun/Node 等 action 启动准备由 job 超时控制。省略时，旧 Claude 保持 job 控制，新契约默认 `1800` 秒 |
| `output_schema_file`       | 空         | 用于原生约束输出和本地校验的 JSON Schema 文件                                                                                                                       |
| `resume_session`           | 空         | 含 `backend`、`id` 的 JSON 对象；要求 backend 匹配且本地状态可用                                                                                                    |
| `execution_format`         | `auto`     | `auto`、`legacy-claude`、`normalized-v1`                                                                                                                            |
| `capture_native_output`    | `false`    | 强制凭据过滤后的受限本地调试记录，不自动上传                                                                                                                        |

保留 `prompt`、`prompt_file`、`show_full_output` 和 Bun/运行时配置。接受各 backend 原生凭据环境变量，不新增会掩盖目标服务的通用 `api_key` 输入。安装与配置各自还有有界子期限；即使旧 Claude 没有总期限，也不能无限重试 setup。

拟议 `agent_config` 示例：

```json
{
  "schemaVersion": 1,
  "policy": {
    "profile": "workspace-write"
  },
  "backendOptions": {
    "codex": {
      "sandbox": "workspace-write",
      "approval": "never"
    }
  }
}
```

这些键属于本 action，适配器将其编译为固定版本支持的原生配置；并不表示所有 CLI 接受同一套参数。非当前 backend 的非空选项应拒绝。`approval: never` 表示非交互策略选择，不代表绕过沙箱，也不能替代所需控制验证。

**新契约必须有明确的 policy profile。** 独立入口从 `agent_config.policy.profile` 读取；未提供时返回 `INVALID_INPUT`，不猜测默认可写权限。外层入口可从经过授权的模式策略显式构建 profile；该来源必须记录在有效执行计划中。旧 Claude 兼容模式继续沿用现有权限语义，不强行映射到新 profile。

### 5.2 兼容与冲突规则

- 未提供新执行配置时保持旧 Claude 行为；仅增加 `agent_backend: claude` 或 `cc` 也保持旧模式。选择 Codex/CodeBuddy 始终进入新契约。显式 `execution_format: normalized-v1`，或有效的通用 argv/config/version/path/model/schema/resume/工作目录/安装策略配置，选择新请求契约。默认的 `agent_args: []`、`install_policy: auto` 等不视为启用新契约。显式超时可用于两种模式，不改变其余语义。
- 配置来源和是否显式提供应由输入规范化器记录；不能只检查字符串非空来判断模式或冲突。
- `claude_args`、`settings`、Claude 插件/marketplace、Anthropic 鉴权/联合身份和云路由输入保留为 Claude 专用兼容输入。
- `settings` 不能隐式解释为 CodeBuddy settings 或 Codex TOML；新 backend 配置放入已校验的 `backendOptions` 或可信引用文件。
- 其他 backend 拒绝有效配置的 Claude 专用输入：非空 `claude_args`、settings、凭据等，以及显式启用的云路由。`use_bedrock: "false"`、`use_vertex: "false"` 等默认禁用值不构成冲突。无关的环境凭据从子进程环境剥离，不用其推断 backend。
- 非空通用 argv 与非空 `claude_args` 不能同时使用；`[]` 为空。不能混合解析两种语法。新 Claude 契约需要旧选项时，由明确的兼容转换器处理，不能静默忽略。
- 通用和旧可执行文件路径不能同时配置，不按顺序覆盖。
- 显式 `working_directory` 优先；旧 Claude 未指定时保留 `CLAUDE_WORKING_DIR`，再回退到 `GITHUB_WORKSPACE`/当前工作区。其他 backend 遇到显式不兼容的旧目录变量应报配置错误。目录必须满足宿主批准的工作区边界。
- 类型化字段拥有模型、resume、输出格式、schema 和策略。`agent_args` 不能覆盖 runner 管理的选项，也不能包含第二个 prompt 或子命令。检查已知别名和 `--flag=value`，执行前拒绝不支持或歧义覆盖。
- 原生配置若与 profile 或宿主要求冲突，执行前拒绝，不按“最后一个值生效”弱化限制。旧 Claude 参数继续保留现有解析器和优先级，不静默套用新严格规则。
- `capture_native_output` 控制产物捕获，不改变 backend 权限。新日志路径仍须凭据过滤，不能用 `show_full_output` 绕过强制脱敏。
- 宿主强制策略独立输入；用户参数与配置只能增加限制，不能减弱要求。

### 5.3 输出与产物兼容

保留四个现有输出，增加明确的规范化输出：

| 输出                    | 拟议行为                                                      |
| ----------------------- | ------------------------------------------------------------- |
| `conclusion`            | 始终为 `success` 或 `failure`；取消/超时映射为 failure        |
| `session_id`            | 已观察到的 backend 原生 session/thread ID，后续失败也尽量保留 |
| `structured_output`     | 对存在且通过本地校验的值进行 JSON 序列化，不能用真值判断      |
| `execution_file`        | 由 `execution_format` 选择格式                                |
| `result_file`           | 每次成功初始化产物存储的运行所对应的规范化 `result.json` 路径 |
| `events_file`           | 规范化 `events.jsonl` 路径                                    |
| `backend`               | 规范 backend ID                                               |
| `run_status`            | `success`、`failure`、`cancelled`、`timed_out`                |
| `native_execution_file` | 可选、经过过滤的原生记录路径                                  |

`execution_format=auto` 对 Claude 选择既有原始 JSON 数组，对新 backend 选择 `normalized-v1`。Codex/CodeBuddy 拒绝 `legacy-claude`。`normalized-v1` 指向引用 events 文件的结果清单。action 元数据要明确这些形状；新消费者优先读取 `result_file`，不根据 backend 猜格式。

旧 Claude workflow 继续得到精确的 `RUNNER_TEMP/claude-execution-output.json` 文件名与数组形状。新 runner 的权威产物位于唯一 run 目录；固定兼容文件在本次运行中清除/替换后才可暴露。恢复基于当前 run 记录，不能只检查全局文件存在。旧接口返回 `ClaudeRunResult`，失败时在保存适用产物元数据后重新抛异常。

两个入口都必须在 `outcome.status !== "success"` 时调用 `core.setFailed()` 或设置非零退出状态；仅写 `conclusion: failure` 不会使 GitHub step 失败。已知失败、取消、超时以新 outcome 返回，不能继续依赖旧异常路径触发失败。错误发生在产物初始化前时，不承诺文件输出，但仍须设置失败状态和有界脱敏日志。

## 6. 适配器职责与能力差异

能力取决于具体版本和执行模式。help 中存在某个参数只能证明语法，不能证明行为。适配器描述符和注册表应记录支持版本范围及验证证据。未知/自定义版本只有在所需协议和策略能力得到确认后才能运行，不能默认兼容。

| 能力             | Claude                                      | Codex                                          | CodeBuddy                                                               |
| ---------------- | ------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------- |
| 官方 SDK         | `@anthropic-ai/claude-agent-sdk`            | `@openai/codex-sdk`                            | `@tencent-ai/agent-sdk`，官方标为 Preview                               |
| 首版入口         | 现有 `query()`                              | `Codex`、`startThread()`、`runStreamed()`      | `query()`；首版不依赖实验性 V2 Session                                  |
| 本地运行时       | 显式 Claude 可执行文件                      | SDK 启动 Codex CLI，支持 `codexPathOverride`   | SDK 使用 CodeBuddy CLI，支持 `pathToCodebuddyCode`                      |
| 事件族           | SDK `system`、`assistant`、`user`、`result` | 类型化 `thread.*`、`turn.*`、`item.*`、`error` | 类型化消息及 backend 专有 system 子类型                                 |
| 会话恢复         | 现有 Claude 路径                            | `resumeThread(id)`                             | `query()` 的 `resume`；另有实验性 V2 恢复接口                           |
| 取消             | SDK 控制通道及已有取消路径                  | turn 的 `signal: AbortSignal`                  | `abortController`、`interrupt()`                                        |
| 原生 schema 请求 | 现有 schema 选项转换                        | turn 的 `outputSchema`                         | `outputFormat`；精确 schema 类型和固定版本行为待验证                    |
| 最终结构化值     | result 的 `structured_output`               | 归约最终响应后解析，并本地校验                 | result 的可选 `structured_output`，需验证对应配置                       |
| 权限             | Claude 规则和 permission mode               | `sandboxMode`、`approvalPolicy`，语法不同      | permission mode、allow/deny、`canUseTool`、hooks；不假定与 Claude 等价  |
| MCP              | 现有 SDK MCP 配置                           | 将定义编译到 SDK `config` 的原生 MCP 配置      | `mcpServers`、`strictMcpConfig`、`mcpServerStatus()`                    |
| 配置发现         | 保留兼容来源控制                            | 结合所选 CLI 配置 home 和 SDK overrides 验证   | `settingSources` 默认不加载文件系统配置，显式选择可信来源               |
| 运行时要求       | 当前仓库 Bun 基线                           | 官方 README 要求 Node.js 18+，Bun 需项目验证   | TypeScript 文档列出 Node/Bun/Deno；最低 Node 版本的页面差异以锁定包为准 |
| 轮次/预算、插件  | 保留现有原生控制与安装路径                  | 不承诺 Claude 等价限制或插件能力               | 仅声明固定 SDK/CLI 组合验证通过的子集                                   |

### 6.1 Claude

先将当前 SDK 选项构建和消息归约封装到适配器，首次抽取不改变行为。保留多块请求顺序、最大轮次检查、`is_error` 处理、部分执行记录，以及 tag mode 的实时 fallback permission mode 切换。

联合身份与云路由留在 Claude 适配器。插件安装前注册联合身份清理，保留单次 OIDC 交换缓存要求的插件/session 串行顺序。

不在同一次迁移中将 SDK 替换成子进程。以后可在控制通道等价测试通过后新增 `claude-cli` 传输。

### 6.2 Codex

通过 `@openai/codex-sdk` 创建 `Codex`，将经过解析和验证的 CLI 路径传给 `codexPathOverride`，将完整过滤后的环境传给 `env`。显式 `env` 不继承 `process.env`，SDK 仍会补充自身所需变量；须验证最终环境和所选凭据注入。使用 `startThread()`/`resumeThread()`，通过 thread 选项设置工作目录、模型、沙箱与审批策略，使用 `runStreamed()` 增量消费事件，并传入内部 `AbortSignal`。

SDK 拥有 CLI 参数、stdin 和 JSONL 基础解码，不再自行维护 `codex exec` 参数顺序。`agent_args` 不承诺任意 CLI 透传：仅将已明确支持的选项转换为 SDK 配置，无法表达或会覆盖宿主控制时执行前拒绝。公共契约保持中立，不泄漏 SDK 类型。

按真实 item 类型映射事件：`command_execution` 对应命令/工具事件，`file_change` 对应文件变更，`mcp_tool_call` 保留原生 server/tool 标识。不伪造 Claude `Bash` ID。流式适配器负责归约最终响应和 session ID；不能把进度文本当最终结构化输出。

`runStreamed()` 会产出 `turn.failed` 事件，不能因为迭代结束未抛异常就判成功。要求成功 turn、流正常结束且 SDK 未报告进程失败；原生终态失败即使退出码为零也失败。使用 turn 的 `outputSchema` 提交约束，解析最终响应并本地校验。SDK 不提供退出码时不编造数值，保留可观察的错误诊断。

优先使用 SDK `config` 的结构化原生配置覆盖和 TOML 序列化，编译经过校验的 MCP 定义。不默认放行原始 `configOverrides`，它可能覆盖宿主策略；确有必需且已验证的配置再由适配器生成。不要运行全局 `codex mcp add`。恢复会话时重新应用策略/模型/schema，并验证本地 session 存储。

本次查看的上游 `exec.ts` 将 signal 传给 spawn，finally 调用 `child.kill()`，并以数组收集 stderr；这不等于有界 stderr 或完整后代清理保证。逐锁定版本验证，必要控制无法通过 SDK 公共接口或外部监管实现时，将组合标为未支持，不依赖私有 API 猜测。官方 README 的运行时要求是 Node.js 18+；继续使用 Bun 前须通过项目验证，不预先迁移整个仓库运行时。

### 6.3 CodeBuddy

使用独立 `@tencent-ai/agent-sdk` 适配器，首版采用 `query()` 异步消息流。SDK 处于 Preview，固定 SDK/CLI 组合后验证，不依赖实验性 `unstable_v2_*` 长期会话 API。`query()` 已有 `resume` 选项；一次性会话恢复不必先引入 V2。

将验证过的路径传给 `pathToCodebuddyCode`，显式配置 cwd、运行时与环境；验证 `env` 是替换还是合并及 undefined 的处理，不照搬 Codex 的环境语义。使用 `systemPrompt` 的追加形式承载附加指令，使用 `mcpServers`/`strictMcpConfig` 和 `mcpServerStatus()` 处理受保护 MCP 及 readiness。SDK 类型中存在 `outputFormat` 和结果 `structured_output`，但精确 schema 传参、支持子集及流式组合仍须对照锁定包验证，不根据相似性复制 Claude 配置。

采用 `permissionMode`、`allowedTools`、`disallowedTools`、`canUseTool` 和必要 hooks 编译宿主策略。`canUseTool` 在需要权限确认时触发，不保证所有工具调用都会经过该回调；强制 deny 不能只依赖回调。使用程序化批准/拒绝，不再将 headless CLI 的 `-y` 作为首选集成方案。规则优先级、无人值守拒绝、路径/命令边界仍须实测。

将 runner signal 桥接到 SDK `abortController`，需要时调用 `interrupt()`，但 ACK 或 AbortError 不证明进程树已退出。保留外部监管与有界清理。不自动注入 `CODEBUDDY_IS_SANDBOX=1`、启用 `bypassPermissions` 或权限跳过选项；更宽权限仍要求已验证外部边界。无法满足策略时执行前返回 `UNSUPPORTED_POLICY`。

官方说明 `query()` 在首个 result 后关闭子进程，并默认注入 `CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS=1`；适配器显式保持该值，不能让环境覆盖重新启用后台任务。首版的一次性模式与此一致；后台完成事件及跨轮 drain 属于后续 V2 能力，不把首个 result 规则抽成所有 backend 通用行为。

SDK 默认不加载文件系统 settings、`CODEBUDDY.md`、MCP、agents、commands、rules 和 skills。显式使用 `settingSources` 选择已经恢复的可信配置，不能以默认隔离为由假定鉴权/session 存储也已隔离。TypeScript 文档明确列出 Bun 支持，仍需验证本仓库的版本和 runner 身份。

Claude 与 CodeBuddy 可共享经过双边 fixture 验证的纯文本块处理和规范化辅助逻辑，不共享厂商 SDK 类型、权限编译或终态判定。文档表面相似不能证明 fallback permission mode、auto mode、费用单位或扩展事件语义一致。不记录未经脱敏的初始化、控制或 accountInfo 响应。

## 7. 生命周期、进程管理与失败语义

建议顺序：

1. 外层完成身份授权、工作区/分支选择、可信配置恢复与宿主策略构建；独立入口加载并验证宿主策略。
2. 规范化输入，选择 backend，解析路径，分配唯一 run ID/目录；进入共享 runner 时启动总期限。
3. 在模型请求前验证版本要求、宿主策略、可信配置引用、schema 和凭据来源。
4. 只解析/安装所选可执行文件，获取作用域鉴权/配置资源，立即注册清理。
5. 编译策略与 MCP；发出不包含凭据值和完整 prompt 的有效执行计划摘要。所有可能读取/执行项目配置的插件、hook、MCP、agent 都必须在可信配置恢复后启动。
6. 执行并增量持久化事件，stderr 与结构化 stdout 分离。
7. 将 backend 终态、退出状态、schema 校验和期限状态归约为暂定结果。
8. 刷新暂定执行数据，逆序执行所有清理，每项有独立超时，收集错误而非首错即停。
9. 合并清理结果，通过唯一最终化入口追加一次 `run.finished`，原子提交结果清单。入口随后发布 outputs 并设置 step 退出状态。最终提交前保持产物存储可用，清理不能删除最终结果/事件文件。

无法停止自有进程、撤销 runner 自有临时凭据、移除生成的秘密材料，或恢复安全关键配置时，记为 `CLEANUP_ERROR`，将暂定成功改为失败。公开缓存/临时文件的非关键删除失败只产生警告。保留早先主错误，清理错误单独记录；取消/超时保留其状态并附加清理错误。最终产物提交失败时，通过 outputs 和有界脱敏日志报告失败，不宣称存在已持久化的完成记录。

最终状态优先级为：显式宿主取消，其次总期限到期，再次协议/backend/关键清理失败，最后成功。保留原生退出码和终态细节用于诊断。单个工具命令成功或出现 assistant 消息不等于执行成功。

已知错误码包括 `INVALID_INPUT`、`AUTH_ERROR`、`INSTALL_ERROR`、`UNSUPPORTED_VERSION`、`UNSUPPORTED_CAPABILITY`、`UNSUPPORTED_POLICY`、`PROTOCOL_ERROR`、`BACKEND_ERROR`、`SCHEMA_VALIDATION_ERROR`、`ARTIFACT_WRITE_ERROR`、`ADAPTER_ERROR`、`CLEANUP_ERROR`、`TIMEOUT`、`CANCELLED`。

取消要求：

- setup 和执行共享一个内部 `AbortSignal`，保留宿主取消与超时的不同原因。
- 协议支持 interrupt 时只发送一次，随后在有界宽限期内排空。ACK 不证明执行已停止。
- 宽限期后终止进程树，必要时强制终止。生成进程后立即登记，准备失败不能留下孤儿进程。
- 保留部分产物和已观察到的 session ID。
- 原生进程或产物写入失败也必须执行清理；使用 `process.exitCode`，不提前 `process.exit()`。
- Linux 保留 composite action 中 `exec bun ...` 的信号路径并扩展 `cancel.ts`。Windows 使用原生 PowerShell step、显式退出码传播和经验证的进程监管器，不能假设存在 POSIX `exec` 或 Unix 信号。
- 各目标/backend 独立验证进程树取消。Linux 可以在其验证通过后先交付；只有两端均通过的组合才可标为双目标支持。
- 强制终止 GitHub runner 不能保证进程内 finally；外层 GitHub token 撤销和 SSH 清理继续放在独立 `always()` step。

仅对安全的安装下载/token 获取按现有策略重试；工具运行后绝不自动重放整个执行。backend 原生请求重试由 backend 拥有，并在诊断中可见。

## 8. 规范化事件与产物

每次运行独立存储：

```text
$RUNNER_TEMP/agent-runs/<run-id>/
  result.json
  events.jsonl
  effective-config.json
  private/
    native.jsonl
    stderr.log
    backend-config/
```

`private` 可选，须具有受限权限。`native.jsonl` 指强制秘密字段过滤后的原生形状事件，不承诺逐字节原始流。默认不得保留含凭据的原始字节，也不隐式上传 private。prompt、生成的 schema 副本和含秘密配置通过清理移除；调用方原始文件不因引用而成为 runner 可删除资源。

`result.json` 是版本化清单，包含 outcome、能力、产物路径、最终响应、可选 usage、警告和持久化/resume 元数据，采用原子写入。`events.jsonl` 执行中只追加，崩溃后仍有价值。事件含 `schemaVersion`、`runId`、单调递增 `seq`、宿主时间戳、backend、kind 和已验证 data。

初始事件词汇：

| kind                            | 含义                                                    |
| ------------------------------- | ------------------------------------------------------- |
| `run.started`                   | 已验证执行上下文与观察到的 backend 版本，由 runner 发出 |
| `session.started`               | backend 作用域的 session/thread 标识                    |
| `message`                       | assistant/user 文本，可包含原生消息 ID                  |
| `tool.started`、`tool.finished` | 工具/命令生命周期，存在时保留原生标识                   |
| `file.changed`                  | backend 报告的文件变更，不是独立文件系统审计            |
| `usage.updated`                 | 明确单位、范围、快照/增量的用量记录                     |
| `diagnostic`                    | 警告、重试、未知事件、协议细节或 backend 扩展           |
| `run.finished`                  | 唯一最终 runner 结果，只由 runner 发出                  |

usage 规则：

- 缺失的用量/费用应省略或为 null，不编造为零。
- token、美元费用和 CodeBuddy credits 分开，不隐式换算。
- 标记 delta/snapshot，以及 turn/session/task 范围；不能把最终快照与先前更新重复累加。
- 可行时保留原生事件引用，默认规范化产物不保留模型推理内容。

SDK 流与协议读取规则：

首版由 SDK 负责原始流解码，runner 消费 SDK 事件；以下原始字节要求用于锁定 SDK 的传输审查、假 CLI 测试及未来必要的补充传输，不要求立即重写 `ndjson` 解析器。SDK 隐藏的 stderr、临时文件、队列和进程行为也要列入资格验证；无法证明的硬限制应标为缺口，不能写成已实现。默认 native capture 指过滤后的 SDK 原生事件，不承诺捕获底层 wire bytes。

- 增量 UTF-8 解码，处理跨 chunk 行、CRLF 和末行无换行。
- 限制单行、总捕获量、stderr 保留量和解析队列；采用背压，不将全部消息无限堆入内存。
- 未知但合法的 JSON 事件保留为诊断/扩展，不代表完成。必需协议帧损坏或缺失终态为 `PROTOCOL_ERROR`。
- stderr 不作为结构化事件，不通过搜索“success”推断成功。
- 存储失败时停止无界缓冲，保留有界诊断并清理。新契约将必需产物写入失败视为失败；旧接口可保留原有可选产物行为并警告。

原生约束输出后，用固定版本 JSON Schema 校验器解析并本地验证。执行前验证 backend 支持的 schema 子集；不支持的约束直接拒绝，不静默删除。要求 schema 却缺少或返回无效结果时失败。不从自然语言用正则提取 JSON，也不默认为“尽力成功”。值是否存在采用字段存在性检查，`false`、`0`、`null` 与缺失严格区分。

## 9. 凭据、策略与配置

### 9.1 凭据与环境

| backend   | 初始拟支持来源                                               | 备注                                                                                    |
| --------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Claude    | 现有 Anthropic API key、Claude OAuth token、联合身份和云路由 | 抽取时复用现有优先级/验证                                                               |
| Codex     | `exec` 的原生 `CODEX_API_KEY`，或验证后的显式可信登录状态    | 以固定版本确认行为，与 GitHub 凭据分开                                                  |
| CodeBuddy | `CODEBUDDY_API_KEY` 或 `CODEBUDDY_AUTH_TOKEN`                | 验证版本/endpoint；国际版可不设 `CODEBUDDY_INTERNET_ENVIRONMENT`，中国版使用 `internal` |

显式凭据配置存在歧义时拒绝，或在有既定优先级的兼容路径报告所选来源，绝不展示值。CodeBuddy 企业/自托管版本还需要相应 endpoint；不将 `CODEBUDDY_BASE_URL` 解释为通用 Anthropic/OpenAI 网关。

子进程环境从明确兼容基线、所选 backend 凭据和经批准的工具环境授权构建。剥离其他 backend 凭据、`ALL_INPUTS`、GitHub OIDC 签发变量，以及工具不需要的 runner 控制文件变量。SDK、插件和 MCP 子进程同样纳入审查，不能只过滤主 agent。

GitHub 凭据属于独立授权。仅在 workflow 确实需要 CLI 访问时转发 `GH_TOKEN`/`GITHUB_TOKEN`，或仅向 GitHub MCP server 提供作用域凭据；保留外层撤销生命周期。复核外层私有 fork 等前置检查中的凭据存在性枚举，使新 backend 凭据也处于现有授权边界内。

### 9.2 策略是需要验证的要求

profile 表达意图，能力报告说明实际执行的控制。有效计划分别记录 backend 控制和外部控制。sandbox flag、工具 allowlist、permission mode 和可信目录是不同能力。

- `read-only`：要求可执行的写入边界，以及所请求工具的无人值守拒绝行为。
- `workspace-write`：要求可执行的写入范围、明确审批策略，以及宿主要求的命令/网络限制。
- `external-sandbox`：将指定控制交给调用方配置并验证的容器/runner 边界。更宽 CLI 权限须显式配置，不能通过环境标志推断隔离存在。

若宿主要求的命令级 deny 无法由 Codex 等价表达，不得把 `Bash(...)` 字符串转换为较弱的沙箱设置后报告成功。必须在外部边界建立所需控制，否则拒绝。工具 allowlist 不能限制已允许工具内部执行的任意代码。

旧 Claude 保持现有权限语义。新 profile 是单独契约，不能借此弱化现有 auto mode/deny 保护。无人值守下需要确认的操作，必须通过实测确认会拒绝或有界失败，不能无限挂起或偷偷启用绕过。

### 9.3 可信配置与 MCP

适配器声明经验证的配置发现路径和显式配置文件参数。外层扩展对 `.codex`、`.codebuddy`、相关规则、skills/hooks/plugins 和 backend MCP 设置的恢复；保留现有 `AGENTS.md`、`.claude`、`.mcp.json`、Git 和包管理器保护。仅添加两个目录名不代表已覆盖全部自动发现行为。

不得清空用户/项目配置目录。生成文件放入 run 目录；只有验证过的 backend 配置 home override 才可使用，并保留对明确批准的鉴权/session 状态的访问。旧 Claude 全局 settings 修改可在抽取阶段保留，作用域配置属于另一个需要测试的改进。

外层选择可信分支并恢复配置，适配器负责声明发现规则和编译保护。所有已恢复路径继续传递到提交排除逻辑，避免将可信配置替换误提交到 PR。显式引用文件须先校验路径边界和可信来源，再交给适配器。

MCP 使用第 4 节类型化定义，包括 ID、传输、命令/argv 或 URL、cwd、环境/请求头引用授权、必需性与语义工具授权。受保护宿主 server 不被用户覆盖，原生名称由适配器编译。

MCP 协议兼容不等于进程隔离；在 agent 沙箱外启动的 server 也需要适当宿主边界。必需 server 启动失败使运行失败；可选 server 失败产生可见警告。按 backend 验证 readiness，不能假定都发出 Claude 初始化字段。

## 10. 安装与分发

在 `base-action` 内实现统一可执行文件解析器，独立入口和外层共用。输入为 backend、已验证版本、可选显式路径、平台、架构和安装策略；请求通过 `installation` 字段承载，平台来自实际运行环境。分别验证每个 `(backend, version, OS, architecture, policy profile)`。

`install_policy=auto` 在 Linux 为 managed，在 Windows 为 preinstalled。显式 managed 只通过已验证原生分发渠道安装；preinstalled 不下载或升级。显式路径始终跳过下载，不跳过版本/协议/策略验证。解析后的安装方式记录在有效计划中。

版本注册表同时固定 SDK、匹配 CLI、运行时、OS/架构和已验证 profile。`agent_version` 继续指 CLI 版本；SDK 版本由提交的依赖清单与 lock 固定，不新增允许 workflow 任意替换 SDK 的输入。`BackendDescriptor` 和 outcome 增加可选 `sdkPackage`/`sdkVersion`，有效计划记录实际 CLI 来源与两种版本，便于诊断。

SDK 不意味着没有 CLI 安装。Codex 当前 SDK 从 `@openai/codex` 和平台包解析二进制；检查 optional dependencies、包内或传递依赖的分发方式。CodeBuddy 提供 CLI 路径覆盖与自动发现，具体锁定 TS 包是否内置运行时也须检查，不根据 Python 文档推定。解析器验证后，将路径显式传给各 SDK，避免其自动发现绕过版本和 preinstalled 策略。

动态导入只限制执行耦合，不保证安装阶段不下载其他 backend 的运行时。审计各 SDK 安装依赖；若普通依赖安装已携带多个 CLI，需调整为经验证的按需安装或预置布局，确保 preinstalled 路径不产生下载/升级。可安装未执行的 SDK 库代码，但不能因此宣称只下载了所选 CLI。首版不为规避此约束拆成三个发布 action。

当前实现（步骤 8 后迁移）采用统一布局：根 action 与独立 `base-action` 各自在 `dependencies` 固定三个 SDK，并各自持有 `node_modules` 和 lock；不再有 `runtime-sdks/<backend>` 独立 manifest/lock。动态导入只决定执行时加载哪个适配器，不决定安装内容，安装始终包含三个 SDK 库代码。CodeBuddy 包自身带 CLI；Claude 的 optional 平台 CLI 包和 Codex 的 optional 平台二进制未安装。该布局不改变 preinstalled 执行不下载、不升级的约束，也不构成 Codex CLI 已准备的声明。

### 10.1 平台启动与运行时

使用一个 composite action，条件选择 Linux Bash 与 Windows PowerShell step。共享 setup action 可在支持时准备兼容 Node/Bun；Windows 前置依赖通常由操作者预先准备。以真实 `runner.os`/`process.platform` 和架构判断，安装或模型访问前拒绝不支持平台。

启动 step 可分别使用 `run_linux`、`run_windows`，outputs 选择实际运行的 step。抽取期间保留 `run_claude`，引入 Windows 时原子更新全部引用。不同 step 不共享 shell 变量，通过环境传路径并在使用处正确引用。

| 关注点    | Linux 远程                                 | Windows 本地                                                                                    |
| --------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| 启动      | Bash 末尾 `exec bun run`，正确引用入口路径 | `pwsh` 使用调用运算符启动 Bun，传播 `$LASTEXITCODE`；监管器拥有后代进程                         |
| CLI 发现  | 可信显式路径或 managed 安装                | 绝对 `.exe`，或已验证 JS 入口配显式运行时；默认 preinstalled                                    |
| 包启动器  | 使用已验证可执行文件/入口                  | 不能将 npm `.cmd` shim 当 `.exe` 用 `shell: false` 启动；解析真实入口或使用窄范围、已测试启动器 |
| 路径/环境 | `path.join`、原生临时根、`path.delimiter`  | 同样使用平台 API；覆盖盘符、空格、Unicode、环境键大小写和分号 PATH                              |
| 私有文件  | 受限目录/文件 mode                         | 为 runner 身份和必要系统主体设置 NTFS ACL；POSIX mode 不足                                      |
| 终止      | 已验证的进程组/树跟踪，先优雅再强制        | 经验证的原生进程容纳/监管，不能只依赖控制台信号                                                 |
| 网络      | 现有防火墙 runner 和强制白名单             | 操作者配置防火墙/代理或隔离 VM；Linux YAML 不是 Windows 防火墙配置                              |

将硬编码 `/tmp/claude-action` 等 prompt 路径改为平台 runner 临时根下的唯一 run 目录。Actions 使用 `RUNNER_TEMP`，仅明确支持非 Actions 调用时才回退 `os.tmpdir()`。Windows 可执行路径不从 `$HOME/.local/bin/claude` 推导；PATH 不用冒号拼接。凭据/config home 来自真实 runner 身份和已验证 override，而非个人交互用户。

当前 `base-action/src/cancel.ts` 在 Windows 跳过后代发现，依赖 runner Ctrl+C 传播。原生支持需要受监管进程树，优先考虑 kill-on-close 的 Windows Job Object，并在后代可能逃逸前原子创建/分配进程。可移植 JS API 不提供此保证，可能需要小型原生 helper；必须兼容 runner 已有 Job Object 的嵌套约束，覆盖 CLI 和 SDK 生成的后代，并验证父进程强制终止。

不能承诺 `child.kill()` 或 PowerShell 包装器能清理整棵树。精确自有 PID 树终止仅是有界回退，不按进程名大范围终止。所需 profile 无法建立进程容纳时预检失败。

审计所有阶段：外层还有 Bash/安装器、PATH、Git/配置恢复、签名和 MCP 进程。Docker MCP 在 Windows 上属于可选能力；必需 server 缺少运行时则失败，或提供独立验证的原生/HTTP 等价实现。独立 prompt 执行通过，不代表完整外层已 Windows 就绪。

### 10.2 持久 runner 隔离与状态

使用 runner 专属 checkout，不将无人值守任务指向个人开发目录；`actions/checkout` 清理不能触及个人工作树。不修改个人 CLI settings、密钥存储、`.codebuddy` 或保存会话。每次运行生成的配置与秘密文件使用受限权限，只删除记录为当前调用拥有的路径。

初期只接受可信默认分支的手动 job，runner 限定到目标仓库。个人电脑路由不接不可信 fork PR 或 `pull_request_target` checkout。若攻击者可以修改 workflow，job 内 actor 检查已经太晚；workflow 权限、runner 访问限制和可信 ref 门槛共同构成准入策略。非管理员账户不等于 OS 沙箱；不可信工作负载应使用独立隔离的一次性机器/VM。

本地 route 使用 workflow concurrency 串行，只有一个预定 runner 实例。新任务排队时不取消进行中的本地任务。该设置不能阻止其他 workflow，仍须限制 runner 访问，避免多个实例共享全局 CLI 配置。

上传产物必须显式选择：可短期保留规范化 result/events，不自动上传 prompt、秘密、stderr 和 native capture。未上传时文件留在本机，远程消费者无法读取其绝对路径；GitHub job 日志仍会离开本机。“Windows 本地”指执行位置，不代表离线推理，CLI 仍访问配置的模型服务。

resume 不仅需要 backend ID/session ID，还要求兼容本地状态、配置、身份和工作区。默认移除本次拥有的状态；保留会话须另行 opt-in，规定作用域存储、ACL 和过期策略。首版未完成状态保留资格验证的组合拒绝 resume，不因公开输入存在而宣称可用。不跨 Linux/Windows 透明 resume，不复制旧清单中的绝对产物路径。

强制终止有不同保证：监管器应在 handle 关闭时容纳/终止自有进程，但机器崩溃后不能保证即时删文件。生成秘密文件前，先在 checkout 外、操作者配置的 runner 状态目录中原子记录所有权和有界绝对路径，journal 不保存秘密值，并采用受限权限。

runner 启动与每次 agent 调用前，获取本地锁并恢复未完成运行：验证所有权和路径边界，只移除记录的秘密材料，标记中断结果，不将 prompt 读入日志。不跟随 checkout 可控链接/reparse point，不广泛删除目录树。所有权不明、关键清理失败或外部凭据撤销悬而未决时，隔离状态并阻止新执行，等待操作者修复。此恢复也适用于持久 Linux runner。必须测试崩溃/重启恢复，不能宣称崩溃时文件清理一定完成。

Windows 无法满足某 backend 策略时，将对应矩阵项标记不支持，不静默转 WSL、关闭权限检查或迁移到 Linux。

### 10.3 可信宿主策略交付

独立入口新增操作者管理的 `AGENT_HOST_POLICY_FILE` 环境设置。绝对路径与版本化 JSON 文件由管理员在 checkout/temp 根外配置，runner 可读、agent 子进程不可写。受保护仓库变量可选择已部署文件，但 workflow 提供一个路径不证明可信。加载前验证所有者/ACL、批准策略根和宿主身份。若 agent 身份可以修改策略，必要控制必须由独立监管器或执行身份落实；不能信任同账户可写文件。

宿主策略文件包含 `schemaVersion`、target、批准 workspace/temp 根、`requiredControls`、保护 MCP ID、允许工具环境授权、journal 根和外部控制引用。入口验证后转换成 `TrustedHostPolicy`，与 `agent_config` 分开。外部控制须有 verifier、证据引用和有效期；未验证声明不能满足所需隔离/网络控制。backend 能力检查仍然必要。

Windows-local 缺少可信策略时预检失败；迁移期旧 Linux 保留现有策略路径。hardening 校验器要求 Windows workflow 策略引用或仓库规定的书面例外。模板使用仓库变量 `WINDOWS_AGENT_HOST_POLICY_FILE` 指向实际 runner 身份可读的批准文件；变量只提供引用，不携带策略正文或秘密。Linux 继续使用现有防火墙策略，不声称与 Windows 等价。

安装与发布补充要求：

- 提交已验证版本 pin 和支持组合注册表。
- Claude 从当前 `2.1.332` 和匹配 SDK 依赖开始；Codex/CodeBuddy 仅在验证后选择具体 pin，不编造版本。
- 使用官方分发渠道、固定版本与可用完整性校验。安装脚本保留管道失败语义，重试和超时有界。
- 安装到 runner 拥有的工具目录，不覆盖任意用户全局安装。
- 下载阶段不需要模型 API 凭据，不向安装器提供 OIDC 签发变量。
- 初期可保留根 Bun 依赖布局，按 backend 动态导入适配器；动态导入只避免执行耦合，不移除安装依赖。
- 暂不拆成三个独立发布包，保持自包含镜像与 CI 简单。
- 输出仍引用 `run_claude` 时保留该 ID，或在一次明确元数据变更中原子更新引用。

中立名称的新 action 属于可选后续品牌工作；技术实现可继续在既有 `base-action` 路径发布，不重命名仓库或破坏 `uses:` 引用。

## 11. 建议文件布局

新增公共实现全部位于 `base-action`：

```text
base-action/
  action.yml
  package.json
  src/
    index.ts
    run-agent.ts
    contracts/
      request.ts
      outcome.ts
      events.ts
      capabilities.ts
      mcp.ts
      host-policy.ts
    backends/
      registry.ts
      claude/
        adapter.ts
        policy.ts
        events.ts
      codex/
        adapter.ts
        config.ts
        policy.ts
        events.ts
      codebuddy/
        adapter.ts
        config.ts
        policy.ts
        events.ts
    runtime/
      resolve-executable.ts
      process.ts
      cleanup.ts
      environment.ts
      platform/
        linux.ts
        windows.ts
        permissions.ts
    artifacts/
      writer.ts
      schema-validation.ts
    compat/
      legacy-inputs.ts
    run-claude.ts
    run-claude-sdk.ts
    parse-sdk-options.ts
    workload-identity.ts
    cancel.ts
  test/
    contracts/
    fixtures/
      claude/
      codex/
      codebuddy/
```

现有导出保留原路径，可内部委托。仅在兼容收益明确时移动文件；初期保留 `run-claude-sdk.ts`，不为匹配目录树重写执行器。布局是职责建议，不要求每个条目立即创建空文件。厂商 SDK 类型仅在各 backend 目录内使用；若确有双边验证通过的 Claude/CodeBuddy 纯函数，再提取小型共享模块。`runtime/process.ts` 负责宿主监管，不重复实现 SDK 通信；`ndjson.ts` 仅在后续确认需要原始传输时新增。

## 12. 外层 action 的最小迁移

### 12.1 集成修改清单

| 外层区域                                                         | 启用新 backend 前的必要修改                                                                                       |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `action.yml`、输入收集、`src/entrypoints/run.ts`                 | 接收并传递 backend/通用配置，保留 GitHub 鉴权和独立清理；接入 runner 时删除重复 setup，处理返回失败与新增 outputs |
| `src/modes/agent/index.ts`                                       | 生成 request/context/MCP 意图；Claude 兼容路径继续保留原参数构建                                                  |
| `src/modes/tag/index.ts`                                         | 将工具、Git wrapper、编辑权限和评论需求转换为 backend 策略计划，保留可信请求分离                                  |
| `src/create-prompt/index.ts`                                     | 显式返回 context/request 路径；将工具命名、项目规则说明和 slash command 行为适配为 backend 片段                   |
| `src/modes/agent/parse-tools.ts`                                 | 保留旧 Claude 解析，新增类型化语义授权，不能将 `claudeArgs` 当通用协议                                            |
| `config-paths.ts`、`restore-config.ts`、`tool-config.ts`         | 在扩展启动前恢复所选 backend 配置和引用文件，并编译相应写保护；路径继续用于提交排除                               |
| `src/entrypoints/format-turns.ts`                                | 读取规范化 messages/tools/usage，状态来自 outcome，缺失费用不显示成零；保留旧 Claude reader                       |
| `src/entrypoints/update-comment-link.ts`                         | 从 manifest 读取状态、耗时、可选费用；将评论正文发布与统计更新分开处理                                            |
| `src/entrypoints/post-buffered-inline-comments.ts` 及 MCP 写入端 | 明确分类策略，传递每次 run 的缓冲路径并清理，防止跨运行混用                                                       |
| 凭据前置验证                                                     | 复核私有 fork 等凭据存在性判断，使新增凭据继续受授权边界保护                                                      |
| workflow hardening 脚本/配置                                     | 识别中立输入，验证对应策略，按需添加窄范围安装/API 主机                                                           |

外层继续包裹每个 backend 的 session 文件快照/恢复；agent 成功不绕过 Git 恢复、token 撤销或最终报告。输出 `branch_name`、撤销需要的 GitHub token 等，仍须在可选后处理之前发布，保留独立 `always()` 清理条件。

### 12.2 Prompt、评论与后处理决定

Prompt 采用显式文件：有独立可信触发请求时，context 与 request 分开；没有独立请求时，prompt 构建器显式生成主 request 文件并省略可选 context，不让适配器猜相邻文件。保留现有请求来源权限检查。新 backend 默认将请求作为文本；只有明确验证并启用原生命令能力时才执行 slash command，不假定 Claude 命令跨 backend 可用。

外层继续拥有 GitHub 评论职责。tag mode 首次启用新 backend 时，必须验证所需评论 MCP 可用及最终回答更新路径。跟踪链接更新不等于发布最终正文。首版不自动把所有 `finalText` 再发一遍；若以后增加缺失回答补发，必须有可靠的“是否已发布”判据和幂等控制。

行内评论后处理独立于执行 backend。将现有行为明确映射为策略：

| 策略                    | 行为                                              | 首版安排                                                          |
| ----------------------- | ------------------------------------------------- | ----------------------------------------------------------------- |
| `anthropic`             | 缓冲后使用现有 Anthropic 分类器                   | 显式选择，并提供所需凭据；不随 backend 自动启用                   |
| `immediate`             | 不缓冲分类，由工具立即发布                        | 对应现有 `classify_inline_comments: false`                        |
| `buffered-unclassified` | 缓冲后按现有 `confirmed` 规则发布，不调用分类模型 | 新 backend 的默认后处理策略；实现独立分支并验证，不伪装成关闭缓冲 |

旧 Claude workflow 保持现有兼容行为，包括没有直接 Anthropic key 时的回退。新路径选择 `anthropic` 却缺少凭据时，执行前报配置错误，不静默切换。后续可增加可插拔分类器。策略输入的正式命名在 metadata 迁移时统一，但不得仅因环境中存在 Anthropic key 就自动触发调用。

缓冲路径由本次调用的宿主创建并同时传给 MCP 与读取端，不使用全局 `/tmp` 文件。成功、失败、取消都按明确规则处理和清理；初始化失败但没有会话时，不读取先前缓冲。禁止把模型密钥扩散到后续清理 step。

### 12.3 模式与信任场景支持矩阵

模式 `agent`/`tag` 与 backend、OS 是独立维度。以下是启用门槛，不是已完成验证报告：

| 模式/场景             | 启用条件                                                                           |
| --------------------- | ---------------------------------------------------------------------------------- |
| 现有 Claude agent/tag | 保持当前兼容语义，并通过迁移回归；不据此新增 Windows 支持声明                      |
| 新 backend agent mode | 基本执行、可信配置保护、所需 MCP、权限、结果和清理通过验证                         |
| 新 backend tag mode   | 在上述基础上验证评论更新、Git wrapper/提交方式、编辑边界、工具授权和 fallback 行为 |
| 不可信 PR checkout    | 单独验证命令 deny、配置写保护、工作目录限制和凭据边界；无法满足时预检拒绝          |
| Windows 外层模式      | 还需验证 shell/Git/签名/MCP/后处理/独立清理，不能只验证主 CLI                      |

agent mode 不表示输入或 checkout 可信；它仍可运行在 PR 上。Windows 个人电脑 route 的首发准入仍限制可信手动任务，不因矩阵中存在不可信 PR 场景而开放本地执行。

保留 Linux firewall runner、强制白名单和最小权限。Windows workflow 单独验证字面量受限标签集、可信默认分支手动准入、串行任务和宿主策略引用。校验器尚未扩展时，新增 Windows workflow 必须遵循现有例外流程并说明具体原因，不弱化 Linux 检查，不将 Linux 防火墙声明视为 Windows 配置。现有 Claude auto mode 要求继续保留，其他 backend 使用各自验证规则。

## 13. 分阶段交付与验收

### 阶段 0：冻结兼容行为，完成资格验证原型

保存脱敏 Claude fixture：文本成功、结构化成功、工具调用、错误、最大轮次、取消、session 初始化、context/request 顺序、fallback permission mode。枚举外层导入和产物消费者。

用小型 SDK 资格验证程序选择 Codex/CodeBuddy 的 SDK/CLI 配套版本，记录包依赖与安装行为、Bun 兼容性、路径覆盖、事件样本、取消/异常、鉴权、权限、schema、MCP readiness、配置/session home 和进程监管行为。对照固定版本声明与底层 CLI，避免只依据上游 main 或网页。文档或模拟测试不能单独证明真实能力；分别保存 Claude/CodeBuddy 相似行为的正反例，复用只基于验证结果。

验收：兼容期望成为测试；版本矩阵有证据或明确的未验证/不支持状态；不为原型失败的能力承诺支持。

### 阶段 1：Linux 共享 runner 与 Claude 等价迁移

新增公共契约、runner、产物，将现有 Claude 生命周期封装为适配器，保留旧 `runClaude()` 和 action 输出；集中解析可执行文件，替换提前退出。先验证 Linux，允许其独立交付。

验收：现有测试与 metadata 检查通过；旧记录数组、session ID、结构化输出、permission fallback、联合身份清理有覆盖；规范化产物支持成功与部分失败；新返回失败会使 step 失败，旧接口仍抛异常。

### 阶段 2：Linux 独立 Codex/CodeBuddy 适配器

一次接入一个官方 SDK 适配器，共用契约测试，使用隔离测试 home/run 目录。先用 fake SDK 验证映射，再用真实 SDK 配合假 CLI 验证传输/取消/环境，最后运行最小真实 agent smoke test；仅公布通过验证的能力和 profile，不同时维护直接 CLI 备选传输。

验收：只安装/调用所选 CLI；相同简单任务、schema、失败、超时、取消产生有效结果；所需策略不支持时在模型请求前拒绝；不暗中启用权限绕过；真实 CLI 最小 smoke test 与 fixture 测试分开记录。

### 阶段 3：Linux 外层集成

先迁移执行接入、配置恢复、规范化报告和后处理，再启用新 backend 的 agent mode。tag mode 和不可信 PR 分别验收后开放。

验收：每个启用模式/backend 的端到端 workflow 保留身份授权、分支处理、作用域 GitHub 权限、评论、报告、Git/session 恢复和独立撤销；未知费用正确展示，失败结果不能产生绿色 step。

### 独立平台阶段 W：原生 Windows 与 workflow 路由

可与 Linux 后续阶段并行推进，但不阻塞已验证 Linux 组合。实现原生 bootstrap、平台路径/ACL、预装解析、进程容纳、持久状态恢复和字面量 `runs-on` 路由；在实际专用 runner 身份下验证。

验收：含空格/Unicode 路径的假 CLI 能执行，退出码、部分产物、取消、强制终止正确。正常最终化无自有残留进程/秘密文件；强制终止父进程仍容纳后代；崩溃重启在下一次调用前移除 journal 记录的秘密材料，失败则阻止执行。离线 Windows 只排队、不回退；操作仅触及 runner checkout，不修改个人开发树/CLI home。

该阶段是任何 Windows backend 支持声明的前提。独立 action 通过后，外层仍须完成其 Windows 全链路审计和模式验收，才能宣布 Windows 外层支持。

### 稳定与文档阶段

发布版本/能力/模式矩阵和 workflow 示例，验证仅使用 `base-action` 目录的独立镜像安装与运行，更新过时文档，并说明旧产物迁移。废弃 `claude_args` 或改变旧 `execution_file` 默认值属于后续独立重大兼容决策。

## 14. 验证计划

| 层次        | 必须覆盖的场景                                                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 输入        | 默认 Claude、cc 别名、未知 backend、错误 argv JSON、旧新冲突、空数组与默认 false 不误报、保留参数别名、无效超时、缺失新 profile、resume backend 不匹配 |
| 事件适配    | chunk 边界、CRLF、未知事件、坏/超长行、缺少或重复终态、backend 失败但退出零、终态成功但退出非零                                                        |
| 输出 schema | 对象/数组/标量、false/null/zero、缺失、无效 JSON、不支持约束、本地校验失败                                                                             |
| 生命周期    | 获取资源后 setup 失败、启动失败、setup/执行超时、预先取消/执行取消、最终化竞争、清理失败、写入失败、部分记录/session 保留                              |
| 权限        | 强制 deny 不被覆盖、所需控制不支持则预检失败、CodeBuddy 无头行为、无自动绕过、MCP 凭据作用域、过期外部证据拒绝                                         |
| 兼容        | 旧 runClaude 签名/结果/抛异常、旧 action 默认值/输出、Claude 数组消费者、固定文件名兼容与不读旧文件                                                    |
| SDK/分发    | 独立镜像安装运行、SDK/CLI 配套 pin、optional dependencies、preinstalled 无下载、显式路径覆盖、仅所选 backend 执行、Bun、lock 一致性                    |
| SDK 特性    | Codex turn.failed 与流结束区分、AbortSignal、CodeBuddy query 禁用后台任务、resume、settingSources、权限回调覆盖范围、SDK 内部缓冲与临时文件            |
| 外层        | 各已启用 OS/模式/backend、可信配置、MCP 命名/ready、session 保护、缺失费用、返回失败设置非零退出、独立撤销                                             |
| 评论/后处理 | 最终正文与跟踪链接区分、评论 MCP 失败、分类策略、缺少分类凭据、每次 run 独立缓冲、失败/取消无跨 run 误发布                                             |
| 平台        | Linux/Windows bootstrap、空格/Unicode/盘符、PATH 分隔符、exe 与 cmd 解析、CRLF、Windows ACL、服务账户环境、受限账户                                    |
| 路由        | 两组字面量标签、可信默认分支准入、本地离线、无跨目标回退、本地并发、checkout 与个人工作区分离                                                          |
| 进程容纳    | Windows 子/孙进程与 SDK 后代、强制终止 step、Linux 进程组、不误杀其他进程、正常清理与崩溃恢复                                                          |

使用不需要网络凭据的 fixture 测试和假可执行文件，覆盖退出、流、信号和背压。有费用的真实 smoke test 单独且最小化，在每个对外声明的组合运行。Linux 保留原防火墙并按 backend 添加所需主机；Windows 使用单独配置的宿主策略和准入控制。

发布 Linux/Windows × Claude/Codex/CodeBuddy 六格平台矩阵，列出版本 pin、profile、独立/外层范围和排除项；未验证项不隐含支持。矩阵再关联第 12.3 节的模式/信任场景验收。现有 Linux Claude 行为作为兼容基线，不等同于新契约所有 profile 已通过。

实施检查使用仓库 Bun 命令：`bun test`、`bun run typecheck`、`bun run format:check`，以及既有 metadata/hardening 检查；适用时运行 base-action 自身检查。文档单独修改只需相关文档格式和一致性检查，不以此声称运行时能力通过。

## 15. 拟议用法

### 15.1 Workflow 层目标路由

使用两个 job 和字面量 runner 标签，便于访问控制与 hardening 检查。只从可信默认分支手动 dispatch。未知目标不调度任何 job，不存在回退。示例两条 route 都选 Codex，以突出执行位置差异；切换 backend 也要替换相应凭据和配置。

以下仅是拟议模板，不是已安装 workflow。假设 action 位于 checkout 根下 `base-action`，且 `automation/task.txt`、`automation/agent.codex.json` 是已提交可信文件。仓库变量 `WINDOWS_CODEX_PATH` 指向实际 Windows runner 账户可访问的绝对原生路径，例如 `C:\AgentTools\codex\codex.exe`，未设置即失败。CLI 必须匹配已验证 pin。

实际创建 workflow 时将 checkout/setup action 固定到已审查 commit SHA；为便于阅读，模板使用 major tag。以下路径依赖尚待实现的契约和已部署宿主策略，不能直接视为当前支持证明。

```yaml
name: 在所选目标运行 agent
on:
  workflow_dispatch:
    inputs:
      execution_target:
        description: 执行机器
        required: true
        type: choice
        default: linux-remote
        options:
          - linux-remote
          - windows-local

permissions:
  contents: read

jobs:
  linux-remote:
    if: ${{ inputs.execution_target == 'linux-remote' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) }}
    runs-on: ubuntu-24.04-firewall
    timeout-minutes: 35
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: ./base-action
        with:
          agent_backend: codex
          install_policy: managed
          prompt_file: ./automation/task.txt
          agent_config: ./automation/agent.codex.json
          execution_format: normalized-v1
          timeout_seconds: "1200"
        env:
          CODEX_API_KEY: ${{ secrets.CODEX_API_KEY }}

  windows-local:
    if: ${{ inputs.execution_target == 'windows-local' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) }}
    runs-on: [self-hosted, Windows, X64, harness-local]
    timeout-minutes: 35
    concurrency:
      group: harness-windows-local
      cancel-in-progress: false
    env:
      AGENT_HOST_POLICY_FILE: ${{ vars.WINDOWS_AGENT_HOST_POLICY_FILE }}
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - name: 检查本地可执行文件配置
        shell: pwsh
        env:
          CODEX_PATH: ${{ vars.WINDOWS_CODEX_PATH }}
        run: |
          if ([string]::IsNullOrWhiteSpace($env:CODEX_PATH)) {
            throw '请设置仓库变量 WINDOWS_CODEX_PATH，指向原生可执行文件。'
          }
          if (-not [IO.Path]::IsPathRooted($env:CODEX_PATH)) {
            throw 'WINDOWS_CODEX_PATH 必须是绝对路径。'
          }
          if (-not (Test-Path -LiteralPath $env:CODEX_PATH -PathType Leaf)) {
            throw '当前 runner 账户无法访问配置的可执行文件。'
          }
      - uses: ./base-action
        with:
          agent_backend: codex
          install_policy: preinstalled
          path_to_agent_executable: ${{ vars.WINDOWS_CODEX_PATH }}
          prompt_file: ./automation/task.txt
          agent_config: ./automation/agent.codex.json
          execution_format: normalized-v1
          timeout_seconds: "1200"
        env:
          CODEX_API_KEY: ${{ secrets.CODEX_API_KEY }}
```

runner 在自己的 `_work` checkout 执行。其他仓库消费此 action 时，将 `uses: ./base-action` 替换为经过审查的发布引用，并提供该仓库的 prompt/config。示例使用每个 job 的 API key，不需要 OIDC 权限；仅按实际需要扩大权限。若需远程读取产物，显式增加只上传规范化文件的步骤。

### 15.2 在任一目标选择 backend

以下都是拟议 step 片段，实现和验证完成前不可直接使用。通过可信配置文件显式选择 policy；省略 `agent_version` 表示使用提交的已验证 pin。

```yaml
- uses: ./base-action
  id: agent
  with:
    agent_backend: codex
    prompt_file: ./automation/task.txt
    agent_config: ./automation/agent.codex.json
    output_schema_file: ./automation/result.schema.json
    execution_format: normalized-v1
    timeout_seconds: "1200"
  env:
    CODEX_API_KEY: ${{ secrets.CODEX_API_KEY }}
```

```yaml
- uses: ./base-action
  id: agent
  with:
    agent_backend: codebuddy
    prompt_file: ./automation/task.txt
    agent_config: ./automation/agent.codebuddy.json
    execution_format: normalized-v1
  env:
    CODEBUDDY_API_KEY: ${{ secrets.CODEBUDDY_API_KEY }}
    CODEBUDDY_INTERNET_ENVIRONMENT: internal
```

CodeBuddy 配置必须选择已验证的 profile；不支持时有意失败，不自动增加绕过。国际版不设 edition 变量；企业部署另行提供经验证 endpoint。

旧 Claude 用法继续有效：

```yaml
- uses: ./base-action
  with:
    prompt: "概述这个仓库。"
    claude_args: "--permission-mode auto --max-turns 3"
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

第 15.2 节仅为 step 片段，宿主选择沿用第 15.1 节及对应准入/网络策略，并采用最小 workflow 权限。模型生成 JSON 通过环境变量或文件消费，不直接插入 shell 源码。

第 15.1、15.2 是早期拟议模板，不是当前可直接复制的调用方式。步骤 8 后的当前调用方示例为 `examples/agent-run.yml`，它调用 `.github/workflows/agent-run.yml`；两者仍是 candidate，`codex`/`codebuddy` 在模型请求前拒绝。仓库现有的 `claude.yml` 与 `claude-review.yml` 仍调用上游 action，未切换到该 reusable workflow。迁移细节与两个独立 pin 的说明见第 18 节末尾。

## 16. 设计决定与剩余验证

实施决定：

1. 规范选择器为 `agent_backend`，cc 仅为 Claude 别名。
2. 每次调用恰好一个 backend，不自动重放或跨 backend 回退。
3. 三个 backend 首版均采用各自官方 SDK；Claude 保留旧接口，Codex 使用 runStreamed，CodeBuddy 使用一次性 query，不默认引入双传输或实验性长期 Session。
4. 使用中立 result/event schema，可选过滤后的 native capture，不将 Claude SDK 消息作为通用格式。
5. 权限属于经验证的能力契约，不是参数重命名。
6. 公共运行时代码全部位于 base-action；外层保留 GitHub 编排，修改明确的集成边界。
7. 必须使用经过验证的 pin，未验证 profile 不默认支持。
8. workflow/job 选择执行机器，适配器不执行机器调度。
9. Linux 默认 managed，Windows 默认 preinstalled；逐 OS/backend/profile 验证。
10. 本地工作区/config/凭据与个人开发环境分离，Windows 支持包括 ACL、后代清理与状态恢复。
11. 适配器返回 backend 执行结果，runner 唯一生成最终 outcome；入口对所有非成功状态设置 step 失败。
12. 新契约必须显式选择 policy。默认 false、空数组和其他禁用值不构成跨 backend 冲突。
13. 用户 MCP 和宿主 MCP 分开传递，凭据通过内部引用解析；外部控制必须有已核验证据。
14. Linux 可先交付；Windows 独立设门槛，agent/tag/不可信 PR 分别验收，不能互相推定支持。
15. 评论发布和分类属于外层策略，不因执行器切换或环境中出现某个 key 自动改变。

剩余经验验证包括 SDK/CLI 配套版本、依赖分发与按需安装、Bun 兼容性、显式路径覆盖、SDK 环境合并与内部缓冲、Codex 流式失败/鉴权/resume、CodeBuddy 权限回调和 outputFormat/schema 组合、配置 home/session 状态、MCP readiness，以及两个平台的进程树终止。Claude/CodeBuddy 的相似行为逐项验证后再复用，不把产品实现来源作为兼容证据。Windows 须在真实 runner/服务账户下验证，监管器实现和原生 helper 打包先做原型。

这些是实现验收门槛，不需要现在猜测 CLI 命令。后处理策略正式输入命名、事件 payload 细化和具体支持版本在对应实施阶段落定，不影响本文已明确的职责与可信边界。

## 17. 参考资料与证据限制

仓库证据见第 2、12 节。本次 SDK 修订依据 2026-12-01 会话中已查阅的官方 CodeBuddy SDK 文档和 OpenAI Codex TypeScript SDK README/源码。上游 main 及网页会变化，不等于已发布且已锁定版本的兼容承诺；实施时保存配套版本与验证证据。本轮只修订文档，不重复声称已完成运行验证。

- [GitHub：添加自托管 runner](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners)：Windows 注册、可选服务、账户要求、在线状态和仓库访问。注册命令/token 必须从目标仓库设置生成。
- [Claude Code 编程/无头执行](https://code.claude.com/docs/en/headless)：非交互、结构化/流输出、权限和会话延续。不能假设当前 pin 支持较新文档中的全部参数。
- [CodeBuddy IDE 概览](https://www.codebuddy.ai/docs/zh/ide/User-guide/Overview)：区分 IDE 内置 CLI 与独立 CLI。本设计面向可在 CI 中运行的独立 `codebuddy`/`cbc`，不是 GUI 启动器。
- [CodeBuddy 无头模式](https://www.codebuddy.ai/docs/cli/headless)：输出格式、schema、resume、权限注意事项、后台限制与禁用变量。权限说明与部分示例存在差异，需要实测。
- [CodeBuddy 身份与访问管理](https://www.codebuddy.ai/docs/cli/iam)：原生凭据、版本环境、企业 endpoint 和第三方模型配置区别。
- [CodeBuddy workflow stdio 协议](https://www.workbuddy.ai/docs/cli/workflow-stdio-protocol)：任务/控制事件、晚到进度、扩展和敏感初始化数据；文档形状不证明与 Anthropic SDK 完全互换。
- [CodeBuddy Agent SDK 概览](https://www.codebuddy.ai/docs/cli/sdk)：官方包、Preview 状态、运行时和默认配置隔离。
- [CodeBuddy TypeScript SDK](https://www.codebuddy.ai/docs/cli/sdk-typescript)：query、路径/环境、Bun、MCP、取消、resume、outputFormat、result，以及 query 禁用后台任务的行为；结构化输出具体类型须核对固定包。
- [CodeBuddy SDK 权限](https://www.codebuddy.ai/docs/cli/sdk-permissions)：permission mode、canUseTool 触发条件、工具规则和程序化批准/拒绝。
- [Codex TypeScript SDK README](https://github.com/openai/codex/tree/main/sdk/typescript)：CLI 包装、runStreamed、outputSchema、resume、env 与 config。
- [Codex TurnOptions](https://github.com/openai/codex/blob/main/sdk/typescript/src/turnOptions.ts)、[CodexOptions](https://github.com/openai/codex/blob/main/sdk/typescript/src/codexOptions.ts)、[ThreadOptions](https://github.com/openai/codex/blob/main/sdk/typescript/src/threadOptions.ts)：AbortSignal、CLI 路径覆盖、配置和权限选项。
- [Codex thread 实现](https://github.com/openai/codex/blob/main/sdk/typescript/src/thread.ts)、[exec 实现](https://github.com/openai/codex/blob/main/sdk/typescript/src/exec.ts)：流式终态处理、CLI 解析、子进程与 stderr 行为。源码审查不替代进程树与平台实测。
- [OpenAI Codex 非交互模式](https://developers.openai.com/codex/non-interactive-mode)：底层 CLI 参考；原研究未成功获取完整页面，首版集成以官方 SDK 和所选版本为准。

设计编写阶段未安装或调用 CLI、未使用凭据、未验证真实 backend 兼容性；实施阶段的实际证据以下述记录为准。本文的接口、模板和验收要求均不代表运行时功能已经实现。

## 18. 已审阅计划实施记录

本节按 `toasty-vortex-turing-1JMkaJZK.md` 的步骤 0 → 1 → 2 → 3 → 4 → 5a → 5b → 6 → 7 → 8 更新。每步验收、记录后创建一次本地提交；不推送、不发布、不触发远程 runner。GitHub context/API/OIDC/MCP 运行时全部使用本地替身；真实模型请求单独显式验证，不计入默认离线测试。Windows 本地开发验证不证明 Linux 或持久 GitHub runner 的进程树、ACL、崩溃恢复及 `always()` 运行保证。

### 步骤 0：兼容基线与本地验证环境（2026-12-01）

初始 HEAD 为 `4411a9e`，唯一未跟踪文件是本文，没有已有多 backend 实现需要重复。已读取根及 `base-action/CLAUDE.md`、`.claude/settings.json` 和整份计划/架构；保留 hooks、签名配置、个人 CLI 配置及项目 `.codebuddy`。

环境：Windows x64，Node `26.13.0`，Git `2.56.0.windows.4`。PATH 和常用安装位置未找到 Bun；通过 npm registry 确认渠道后，将 `bun@1.4.5` 放入忽略目录 `node_modules/.local-tools`，不作全局安装。可执行文件为 `node_modules/.local-tools/node_modules/bun/bin/bun.exe`。SDK 基线为 lock 中的 Claude Agent SDK `0.3.332`；仅查询三个全局 CLI 的 `--version`：Claude `2.1.333`、Codex `0.172.0`、CodeBuddy `2.188.0`，尚未验证模型/协议配套。Claude shim 指向 `@anthropic-ai/claude-code/bin/claude.exe`；Codex 的 `bin/codex.js` 再解析平台 `codex.exe`；CodeBuddy 的 `bin/codebuddy` 是 JS 入口，须显式 Node 运行时。不能把 `.ps1` 交给 SDK 当原生可执行文件。

依赖准备命令为 `bun install --frozen-lockfile --ignore-scripts --omit optional`，分别在根和 `base-action` 执行。普通安装在 186 MB 的 Claude optional 平台包下载期间提前退出，没有完成 Octokit 的嵌套依赖；省略 optional 后根包补齐 17 个包且退出 0，没有修改 manifest/lock，也没有覆盖已安装 CLI。缺失 `.bin` 时使用 `npm rebuild --ignore-scripts typescript prettier` 恢复本地检查入口。工具 PATH 仅在验证进程中增加 Bun 和 `C:/Program Files/Git/bin`。

本步只增补兼容测试，未改生产代码：

- `base-action/test/run-claude-sdk.test.ts`：文本/工具消息有序保存、session、首 result 停止、日志隐藏/完整日志、结构化对象及旧 truthiness、最大轮次边界和原生失败、缺终态、context/request 顺序、fallback 切换/失败/输入释放。
- `base-action/test/run-claude.test.ts`：旧导出路径和类型、真实归约层后的返回形状、resume/参数透传、execution-only outputs/退出责任与 SDK 异常/部分记录。仅 mock 官方 SDK，不 mock 自有 runner 模块，避免 Bun module mock 泄漏。
- `base-action/test/execution-file.test.ts`：固定文件名、空/非空 JSON 数组、缺目录环境/文件、写失败。
- `base-action/test/workload-identity.test.ts`：停止刷新、重复 stop、只删除自有目录并保留调用方配置。
- `test/action-metadata.test.ts`：旧四 outputs 及 `run_claude` 映射、根六 outputs、legacy 输入默认值/接线。

验收命令与证据：

| 命令/范围                                                                                                                      | 结果                                            | 限制                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun test base-action/test/run-claude-sdk.test.ts base-action/test/run-claude.test.ts base-action/test/execution-file.test.ts` | 27 pass / 0 fail                                | fake SDK，未请求模型                                                                                                                                                   |
| `bun test base-action/test/workload-identity.test.ts -t stop`                                                                  | 4 pass / 0 fail                                 | OIDC 全 mock，包含原有清理用例                                                                                                                                         |
| `bun test test/action-metadata.test.ts -t 'outputs\|legacy inputs\|run_claude step'`                                           | 6 pass / 0 fail                                 | 包含原有 shell 插值断言                                                                                                                                                |
| 根及 base-action `bun run typecheck`                                                                                           | 通过                                            | 本地 Bun + TypeScript                                                                                                                                                  |
| base-action `bun run format:check`                                                                                             | 通过                                            | Prettier 3.5.3                                                                                                                                                         |
| base-action `bun test`                                                                                                         | 209 pass / 3 fail（212 tests / 13 files）       | 既有 log 用例的 URL pathname 在 Windows 无法作为 cwd；两个 POSIX `0600` 断言实际为 `0666`，不等于 NTFS ACL 验证                                                        |
| 根 `bun test`                                                                                                                  | 未全套通过，单进程未产出最终统计                | 已改为逐文件子进程基线，防止既有进程/CWD 问题中断其余测试                                                                                                              |
| 根 60 个测试文件逐文件隔离                                                                                                     | 修复依赖后 48 个文件退出 0，12 个失败或有界超时 | 初轮日志 `node_modules/step0-root-per-file.jsonl`；依赖修复后复测 9 个文件均通过，见 `node_modules/step0-root-repaired.jsonl`；3 个平台密集文件触及单文件 20–25 秒上限 |
| 实际入口相关 `agent-mode-moderation`、`fork-pr`、`install-pipefail`                                                            | 44 pass / 0 fail                                | 实际 src 加载已恢复；GitHub/API 全部使用原有本地替身，没有请求模型                                                                                                     |
| 根 `bun run format:check`                                                                                                      | 通过                                            | 本文已按 Prettier 3.5.3 格式化并纳入本步暂存范围                                                                                                                       |
| `python .github/scripts/check_workflow_hardening.py`                                                                           | 通过，检查 17 个 job                            | 初次缺 PyYAML；用 `python -m pip install --target node_modules/.local-tools/python PyYAML==6.0.3` 准备本地依赖，并仅为该进程设置 PYTHONPATH；未修改 hardening          |

Windows 既有平台限制单列：metadata 的两个 SIGINT 清理测试超时（Git Bash 可运行其余 17 项）；`cancel.test.ts` 自行跳过 8 项；config/fetch-depth 的 `file:///tmp/...` 被 Git for Windows 解释为不存在的网络样式路径；config-paths/tool-config/restore-config 的链接、大小写和 `mkdir('.')` 行为不同；git wrappers 的 POSIX shell/PID 与路径语义、session-guard 的 mode/FIFO/链接、SSH 的 POSIX mode、image-downloader 的斜杠期望不成立。未将这些测试跳过或放宽断言来制造全绿。

已知待迁移问题：独立 `src/index.ts` 的 catch 调用 `process.exit(1)`，不能依赖其 finally 清理联合身份；在步骤 3/4 改为等待清理并设置退出码。旧结构化顶层 falsy 行为保持兼容，新契约另行支持 false/0/null。步骤 1 的 SDK/CLI 执行资格、模型凭据和本地 MCP 尚未验收；本步证据不开放任何新 backend/profile。

### 步骤 1：SDK/CLI 配套与依赖资格（2026-12-01）

步骤 0 提交为 `a8b3a73`。本步固定候选版本、实现预置 SDK 解析/显式准备工具，并新增真实 SDK + 假 CLI 的可重复协议资格测试。用户已另行安装 Bun，确认 `C:/Users/Admin/.bun/bin/bun.exe` 为 `1.4.5`；后续命令使用此版本，Node 为 `26.13.0`。尚未在 workflow 所固定的 Bun `1.4.4` 或 Linux 上运行，本步不更改 workflow 或既有 CLI 安装版本。

| backend   | 固定 SDK                                 | 本地 CLI                                 | Windows 协议 fixture                          | 本地真实模型                                                      | profile 支持声明                                                |
| --------- | ---------------------------------------- | ---------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------- |
| Claude    | `@anthropic-ai/claude-agent-sdk@0.3.333` | `2.1.333`                                | 通过，含权限回调与 MCP status 模拟响应        | 失败：CLI 返回未登录；未重试                                      | 三种 profile 均 candidate                                       |
| Codex     | `@openai/codex-sdk@0.172.0`              | `0.172.0`                                | 通过，含 Bun 导入、schema 文件、resume 与取消 | 一次只读往返返回 `QUALIFY-LOCAL-OK`，约 8.2 秒；另有 1 秒超时观察 | 三种 profile 均 candidate；模型往返不证明隔离                   |
| CodeBuddy | `@tencent-ai/agent-sdk@0.3.308`          | `2.188.0`，bundled manifest 匹配全局安装 | 通过，包含明确的能力缺口断言                  | 因先前个人认证/日志路径沙箱拒绝而跳过，不绕过、不重试             | 三种 profile 均 candidate，静默取消缺口阻止开放需有界监管的组合 |

Linux 的全部 backend/profile 组合未验证。Windows 持久运行与完整进程树监管标记 unsupported；其余组合未验证。注册表的 18 个 OS/backend/profile 条目均未开放，`verified` 和 `realControlVerified` 为 false。此矩阵只记录证据，不把 CLI 参数、模拟 ACK 或模型回复当作真实策略保证。

依赖布局与固定版本：

- 根和独立包固定 Claude SDK `0.3.333`，lock 同步；两个 `bunfig.toml` 设置 `[install] optional = false`，省略 SDK 可选平台 CLI。执行入口仍使用现有显式 Claude 路径。旧公开 `runClaude()` 的可选路径类型保持不变；不将它无路径时的 SDK 行为算作新 preinstalled 保证。
- Codex 和 CodeBuddy 分别位于 `base-action/runtime-sdks/<backend>`，各自有独立 manifest/lock。基础安装不会安装这两个 backend。Codex SDK 自身不包含平台 CLI；CodeBuddy SDK 实际包含完整 CLI，准备时会下载，未剥离包内容。
- `scripts/prepare-sdk.ts <backend>` 是操作者显式准备步骤，不由执行代码调用；复用注册表版本，执行冻结 lock、禁止生命周期脚本、忽略 optional 的安装，子环境只保留系统/代理/证书白名单，不转发模型、GitHub 或 IDE token。
- `resolveSdkModule()` 只读取固定本地布局、核对包名/版本/入口及真实路径边界；缺失或不匹配即失败，不安装、不向上搜索、不切 backend。Codex 仅 ESM `exports.import` 不能使用 CommonJS resolve，已改为读取固定包 manifest 的声明入口；被 exports 隐藏的根入口不回退到 main。
- 普通 action 的既有 CLI pin 仍为 `2.1.332`；本步仅证明本地 `2.1.333` 的协议/导入和未登录结果，不宣称 managed pin 已验收。新版本选择与 managed 安装将在入口迁移时统一，未验证组合继续拒绝。

可在仓库根运行（PowerShell 将用户 Bun bin 加到当前进程 PATH；不修改个人配置）：

```powershell
$env:PATH = "$env:USERPROFILE/.bun/bin;C:/Program Files/Git/bin;" + $env:PATH
bun install --frozen-lockfile --ignore-scripts --omit optional
bun run base-action/scripts/prepare-sdk.ts claude
bun run base-action/scripts/prepare-sdk.ts codex
bun run base-action/scripts/prepare-sdk.ts codebuddy
bun test base-action/test/backend-registry.test.ts base-action/test/qualify-local.test.ts base-action/test/run-claude-sdk.test.ts base-action/test/run-claude.test.ts base-action/test/execution-file.test.ts
bun test ./base-action/test/sdk-qualification.ts
bun run typecheck
bun run --cwd base-action typecheck
bun x --no-install tsc --noEmit --strict --noUnusedLocals --noUnusedParameters --noUncheckedIndexedAccess --target ESNext --module ESNext --moduleResolution bundler --lib ESNext --types bun,node --skipLibCheck base-action/scripts/prepare-sdk.ts base-action/scripts/qualify-local.ts
```

根/独立包/两个可选 SDK 的冻结 lock 安装全部退出 0、无需 lock 改写；准备脚本再运行显示 no changes。定向兼容/注册表/工具用例最初 67 pass，随后工具追加部分事件回归；真实 SDK 协议用例 24 pass / 0 fail，161 个断言，两包类型检查及独立工具 tsc 通过。最终提交前的完整适用检查结果另见本节结尾。

`test/sdk-qualification.ts` 必须显式带 `./` 单独运行：它不使用默认 test 文件名，避免选装 SDK 缺失影响默认套件，也避免旧测试的进程级 `mock.module()` 替换真实 Claude SDK。Codex 假可执行入口在 Windows 使用 Node `module.registerHooks` 测试代理，原 SDK 不打补丁；该代理要求 Node 22.15+/23.5+，缺少时明确 skip，不能据此声称旧 Node 已通过。测试使用隔离目录、仅记录白名单环境及模拟消息；取消检查真实 fixture PID 退出，并区分 fixture 30 秒自停，不声称完整进程树已回收。

本次协议发现及后续适配约束：

- Claude 的 `is_error` result 不自动抛异常，须自行归约失败；取消直接子进程约需 7 秒，宿主不能提前退出。schema 用公共 `outputFormat` 或旧兼容参数；无模型登录，真实 schema/MCP/resume 尚未验证。
- Codex 的 env 替换宿主环境；工作目录经 `--cd` 传输，进程 cwd 本身沿用宿主。`turn.failed` 且退出 0 仍是失败；必须排空流才能观察 SDK 的非零退出错误，部分事件在流末异常时也保留。schema 临时文件与 resume 参数传输通过，不证明真实 session 恢复或 schema 执行能力。
- CodeBuddy 的 env 合并宿主变量，且调用方可将后台禁用值覆盖为 0；适配器须剥离未批准变量并强制 `CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS=1`。`settingSources` 省略和空数组都传 `none`，与 Claude 的区别已覆盖。
- CodeBuddy `outputFormat` 虽有类型声明但未传到 transport；公共 `extraArgs` 可传 `--json-schema`，仅 fixture 证明传输，真实 CLI 接受/执行该参数未验证。schema 功能不得据此开放。
- CodeBuddy 非零退出且无 result 时可静默 EOF，必须要求成功终态。静默子进程不会因 abort、interrupt ACK 或 Query.return 而结束；一次性 Query 没有公开 close，测试由宿主对本次 fixture PID 收尾。此为真实 SDK 对假 CLI 的负面证据，不能靠私有字段或把 ACK 当退出绕过。
- canUseTool 允许/拒绝、request ID 关联和 MCP connected/failed 状态均有模拟控制协议证据；真实规则覆盖、配置发现、MCP readiness/工具执行及本地 session 存储仍待对应适配器阶段验收。

真实调用工具仅覆盖 win32-x64 的已观察 npm 布局，默认不调用模型：

```powershell
bun run base-action/scripts/qualify-local.ts --preflight --backend claude
bun run base-action/scripts/qualify-local.ts --preflight --backend codex
# 以下显式连接模型服务，不属于默认测试
bun run base-action/scripts/qualify-local.ts --backend codex --timeout-ms 90000
bun run base-action/scripts/qualify-local.ts --backend claude --timeout-ms 90000
```

工具不输出自由模型文本或原始 SDK stderr/错误，仅记录标识匹配、固定错误码与受控诊断；单元测试覆盖日志隐私、终态后异常、部分事件、工具事件审计。最初 Codex 真实成功发生于工具最终审查修正前；修正后只运行离线 preflight/单测，不重复消耗模型额度，也不将旧调用冒充最终工具的真实复验。Claude 的现有登录文件存在不代表凭据有效，真实结果为未登录。

个人现有登录未被复制或打印，GitHub/IDE token 不转发给模型 CLI。Codex 的个人 home 配置仍可能被加载，本工具的 read-only/never 和“勿调用工具”prompt 不提供配置或 MCP 隔离；观察到工具事件会判资格失败，不能撤销已经发生的工具行为。因此成功仅证明模型往返，不开放 profile。Codex 没有 persistSession 开关，真实调用在个人 `~/.codex` 写入会话 rollout/sqlite 状态；没有修改个人配置或全局 Git。严格 session/配置隔离仍是后续准入条件。

步骤 1 最终验收：定向注册表/工具/旧兼容测试 **68 pass / 0 fail**（336 断言）；独立真实 SDK fixture **24 pass / 0 fail**（161 断言）；实际外层入口相关 3 文件 **44 pass / 0 fail**；默认独立包 **250 pass / 3 fail**（253 tests / 15 files），3 项均为步骤 0 相同的 Windows console/CWD 和 POSIX mode 基线失败，没有新增失败。根与独立包 typecheck、format:check、显式工具 tsc、编辑器诊断、diff 空白检查和 17 job hardening 均通过。未重复运行已记录的根全部平台密集测试；不得将本次定向通过描述成根全套通过。

步骤 1 以固定版本和正/负证据收口：缺少 Claude 登录、CodeBuddy 沙箱授权及 Linux 环境不阻塞独立离线实现；未验证的策略/schema/MCP/resume 能力不开放，后续步骤按该边界实施。真实 CodeBuddy 重试须由操作者解决沙箱限制后明确要求，本步不提供绕过方案。

### 步骤 2：公共契约、输入和规范化产物（2026-12-01）

步骤 1 提交为 `5b6c0ed`。本步新增 `src/contracts/`、`src/compat/legacy-inputs.ts`、`src/artifacts/writer.ts` 和 `schema-validation.ts` 及四个测试文件；路径相对于 `base-action/`。独立包固定 `zod@3.25.76` 和 `ajv@8.17.1`，同步其 lock；根包暂不新增依赖，独立复制安装边界在步骤 8 验收。未接入生产入口、未更改旧 `runClaude()` API、固定 legacy 文件名及 JSON 数组结构，也未开放新 backend/profile。

契约及输入边界：

- 运行时校验 request/outcome、adapter events、backend options、resume、MCP、host policy 和路径；适配器不能发出 runner 自有的开始/结束事件。结构化值按属性存在性处理，保留 `false`、`0`、`null`。
- 可信上下文使用模块私有 WeakSet 身份及 WeakMap 授权状态，深冻结独立快照；spread/序列化副本不可信。external-control 记录必须经真实 verifier 接受，不能仅凭字符串声明；同步构造器拒绝异步 verifier，并观察已启动 Promise 的拒绝，避免额外未处理异常。
- `toolEnvGrants` 仅授权环境变量名称；新增 host-build-only `credentialGrants` 分别授权 ref 对应的 env/header 名称，权威副本不暴露给调用方。该细化补足 §4 类型草案中引用授权关系，用户配置不得提供这些宿主授权。
- 保留旧 Claude opaque `claude_args`，默认 false/空 argv 不意外切换契约；Codex/CodeBuddy 始终走新契约并要求显式 profile。拒绝未知/保留 argv、冲突和未支持的旧字段。相对 `agent_config` 按选定工作目录解析；旧 prompt 与 prompt_file 仍互斥，新契约按设计文件优先。
- realpath 后检查 cwd、prompt、schema、executable 和 MCP cwd 边界；Windows junction 逃逸回归实际通过。输入诊断使用受控文本，不回显任意动态 ID、路径或原始异常 cause。

产物与恢复边界：

- 每个 run 独占目录和 `run.meta.json`，增量单调序号 events，原子 result/effective-config，默认关闭 native。finalize 立即封口并排空已接受的 events/native/config 写入；唯一终态、相同结果的提交重试和写入超时均有回归。
- 恢复同时核对 marker、result、events、config、native 的适用 run/backend 身份及序号/生命周期。已提交结果恢复为 sealed；只有 run.finished 而无匹配 result、残缺尾行或损坏记录均 fail-closed，不静默续写或切换 outcome。
- start 元数据、完整 outcome、events、native、config 均经过结构过滤及可选已知凭据 redactor；默认删除 reasoning 和可识别秘密动态 key，敏感字段替换。自定义 redactor 同时接收 key 字符串，改变的 key 条目删除而非重命名；不宣称通用秘密扫描。使用 data properties 避免 `__proto__` setter 副作用，底层错误不通过 cause 外泄。
- events/config 持久化失败使暂定成功失败；已有 failure/cancelled/timed_out 保留主状态、phase、error 并添加 warning。Windows native 需要 host-verified private storage；POSIX mode 不作为 NTFS ACL 证据。
- 文件系统 Promise 超时不能取消底层 I/O；迟到临时写入在操作结束后再次尽力清理精确的本次 tmp 路径。进程崩溃、持久宿主锁/ACL/隔离与跨进程并发恢复不在本步验收范围。

固定 Ajv 使用离线 draft-07 严格模式，不进行远程引用加载、异步 schema 或自然语言 JSON 提取；区分真实 subschema 与 enum/const/default/examples 字面数据，错误不保留原始 Ajv cause 或敏感 instancePath。

验证环境仍为 Windows x64、Bun `1.4.5`、Node `26.13.0`；无需模型或 GitHub 凭据：

```powershell
$env:PATH = "$env:USERPROFILE/.bun/bin;C:/Program Files/Git/bin;" + $env:PATH
bun test base-action/test/contracts.test.ts base-action/test/legacy-inputs.test.ts base-action/test/artifact-writer.test.ts base-action/test/schema-validation.test.ts base-action/test/run-claude-sdk.test.ts base-action/test/run-claude.test.ts base-action/test/execution-file.test.ts
bun run --cwd base-action typecheck
bun run typecheck
bun run --cwd base-action format:check
git diff --check
```

最终定向及旧兼容验收 **223 pass / 0 fail**（7 文件、1549 断言）；其中四个步骤 2 文件 **196 pass / 0 fail**。根及独立包 typecheck、独立包 format:check 和 diff 检查通过。此前完整独立包为 **404 pass / 3 fail**（407 tests / 19 files），3 项仍是步骤 0 的 Windows console/CWD 和两个 POSIX mode 基线失败；最终复核后未重复该平台失败套件，不宣称全套全绿。新增恢复、脱敏、verifier、相对配置与终态优先级回归均纳入最终定向验收。

本步不重复真实模型或 CodeBuddy 调用，不连接真实 GitHub，不修改个人 CLI/全局 Git 配置。步骤 3 将实现 lifecycle/cleanup/取消及 Claude adapter；未验证的策略组合继续拒绝。

### 步骤 3：生命周期、取消与 Claude runner（2026-12-02）

步骤 2 提交为 `c089d36`。本步以已实现生命周期与离线组合验收收口；真实策略、完整进程树及模型资格仍未开放，不作为已通过能力。以下证据区分离线实现、真实 SDK 协议与尚未开放的生产能力，不将 fake transport 计作模型或宿主策略验证。历史中间结果保留供追溯，最终证据见本节末尾。

已实施的本地边界：

- `base-action/src/run-agent.ts` 统一 prepare、execute、暂定结果、逆序 cleanup 和最终提交；宿主取消优先于 timeout，保留较早主错误及部分 session。提交开始时冻结决定，拒绝终态后事件；setup/execute 取消等待有界 grace，cleanup 使用独立期限，关键清理失败使暂定成功失败。
- `runtime/cleanup.ts` 对 drain 中的迟到注册共同收敛，终态后的迟到清理通过宿主观察器报告，不重写已提交 manifest。`runtime/environment.ts` 构造显式白名单环境，凭据 ref 必须有精确宿主授权；`resolve-executable.ts` 只进行离线文件与 pin 检查，不安装、不搜索 PATH、不执行版本探针。
- `runtime/process.ts` 对本次直接子进程提供有界等待、取消与清理，使用 SDK 公共 spawn hook，精确允许固定 Claude SDK 的 metadata；未证明 Linux process group 或 Windows Job Object/后代清理。真实固定 SDK 的独立子进程测试只证明 hook 请求在 spawn 前通过验证，不证明完整 CLI 生命周期或策略隔离。
- `backends/claude/execution.ts` 显式接收 context/request 文件，输出规范化事件，按存在性保留结构化 `false`、`0`、`null`，首个 terminal 即停止读取；校验终态/session，必需 MCP 在首个 prompt 前进行有界 readiness 轮询。interrupt/close 失败作为关键清理错误，不伪造 SDK 未提供的退出码。
- 旧 `runClaude()` 保持 execution-only、导出与异常语义，固定 execution 文件名及 JSON 数组不变；新旧路径只共享纯 terminal 判断，不把新契约的标量语义强加给 legacy。
- `cancel.ts` 新增可注销异步信号桥接，不自行退出或终止无关进程；旧同步 `onCancel()` 保留。独立入口 `index.ts` 的迁移和移除 `process.exit(1)` 属于步骤 4，当前尚未实施。
- WIF 新增显式可变环境、独占 token 目录与严格清理选项；默认保留旧接口。取消后禁止迟到写入，清理只恢复仍由自身持有的环境值、删除自己独占的目录；失败可重试且不泄漏原始异常。忽略 abort 的 OIDC 客户端不启动重叠请求，真实 socket 取消仍未验证。
- 插件安装复用原解析与串行流程，新增宿主内部执行器，不回退真实 spawn；先验证全部输入，再产生副作用。新路径关闭原输入日志并将验证错误改为固定消息，旧无 context 的错误文本保留。

退出码问题已独立复现：Bun `1.4.5` 执行 `process.exitCode = 1; process.exitCode = undefined` 后仍读回 `1`、最终退出 `1`。legacy schema 负例真实调用 `core.setFailed()`，因此此前存在断言全通过但退出失败。现仅在该负例 spy `setFailed()` 并验证两次失败调用/异常，移除 adapter 测试无关的退出码重置；不修改 legacy 缺失或零值输出的生产失败语义，也不全局强制退出码为零。修复后新旧 Claude 两文件 **51 pass / 0 fail / exit 0**。

最终离线分层验收（Windows x64、Bun `1.4.5`、Node `26.13.0`；不连接模型、GitHub、OIDC 或 MCP）：

| 范围                                                                                                                               | 实际结果                                                            | 证据限制                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 初始化/兼容六文件组合：`claude-initialization`、`claude-adapter`、`run-agent`、`validate-env`、`install-plugins`、`run-claude-sdk` | 225 pass / 0 fail，888 断言，exit 0                                 | worker 复验；fake query/隔离夹具，runtime-process 仅验证 spawn hook 请求，不证明生产 prepare、完整进程树或宿主策略                       |
| runner 与 WIF 过滤组合（排除两个既有 `0600` 断言）                                                                                 | 122 pass / 2 filtered / 0 fail，572 断言，exit 0                    | parent 复验；过滤只针对既有 POSIX mode 断言，不证明 NTFS ACL                                                                             |
| 初始化内部测试 `claude-initialization`                                                                                             | 23 tests                                                            | 只验证离线 seam；settings 全部拒绝，不替代生产 `createClaudeBackend()` 或 runtime 集成                                                   |
| 独立包全套 `C:/Users/Admin/.bun/bin/bun.exe test --cwd base-action`                                                                | 661 pass / 2 skip / 3 fail，3362 断言，666 tests / 26 files，exit 1 | 3 项均为既有基线：`log.test.ts` 的 Windows URL pathname cwd `ENOENT`/stdout `undefined`，以及两个 WIF 期望 `0600`、实际 `0666`；不是全绿 |
| 根与独立包 typecheck、独立包 format:check、本文及 `test/cancel.test.ts` 定向 format、`git diff --check`                            | 全部 exit 0；编辑器诊断无问题                                       | 只证明本地静态检查与格式；不证明运行时能力                                                                                               |

console 基线另行最小确认：Windows `new URL(...).pathname` 作为 cwd 时子进程返回 `ENOENT`、stdout 为 undefined；同目录经 `fileURLToPath()` 后离线子进程退出 0、stdout 为字符串。两个 WIF 权限断言仍是期望 `0600`、实际 `0666`，不能用它们证明 NTFS ACL。runtime 的 POSIX executable mode 与 SIGTERM/SIGKILL 升级两项在 Windows 跳过。

最终检查命令（同一 Bun `1.4.5`；最终全套实际使用绝对路径 `C:/Users/Admin/.bun/bin/bun.exe test --cwd base-action` 执行）：

```powershell
$env:PATH = "$env:USERPROFILE/.bun/bin;C:/Program Files/Git/bin;" + $env:PATH
bun test --cwd base-action
bun run typecheck
bun run --cwd base-action typecheck
bun run --cwd base-action format:check
bun x --no-install prettier --check MULTI_CLI_ARCHITECTURE.md test/cancel.test.ts
bun test ./base-action/test/claude-initialization.test.ts ./base-action/test/claude-adapter.test.ts ./base-action/test/run-agent.test.ts ./base-action/test/validate-env.test.ts ./base-action/test/install-plugins.test.ts ./base-action/test/run-claude-sdk.test.ts
bun test --cwd base-action --test-name-pattern '^(?!.*(?:escapeConsoleOutput escapes what console writes|writes the identity token file and exports its path|writes a minimal federation profile and selects it)).*$'
bun test ./test/cancel.test.ts
```

最终过滤回归已由主任务完成：独立包排除上述三项既有失败后为 **661 pass / 2 skip / 0 fail**（3351 断言、663 tests / 26 files、exit 0）；根 `test/cancel.test.ts` 为 **11 pass / 8 skip / 0 fail**（38 断言、exit 0）。仅通过命令行过滤，不修改或放宽原断言，不将过滤结果称作完整全绿。本文使用本地 Prettier `3.5.3` 格式化，不改变本步未完成状态。

待收口与不支持声明：

1. 新生命周期内的 Claude 初始化组合已实现离线 seam：只使用隔离配置、显式授权凭据、WIF 与宿主注入插件执行器；不调用旧 helper 写个人 home 或开启全部项目 MCP。认证仅支持显式授权 direct API key/OAuth 或显式 federation，Bedrock/Vertex/Foundry 尚未接入新组合。新 settings 尚无已验证安全子集，全部明确拒绝并声明为 unsupported，旧 settings helper 不变。
   - 初始化输入来源与输出品牌绑定本次 run/context/config/env/signal/executable，callback 不能通过复制旧环境重新包装凭据；不从 callback 环境合并认证字段。
   - WIF 取消与文件释放分离：宿主内部 `deferFileCleanupOnAbort` 停止刷新/请求及迟到写入，但保留 token/profile 供 stream interrupt/close；随后 critical cleanup 调用 `stop()` 完整释放。setup 自身失败/取消仍立即清理，不遗留待 query 使用的文件。
   - 默认产物根 preflight 已观察宿主取消并移除监听；writer 尚未创建时受控抛出 `CANCELLED`，不为记录结果而额外创建目录。每个 native I/O 后检查存活状态，观察迟到拒绝，但不能撤销已发起的 native mkdir。显式 artifactRoot 的预取消仍返回带当前 run 产物的取消 outcome。
2. 生产 `createClaudeBackend()` 的 prepare gate 仍在 SDK/CLI/setup 前拒绝 candidate profile，不能通过注入 fake query 绕过。共享 `prepareClaudeExecution()` 接通固定版本/执行文件检查、固定 SDK 动态加载、诚实 descriptor 和 one-shot execute，再委托 `executeClaude()` 的显式宿主 runtime（受控初始化、插件与 query 两个固定 cwd supervisor）。离线测试调用同一共享 prepare，不证明 registry 资格或完整后代清理。
3. Linux 行为、完整后代清理、宿主策略资格、真实 Claude 登录/schema/MCP/resume 均未补证；不得仅删除 gate 或将 direct-child-only 宣称为 process-tree-qualified。
4. 本轮未调用真实 CLI 或模型（未重试真实 Claude/CodeBuddy 模型调用），未请求真实 GitHub/OIDC/MCP；没有修改个人 CLI/全局 Git 配置，没有 push、发布或远程 runner 操作。真实 CodeBuddy 的沙箱阻塞继续保持暂停。

本次续作补齐的共享 runtime 边界（仍为步骤 3）：

- `executeClaude()` 的 host-only `runtime` 复用现有初始化、执行文件解析和 supervisor，不从 Action 输入或 `backendOptions` 接收回调，不提供 qualification bypass；显式 runtime 与自定义 initializer 互斥，初始化只执行一次。插件 stdout/stderr 丢弃，插件执行与 query 共享冻结的鉴权环境，但 cwd 分别锁定配置目录与已验证的 canonical workspace；合法 cwd 别名不会在 SDK spawn 门禁被误拒绝。
- `buildClaudeRuntimeEnvironment()` 只从已授权的 runtime 环境派生，身份字段使用闭集，保留来源标记；同时固定 Windows home/AppData 与 run-local temp。不能用复制对象或身份字段通道注入 API key、PATH、NODE_OPTIONS。旧 `runClaude()` 不迁移、不改变行为。
- 固定 SDK 的 JS runtime token `node` 仅对 Claude 已解析 Node entry 映射为宿主确认的绝对 Node 路径，实际执行从不搜索 PATH；JS entry 恰好出现一次。SDK 不正确分类的 `.cjs`/大写扩展明确拒绝，不自动回退。非 Claude/native entry 不能借此映射到 `node`。
- 取消先进入共享 cleanup，给 interrupt 有界窗口，再 abort/close、并行 dispose 本次两个直接子进程 scope，最后释放 WIF/配置。修复真实 SDK 取消时 supervisor 抢先 kill 导致 interrupt 失败的竞态；cleanup 总期限独立、有界，关键失败仍阻止暂定成功。SDK 延迟调用 spawn 时还必须通过宿主 signal/cleanup 状态检查，不能在清理后获取新子进程。
- DeepSeek 执行子代理补充 WIF 和插件运行期边界，主任务审读并重验。真实固定 SDK + Node 启动假 CLI 共七种场景：API key 成功、查询取消、插件非零退出、插件等待超时、插件运行中取消、WIF 成功、WIF 查询取消；校验进程 PID 已退出、run 配置和 WIF 文件已删除、issuer 凭据不传子进程。假 issuer 拦截只返回本地 fixture，不请求真实 OIDC；不将这些证据称为真实 CLI/模型、真实 MCP、完整进程树或 runner 资格。插件自身等待超时当前为受控 `ADAPTER_ERROR`，不冒充 runner 总期限的 `TIMEOUT`。

续作最终验证（同一 Windows x64 / Bun `1.4.5` / Node `26.13.0`）：

- 六文件定向组合 `claude-initialization`、`claude-adapter`、`runtime-process`、`runtime-environment`、`run-agent`、`run-claude-sdk` 曾为 **155 pass / 1 skip / 0 fail**（1003 断言）；随后新增 Node token 拒绝、插件超时/取消测试，并纳入最终独立包全套。
- `C:/Users/Admin/.bun/bin/bun.exe test --cwd base-action --only-failures`：**670 pass / 2 skip / 3 fail**（3606 断言、675 tests / 26 files、exit 1）。失败仍仅为本节记录的 Windows console cwd 和两个 POSIX `0600` 断言，未修改或弱化断言。不能称全套全绿。
- 根 `typecheck`、独立包 `typecheck` 和 `format:check` 均 exit 0；本轮七个源码/测试文件编辑器诊断无问题。最终本文 Prettier 检查及 `git diff --check` 均通过。
- 最终迁移后的七场景真实 SDK+假 CLI 测试经过共享 `prepareClaudeExecution()` → `createAgentRunner()` → artifact writer/cleanup；验证当前持久化 result、唯一 `run.finished`、清理结果、直接子进程退出及配置/WIF 释放。`claude-initialization.test.ts` **30 pass / 0 fail**（407 断言、exit 0）。这是固定真实 SDK 与假 CLI 的生产组合代码证据，不是通过 registry gate 的真实生产入口或模型资格。
- 新增 native Claude 绝对 command（native entry 拒绝 SDK 的 `node` token）、清理/取消后迟到 spawn 拒绝、`.cjs`/大写 JS 扩展拒绝及 runtime/initializer 互斥。隔离 fake unkillable child 验证有界 `TERMINATION_FAILED`、critical cleanup、禁止重启和 late exit 释放；不终止无关进程，不证明真实 OS 无法终止进程的行为。
- 最终九文件运行：**276 pass / 2 skip / 2 fail**（1314 断言、exit 1），失败仅为既有 WIF POSIX mode 两项。最终独立包完整回归：**677 pass / 2 skip / 3 fail**（3663 断言、682 tests / 26 files、exit 1），仍为相同三个基线失败。根/独立包 typecheck、独立包 format:check 及 `git diff --check` 通过。未修改失败断言，不宣称全绿。
- 步骤 3 的生命周期实现与离线验收已完成，可进入步骤 4；生产资格门禁、Linux/完整进程树、真实模型/MCP/schema/resume 仍明确未验证或不支持。按用户最新要求，全部实现完成前不再进行实战模型调用。

### 步骤 4：独立 base-action 接入（2026-12-02）

步骤 3 提交为 `0518d32`。新增中立 inputs/outputs、共享环境输入采集及离线 preflight；依赖安装后先规范化输入，仅 legacy 模式执行原 Claude 安装脚本（旧 pin 不变）。保留 `run_claude`、旧四输出映射与 `exec bun` 信号路径。preflight 与实际入口均保留原始凭据/cloud inputs 供冲突检查，不打印或持久化凭据。README 同步输入顺序与 candidate 状态。

- `runAction()` 先规范化/分流；旧路径保留 WIF → auth validation → settings → plugins → prompt → `runClaude()` 顺序及 truthiness 输出语义，catch 不再 `process.exit(1)`，让 finally 停止 WIF。新路径不执行旧初始化，仅接受独立宿主提供的 branded context；生产入口没有该上下文时明确拒绝，不能从 cwd、`GITHUB_WORKSPACE`、`RUNNER_TEMP` 自动授权。全部 registry candidate 继续关闭。
- 新路径异步取消桥接在 runner 启动前注册、结束后注销；只从最终 outcome 发布 `backend/run_status/result_file/events_file/native_execution_file` 及适用 session/structured outputs。结构化 `false/0/null` 保留，schema 校验失败的值不发布；非成功明确 `setFailed()`。不搜索旧 execution 文件，不发布缺失产物。`normalized-v1` 的 `execution_file` 指向当前 result manifest；未实现的新 `legacy-claude` projection 在执行前明确拒绝，不冒充旧数组。
- inline prompt 以内存参数传给 runner，在 writer 独占 run 目录内 `wx` 创建；创建前登记 critical cleanup，覆盖部分写入失败，最终提交前删除，既有文件不覆盖/不删除。Windows 无宿主 private-storage attestation 时拒绝，不以 POSIX mode 证明 NTFS ACL。用户 prompt 文件从不删除，prompt 内容不写入规范化 events/result/config。
- 取消/metadata harness 改为按真实 run step ID 与入口路径定位，避免新增 preflight 后误选脚本；并未弱化 exec 或信号断言。

主任务最终复验（Windows x64、Bun `1.4.5`、Node `26.13.0`，全部离线）：

| 范围                                                                                        | 结果                                                | 限制                                                                                                                                     |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| index/action-inputs/run-agent/prepare-prompt/legacy-inputs/contracts/artifact-writer 七文件 | **290 pass / 0 fail**，1725 断言，exit 0            | 包含真实 `runAction()` → 真实 `createAgentRunner()` → fake backend 成功/失败/超时、当前产物/唯一终态及提交前清理；不是模型或宿主资格证据 |
| 根 metadata + 独立 README                                                                   | **32 pass / 2 filtered / 0 fail**，189 断言，exit 0 | 实际子进程 preflight；两个 Windows SIGINT 既有超时精确过滤，未改失败断言                                                                 |
| `test/cancel.test.ts`                                                                       | **11 pass / 8 skip / 0 fail**，38 断言，exit 0      | 八个 POSIX 流程在 Windows 跳过，不证明 Linux 执行                                                                                        |
| 根/独立包 typecheck、限定全部变更文件 Prettier、diff 空白检查、限定编辑器诊断               | 通过                                                | 本步未重新执行独立包全套；步骤 3 的三个平台基线失败仍保留                                                                                |

metadata 验证进程需要 `C:/Program Files/Git/bin` 与 Bun bin 在当前进程 PATH；第一次未设置 Git Bash PATH 出现四个 `Executable not found: bash`，补齐进程 PATH 后相同测试通过，不修改个人配置。实际验证命令：`bun test --cwd base-action test/index.test.ts test/action-inputs.test.ts test/run-agent.test.ts test/prepare-prompt.test.ts test/legacy-inputs.test.ts test/contracts.test.ts test/artifact-writer.test.ts --only-failures`；`bun test test/action-metadata.test.ts base-action/test/readme.test.ts --test-name-pattern '^(?!.*should let Bun clean up when the step is interrupted).*$'`；`bun test test/cancel.test.ts`。未调用真实模型/GitHub/OIDC/MCP、未触发远程 runner；新路径可执行的生产组合仍为空，离线接线完成不等于资格开放。

### 步骤 5a：Codex 适配器（2026-12-02）

步骤 4 提交为 `03d2d9e`。新增独立 Codex prepare/execution、事件归约及真实固定 SDK + 假 CLI 离线组合，并接入共享 runner 的 backend 选择；不更改旧 `runClaude()` API。

- 固定 `@openai/codex-sdk@0.172.0` / CLI `0.172.0`；只解析明确的 preinstalled native executable，不安装、不升级、不读取 PATH 猜测 CLI。SDK 只从独立 `runtime-sdks/codex` 固定布局加载。
- `runStreamed()` 使用完整替换的过滤环境和 run-local `CODEX_HOME`；context 在 request 之前，映射已验证的 model/sandbox/approval/schema 字段。只接受明确支持的参数，拒绝未知参数、双来源冲突、弱化 sandbox、未验证的 MCP/system prompt/native capture/native controls。resume 因无法跨 run 安全隔离 session store，执行前明确拒绝，不静默创建新 thread。
- 归约 session/text/tool/file/usage，未知事件只产生固定诊断，不记录 reasoning、原生错误或凭据。schema 采用整段 JSON 解析，保留 false/0/null，由 runner 再校验。必须 drain 到 EOF；`turn.completed` 后迟到 SDK 错误仍失败，不从错误字符串猜测 exitCode。
- 目录分配和 cleanup 通过同一 promise 收敛，取消时迟到目录不会泄漏。未停止的流不删除可能仍被 CLI 使用的配置/凭据，critical cleanup 有界报告未验证释放；AbortSignal 和测试中的直接子 PID 退出均不充当生产进程树监管证明。
- 生产选择器已接线，但 `createCodexBackend()` 仍在 SDK 导入/执行前拒绝全部 candidate profile。官方 SDK 无公共 spawn/PID/close/readiness，未验证策略、MCP、resume、Linux 和进程树能力均未开放。

主任务离线验收（Windows x64、Bun `1.4.5`、Node `26.13.0`）：

- `bun test --cwd base-action test/codex-adapter.test.ts test/codex-sdk-composition.test.ts test/run-agent.test.ts --only-failures`：**92 pass / 0 fail，421 断言**。其中 22 个 adapter 用例、6 个 composition 用例；其余为共享 runner 回归。
- 真实固定 SDK + 假 CLI 成功和 terminal 后 exit 3，均经过共享 `prepareCodexExecution()` → 真实 `createAgentRunner()` → 当前 result manifest/cleanup；取消用例验证假 CLI 的 PID 消失且没有 fixture 安全自停标记。Node native entry + cwd 中 extensionless `exec` 是离线假 CLI 技术，不代表真实 Codex executable 或模型调用资格。
- 确定性测试证明不响应取消的 iterator 保留在用目录并报告 critical cleanup error；在途 mkdtemp 取消后不启动 SDK、最终目录删除。独立 composition 测试另行复验 **6 pass / 0 fail，51 断言**。
- 独立包 typecheck、Codex/runner 限定 Prettier、限定编辑器诊断通过。根 typecheck 在并行步骤 6 的入口 harness 重构中发现两项类型错误，未把其算为通过，交由步骤 6 修正并在最终全套复验。

未调用真实模型、GitHub/OIDC 或远程 runner。CodeBuddy、外层入口、报告和最终分发文档改动不纳入本步提交。

### 步骤 5b：CodeBuddy 适配器（2026-12-02）

步骤 5a 提交为 `0906600`。新增独立 CodeBuddy prepare/execution、归约器、fake query fixture，并在共享 runner 中注册明确的 CodeBuddy 选择；不复用 Claude parser，不改旧 API、legacy 文件或安装器。

- 固定 SDK `@tencent-ai/agent-sdk@0.3.308`，CLI `2.188.0`。一次性 query 映射明确的 executable/cwd/model/system append、default permission、空 tools/allowedTools、strictMcpConfig、空 settingSources、persistSession false 和 abortController；后台任务强制关闭。不接受 raw argv/任意 backendOptions，也不使用 SDK 私有字段。
- 首条 assistant/user 携带 session 时保留 session.started，再发内容事件；归约 text/tool/usage/result/is_error/max-turns/缺失终态，未知原生消息为固定诊断，原始异常不泄漏。structured 值按存在性处理，但生产 schema 请求因固定 SDK 未实际传递 outputFormat 而明确拒绝；不以 extraArgs 绕过。resume 因 persistSession false 拒绝，MCP/readiness/native controls/native capture 同样在 query 前拒绝。
- cleanup 注册早于分配；共享 allocation promise 覆盖迟到 mkdtemp。取消后的 pending next 独立观察 late done/reject，确认停止后才能释放目录；late value 或永不响应的流保持未验证，不删除在用配置/凭据，critical cleanup 有界失败。interrupt ACK 不是子进程或进程树退出证据，exitCode 不猜测。
- `createCodeBuddyBackend()` 全部 candidate 仍拒绝；即使将来 registry 验证，`prepareCodeBuddyExecution()` 仍因 ambient env merge、无有界取消和无公开进程监督三个硬缺口拒绝。fake query 只由显式 test backend 直接委托 execution，不存在 Action 输入、环境开关或生产 override。

主任务离线验收（Windows x64、Bun `1.4.5`、Node `26.13.0`）：

- `bun test --cwd base-action test/codebuddy-adapter.test.ts test/run-agent.test.ts --only-failures`：**95 pass / 0 fail，465 断言**（CodeBuddy 31 tests + runner 64 tests）。包含真实 runner 的成功、is_error 失败、超时，验证当前 result/events、唯一 run.finished、session 与清理。生产 prepare 对同一测试请求仍拒绝。
- 确定性 allocation/abort/drain 交错验证 query 未启动、目录最终删除；late done/reject 均释放；不响应取消的流不假报退出/释放。独立包 typecheck、四个 CodeBuddy 文件与 runner 文件 Prettier、diff 空白检查通过。
- 固定真实 SDK + 假 CLI 的协议/环境缺陷证据沿用步骤 1 的离线 qualification fixture；本步适配器组合使用 fake query，未把它算为真实 SDK transport 验证。真实 SDK 在所需隔离控制上的不足是保持生产关闭的原因，不能为了追加成功场景而跳过 capability gate。
- 本轮独立包全套检查（之后 CodeBuddy 又增加了边界用例，非最终冻结结果）：**791 pass / 2 skip / 3 fail，4314 断言**；三个失败与步骤 0/3 的 Windows log URL cwd 和两个 POSIX mode 基线一致，未弱化断言，最终步骤 8 再复验。

未运行真实模型、GitHub/OIDC 或远程 runner。外层入口、报告及 README 改动留待各自步骤独立验收提交。

### 步骤 6：实际外层 agent mode 本地集成（2026-12-02）

步骤 5b 提交为 `5ea0e83`。根 metadata 对齐中立 inputs/outputs；外层保留 GitHub 身份、actor/bot/write 授权、fork 判断、可信配置恢复和 Git/session 保护，显式 agent 分支调用 `executeAgentContract()` → 真实共享 runner，不重复执行旧 Claude 安装、WIF/settings/plugins。默认输入仍走 legacy Claude，保留旧输出、异常和固定 execution 数组；未知 backend 在任何 token/API/prepare/install 之前明确 `INVALID_INPUT`，不静默回退。

- 宿主上下文仅由调用方显式注入的 branded 对象提供；不能从 cwd、`GITHUB_WORKSPACE`、`RUNNER_TEMP`、配置文件或模型登录推导授权。资格覆盖必须同时有显式 fake backend/runner。生产无 host，18 个平台/backend/profile 组合仍 candidate、`realControlVerified: false`，因此本步是离线编排接线，不是生产开放。
- prepare 返回中立 prompt/MCP 意图，agent 请求不写旧固定 prompt 文件；未映射 MCP、tag 契约、不可信 checkout 或无法表达的 native deny 规则在模型前明确拒绝。没有静默丢弃 MCP 或弱化命令限制。因 MCP 被拒绝，外层不预分配 run buffer，也不宣称新 backend 评论生产链路已通。
- 可注销异步取消桥覆盖 setup/prepare/runner；token 获取前和各异步边界检查取消。失败/取消/超时输出必须是非成功。注入 runner 若取消后仍返回 success 则拒绝发布，不重写已提交 manifest；真实 runner 自己将取消终态持久化为 cancelled。私有 fork 持有新增模型凭据时仍经过 actor/write 授权；静态云凭据也防守识别，不输出值。CodeBuddy 名称识别不等于真实凭据读取已验证。
- 规范化报告 reader 和 `update-comment-link` 的 outcome 分支作为本步编译依赖一并提交。只读当前 runId/backend/marker/manifest/events，校验真实目录（包含 symlink/junction 边界），不把 manifest 当 `Turn[]`；未知费用不填零。usage 重复 turn 快照只替换当前贡献，不丢此前回合或独立 delta；无 turnId 且新回合完全不产生活动时无法确定边界，保留明确限制。agent 模式目前没有 commentId，tag 契约又关闭，所以 normalized tracking comment 接线当前不可达，仅组件 mock 验证；step summary 是实际入口可达消费端。
- 独立 `always()` token 撤销与 SSH 清理配置保留；本地 metadata 不能证明真实 GitHub runner 的 always 保证。prepare 已写入的 Git 认证配置不由后置 session 快照回滚，沿用 legacy 生命周期，不把它算作新增的凭据清理证明。

harness 隔离与事故记录：早期进程内入口 harness 曾错误使用主仓库 cwd，配置恢复影响了 tracked 配置、主仓库 Git 与测试全局 insteadOf。已按原始证据恢复受影响 tracked 文件、origin 与 remote ref，移除新增本地身份/exclude；仅用户明确授权的测试全局规则被移除。该危险 harness 已替换，不再使用。最终每个场景都在独立子进程和临时 Git checkout 中运行，显式隔离 HOME/USERPROFILE/GIT 配置，14 个关键文件、主仓库 `.git/config` 和用户 `.gitconfig` 前后哈希不变；fetch/http/https 只允许一个 loopback GitHub 替身 origin，未知请求失败。未删除项目 `.codebuddy`。

主任务复验（Windows x64 / Bun `1.4.5` / Node `26.13.0`，全部离线）：

- `bun test test/agent-entrypoint.test.ts test/modes/agent.test.ts test/create-prompt.test.ts test/github-context.test.ts test/agent-mode-moderation.test.ts test/normalized-report.test.ts test/update-comment-link.test.ts --only-failures`：**196 pass / 0 fail，672 断言**。覆盖三 backend ID fake backend + 真实 runner、成功/失败/取消/超时、当前产物/唯一终态、无 host/资格/profile/tag/MCP/untrusted 拒绝、未知 backend、权限及 fork 凭据边界；不代表三个真实 SDK 均经过外层入口。
- `bun test test/action-metadata.test.ts base-action/test/readme.test.ts --test-name-pattern '^(?!.*should let Bun clean up when the step is interrupted).*$' --only-failures`：**32 pass / 2 filtered / 0 fail，189 断言**。两个精确过滤项仍是既有 Windows SIGINT 超时，不改失败断言。`bun test test/cancel.test.ts --only-failures`：**11 pass / 8 skip / 0 fail，38 断言**，八项为 POSIX 限制。
- 根/独立包 typecheck、根/独立包完整 Prettier、限定编辑器诊断通过；workflow hardening：**17 jobs 通过**（使用工作区局部 PyYAML）。本步改动经限定暂存和 `git diff --check` 后本地提交，报告/inline/tag 其余实现留步骤 7，README 和独立分发证据留步骤 8。

本阶段真实模型、本地已登录 CLI 实战、真实 GitHub/OIDC、远程 runner 均按用户最新约束暂缓；本地 MCP 协议和评论替身组件验证在步骤 7 另记，不冒充外层生产能力。

### 步骤 7：报告、评论后处理与 tag 策略（2026-12-02）

步骤 6 提交为 `32b2039`。本步扩展 `format-turns` 的规范化 manifest 分流、inline buffer/MCP 写入/消费端、显式分类策略和 tag policy intent；步骤 6 已包含严格 normalized reader 与 comment outcome 依赖，不重复改变旧 Claude reader。

- normalized manifest 必须经当前 run 的严格 reader 校验，状态/耗时来自 finalized outcome；未知 usage/cost 不补零。复用 sanitizer，保留 legacy Claude 数组分支，不自动重复发布 `finalText`。归一化 tracking comment 仅组件 mock 测试可达，外层当前 agent 模式无 commentId，不能称生产 tracking comment 已通。
- buffer 文件固定为调用方显式 run 目录下的 `inline-comments.jsonl`；同一路径传到 MCP producer 与 consumer。非 legacy 策略缺路径明确拒绝，不回退 `/tmp`；legacy 默认分类/路径兼容。去重/确认删除同时考虑 path/line/startLine/side/commit_id/body，省略 side 规范化 RIGHT，LEFT/RIGHT 或不同 commit 不互相吞掉；仅在确认调用补 commit_id 时可能保留未钉住条目，这是防止误删的明确选择。畸形行/发布失败保留供诊断，不静默清空。
- 新 backend 的默认候选后处理为 `buffered-unclassified`，不隐式消耗 Anthropic 额度；`anthropic-classify` 必须显式选择并从原 action input 获得凭据，ambient 环境 key 不等于授权。外层仍因 MCP 未映射而拒绝相关请求，不预分配假 buffer、不在失败/取消后搜索旧 buffer；本步交付可供未来 verified composition 使用的模块及离线组件证据。
- tag mode 描述中立 workspace-only/命令 deny/Git wrapper/签名/MCP/tracking 意图；Codex/CodeBuddy 即使调用方声称 candidate 已启用，也因无等价能力明确拒绝，且在创建评论/分支等副作用之前拒绝。旧 Claude Git wrapper 与签名参数保持兼容。新 Claude agent 契约的 tag 同样由外层拒绝；不把 legacy Claude 放行等同于新契约资格，也不拿弱 sandbox 替代命令 deny。真实逐 backend tag 提交/签名/不可信 PR 实战仍未开放。

主任务离线复验（Windows x64 / Bun `1.4.5` / Node `26.13.0`）：

- `bun test test/normalized-report.test.ts test/update-comment-link.test.ts test/github-inline-comment-server.test.ts test/inline-comment-policies.test.ts test/inline-comment-buffer.test.ts test/modes/tag-policy.test.ts test/modes/tag.test.ts test/install-mcp-server.test.ts test/format-turns.test.ts test/post-buffered-inline-comments.test.ts test/agent-report-integration.test.ts --only-failures`：**204 pass / 0 fail，525 断言**；根 typecheck、全部本步文件 Prettier、`git diff --check` 通过。
- 新增真实 MCP SDK `Client` + `InMemoryTransport.createLinkedPair()` → 生产 `createInlineCommentServer()`：listTools → callTool → 本 run buffer → 生产 consumer → 真实 loopback HTTP REST 替身；三项用例覆盖 schema 拒绝、正文脱敏、精确请求序列、发布一次与重放零请求，client/server/listener 均关闭。未知 HTTP 路径失败，非允许 origin 直接拒绝。不是 stdio 子进程、真实 GitHub/MCP 部署、真实 CLI 或模型调用；tracking link 属另一个组件，不在 inline 工具中虚构。
- `bun test test/github-inline-comment-server.test.ts test/agent-report-integration.test.ts --only-failures` 单独复验：**29 pass / 0 fail，131 断言**。三 backend ID fake backend → 真实 runner → 当前 report → mock tracking comment 与 inline consumer 的十项集成测试均通过，不冒充各 SDK 外层实战。

未连接真实 GitHub、模型或 OIDC，未触发远程 runner；全套适用测试/独立分发镜像/README 和剩余平台限制在步骤 8 收口。

### 步骤 8：独立分发、门禁与文档收口（2026-12-02）

步骤 7 提交为 `1d2f123`。更新根 README、独立 README 与独立 `CLAUDE.md`：candidate 输入、固定 SDK/CLI/preinstalled 入口、安装布局、凭据/策略边界、schema/resume/MCP/取消限制、实际可复制离线 harness 命令、分发检查方法。workflow 示例只是配置说明，不是 GitHub runner 运行证据；原 `claude_args`、固定旧 execution 文件和独立发布职责保留。

**独立分发证据**：仅复制 `base-action`（排除全部 node_modules）到工作区 gitignored 的 `node_modules/.distribution-mirror-final.1ynwnd`，依次在 base/codex/codebuddy 三 manifest 下执行 `bun install --offline --frozen-lockfile --ignore-scripts --omit optional --backend copyfile`；分别安装 112/2/95 packages，三次 exit 0。复制前依赖目录计数为零；lock 源前/后/镜像一致。Claude/Codex optional 平台 CLI 均未安装；CodeBuddy 上游包自身包含 CLI，未谎称可被 optional 标志剥除。

- 镜像内 typecheck exit 0；legacy preflight exit 0，agent preflight exit 1 为预期拒绝；三个 SDK 解析均在镜像内，没有向上逃逸到主仓库。七个测试文件逐进程 **164 pass / 0 fail / 0 skip**（index 17、runner 64、README 3、registry 21、Codex adapter 22、Codex composition 6、CodeBuddy 31）。
- 主任务复核四份锁（含根镜像）逐字节哈希一致；比较镜像与当前独立包源码/测试/metadata/config/lock 共 **82 文件，0 不一致**（不含后续文档更新），镜像 typecheck 再次 exit 0。主工作区与独立镜像相同七文件各自再次复验，均 **164 pass / 0 fail，993 断言**。
- 根独立 manifest/lock 镜像 `node_modules/.root-dist-mirror-final.pKy8Ya` 仅复制 package/lock/bunfig；同样 offline/frozen/ignore-scripts/omit optional 安装 **154 packages，exit 0**，根 lock 前后与镜像一致、Claude SDK pin/入口在镜像内。不是根源码全套镜像运行证明。
- 镜像命令与逐项证据原始日志：`C:/Users/Admin/AppData/Local/Temp/step8-final-mirror-evidence.log`，脚本 `verify-step8-mirror-final.sh`。其末尾脚本自有隔离 HOME 目录清理被 safe-delete 的 embedded-drive-prefix 校验拒绝；没有重试删除或更换命令绕过。测试自有临时资源已清理，保留的只是脚本隔离 home/cache/tmp；镜像按需保留在 gitignored node_modules。该拒绝不是测试通过或完整清理成功，未触及个人配置。

**最终本地验证**（Windows x64 / Bun `1.4.5` / Node `26.13.0`）：

| 范围                                                                                                               | 实际结果                                                                | 解释                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 独立包 `bun test --cwd base-action`                                                                                | **792 pass / 2 skip / 3 fail，4317 断言，797 tests / 31 files，exit 1** | 三项仍是既有 Windows console URL pathname cwd 与两个 POSIX mode 断言；两 skip 为 executable access 与 resistant direct-child；未弱化测试，不能称全绿 |
| 固定真实 SDK + 假 CLI `bun test ./base-action/test/sdk-qualification.ts --only-failures`                           | **24 pass / 0 fail，161 断言**                                          | 协议/env/cwd/schema 参数/取消等离线传输，不是实际模型或资格                                                                                          |
| README 公开外层命令 `bun test test/agent-entrypoint.test.ts test/agent-report-integration.test.ts --only-failures` | **50 pass / 0 fail，295 断言**                                          | 隔离实际入口 + fake backend/真实 runner；报告评论组件模拟                                                                                            |
| 步骤 6 七文件 / 步骤 7 十一文件                                                                                    | **196 pass / 0 fail，672 断言** / **204 pass / 0 fail，525 断言**       | 集合有重叠，不相加冒充总数；MCP 协议/loopback 三例包含在步骤 7                                                                                       |
| metadata + 独立 README / cancellation                                                                              | **32 pass / 2 filtered / 0 fail** / **11 pass / 8 skip / 0 fail**       | 仅精确过滤 Windows SIGINT 两项；POSIX skip 不当 Linux 通过                                                                                           |
| 根与独立包 typecheck、两包完整 Prettier、限定编辑器诊断、diff 空白检查                                             | 通过                                                                    | 无真实模型/runner请求；最终文档提交前再检查                                                                                                          |
| workflow hardening                                                                                                 | **17 jobs 通过**                                                        | 工作区局部 PyYAML，不触发 workflow                                                                                                                   |

独立包精确排除上述三个既有失败后的适用全套命令：`bun test --cwd base-action --test-name-pattern '^(?!.*(?:escapeConsoleOutput escapes what console writes|writes the identity token file and exports its path|writes a minimal federation profile and selects it)).*$' --only-failures`，结果 **792 pass / 2 skip / 0 fail，4306 断言，794 tests / 31 files，exit 0**；测试源/失败断言不变，过滤结果不替代未过滤的失败记录。插件/WIF 日志来自 mock/假 CLI，不是真实远程安装或 OIDC。

根 `bun test ./test` 全套单进程尝试未完成，Windows SIGINT 超时后出现多个 POSIX/Git wrapper/link 失败，最终在直接启动 `.sh` 用例期间退出，没有可信完整汇总；不把进程 exit 当作全套已运行。随后以逐文件子进程运行 `test/**/*.test.ts`（含 modes），两轮均为 **66 文件，55 文件 exit 0 / 11 文件 exit 1；1304 pass / 171 fail / 8 skip，1483 tests**，逐文件 exit 一致。仅排除 `agent-entrypoint`，该文件由主任务另行验证 40 项通过；它与 report integration 的 50 项集合不能再整体加到根总数。原始逐文件结果为 `node_modules/.val-results2.tsv`、汇总 `.val-summary-worktree2.txt`、日志 `.val-logs2/`；通过文件包括报告、inline MCP、agent/tag policy、权限、配置恢复及清理等。

| 根测试失败文件                    | fail 数 | 实际观察与证明边界                                                                                          |
| --------------------------------- | ------: | ----------------------------------------------------------------------------------------------------------- |
| `action-metadata`                 |       2 | Windows 下 Bash 子进程 SIGINT 清理断言超时；其余 29 项通过，最终 metadata/README 精确过滤两项后 32 pass     |
| `config-branch` / `fetch-depth`   |   7 / 1 | POSIX `/tmp` 与 Windows 路径组合形成错误的本地 `file://` URL                                                |
| `config-paths` / `tool-config`    | 13 / 43 | `mkdir '.'` 的 EEXIST、路径分隔符及链接断言                                                                 |
| `git-config` / `image-downloader` |  2 / 17 | 路径分隔符与 POSIX `/tmp` 期望不一致                                                                        |
| `git-wrappers`                    |      75 | Windows 直接 spawn `.sh` 返回 null，不等于 wrapper 在 Linux 上失败或通过                                    |
| `session-guard` / `ssh-signing`   |   8 / 2 | POSIX mode、路径与控制文件断言；更换 temp 根后 session-guard 仍有 7 fail，不冒充完整隔离成功                |
| `exec-git`                        |       1 | `kill() failed: ESRCH`；同一 HEAD 副本通过，属于观测到的进程时序/环境波动，未证明固定基线或排除所有回归可能 |

11 个失败文件另在当前 HEAD `1d2f123` 的干净 archive 副本对照：10 个仍 exit 1，`exec-git` exit 0（`.val-results-head.tsv` / `.val-logs-head/`）。这是当前提交隔离目录复现，不是原始 `4411a9e` 全部失败的逐项基线证明；主任务另确认 branch/config-paths/tool-config/session-guard 的相关实现和 exec-git 测试与原始版本字节一致。保留全部未过滤失败，不能声称根全套全绿。

**测试副作用与恢复**：早期逐文件验证的 temp 位于主仓库 node_modules 下，`session-guard` 的“outside a repository”用例实际仍会向上发现主仓库 `.git`，从而新增本地 `core.fsmonitor=false` 和 `core.hooksPath=/dev/null`。个人 `~/.gitconfig` 前后哈希未变；三项 `filemode/symlinks/ignorecase` 原本存在，不能误删。主任务只读重建并精确匹配测试前配置 SHA-256 后，仅撤销上述新增两项；恢复后的 `.git/config` 已与测试前哈希完全一致，提交钩子不再被禁用。恢复后重新运行 README 公开的外层 50 项测试全部通过，仓库配置哈希仍与基线一致，个人配置仍未变。第二轮改用仓库外 temp 后没有继续改写 `.git/config`。硬编码 `/tmp` 的旧测试还可能在 `C:/tmp` 创建测试资源，未擅自清理仓库外目录；这属于已记录的隔离限制，不是完整无副作用声明。外层新 harness 的保护文件/配置哈希断言只证明该新 harness，不替代旧全套测试的隔离问题。

**步骤 8 验收补证：原始基线、PID 根因与适用全套（2026-12-02）**

`e3bf159` 收口后，复核指出上述 `exec-git` 原因未定，故重新打开步骤 8，不再以任务状态作为完成证据。前文 1304/171/8 和“未定”保留为当时实录，以下结果取代其未定结论；不改写历史日志，也不宣称未过滤全套全绿。

1. **原始版本受控复现**：将 `4411a9e` 与 `e3bf159` 的完整导入源码分别归档，在相同 Bun、Git、依赖布局、私有 HOME/global/system Git 配置及仓库外 temp 中交替运行。两版旧测试与 `branch.ts` 字节一致；只通过 preload 把危险 `process.kill(pid)` 改成不终止进程的 `process.kill(pid, 0)`，两版各四轮均 **2 pass / 1 fail**，失败均为第 57 行 `ESRCH`，`execGit` 本身约 0.37–0.40 秒返回。该控制改变了清理信号，不是原始未修改测试的全绿证据；首轮缺少归档 `base-action/src/retry` 的模块加载错误已作废。有效日志：`node_modules/exec-git-controlled-y1v4wqgz/`。
2. **Windows 根因实证**：独立 deepseek 探针显示同一 hook 后代 `$! = 1758`、`ps PID = 1758`、`WINPID = 102132`；Windows 仅在 102132 下看到 `sleep.exe`，1758 的 signal 0 报 ESRCH。另一原生 Node 自报 `process.pid = 90372` 而 shell `$! = 988`。即 MSYS PID 不能交给原生 `process.kill`；旧夹具既可能报错，也可能碰撞无关 Windows 进程，不能继续运行这种清理。探针还证实 MSYS sleep 在 `execGit` 返回后存活；非 detached 原生孙进程消失也能在无 Git/Bun 的 sh/Node 控制下复现，不能归咎于生产 runner。旧 HEAD 某次通过因未记录 PID，确切原因不可追溯，不再用其作为正确性证据。探针资料：`node_modules/.cache/pid-probe/`。
3. **只修测试夹具，不改生产实现**：`test/exec-git.test.ts` 用 Node launcher 启动 detached 的有限寿命子进程，通过 `ChildProcess.pid` 记录自有 native PID；仍继承 stdout/stderr，先断言子进程存活及 `execGit < 10s`，再在 finally 清理该子进程；异常路径也尝试读取该 run 的 PID。没有跳过用例、吞掉存活断言或放宽 10 秒门槛。将同一修正版测试用于原始/当前实现，各四轮均 **3 pass / 0 fail，6 断言**。负控仅在隔离副本把 `spawnSync` 输出改为 pipe，第三例约 20.45 秒后失败，证明仍可发现原来的 pipe-drain 阻塞；负控的另两例也因日志去向改变失败，不计为正常失败。日志：`node_modules/exec-git-fixed-controls-q2r0nke5/`。独立只读审查确认断言强度，并据其建议补齐 finally 的失败路径清理。
4. **其余失败逐项原始对照**：对 `4411a9e` 与 `e3bf159` 的 action-metadata、config-branch、config-paths、fetch-depth、git-config、git-wrappers、image-downloader、session-guard、ssh-signing、tool-config 在同一隔离环境逐文件运行，**169 个失败的名称逐项一致**；session-guard 为 7 fail，较早的第八项因 temp 位于主仓库而产生，不再复现。最终适用扫描发现 restore-config 的两项 symlink 断言受当前隔离配置影响，随后也以原始/当前对照证实均 **20 pass / 2 fail**、失败名称一致。故最终明确的平台排除集合为 **171 例**，不是把 `exec-git` 未定项并入过滤。对照日志：`node_modules/step8-original-failures-32xl7h1j/`、`step8-original-failures-8eu9r47q/`。两归档使用同一已安装依赖以隔离源码差异，未重新安装原始 lock，不能外推所有历史依赖组合。
5. **完整根适用门禁**：当前冻结源码加修正版 exec-git，逐文件运行全部 **67 个 `test/**/\*.test.ts` 文件，1344 pass / 0 fail / 8 skip / 171 filtered**；全部文件 exit 0，包括实际入口 40 例与修复后 exec-git 3 例。过滤以原始/当前一致的失败用例清单生成，逐文件核对过滤数量，不跳过整个失败文件；Bun 匹配实际测试名称的语义经验证，早期误用完整 describe 路径导致未正确过滤的运行不作为通过证据。精确清单与结果：`node_modules/step8-applicable-root-ihmbkes7/exact-exclusions.json`、`summary.json`及各文件日志（包含最终 finally 修复）；执行脚本`node_modules/.step8-applicable-root.py`。仓库/个人 Git 配置哈希前后不变。该结果证明本地 Windows 的适用离线门禁没有未解决失败，171 项明确的平台排除与 Linux/真实服务验证仍未通过。
6. **独立包门禁复验**：精确排除前文三个已记录 Windows 失败后，仍为 **792 pass / 0 fail / 2 skip，4306 断言**；两包完整 typecheck 通过。最终格式、hardening、diff、提交及配置保护结果在补证提交前核验，不改变任何资格门禁。

**能力证据矩阵（离线，不改变 registry）**：

| OS / backend / mode / profile                       | 已有证据                                                                           | 未开放/未证明                                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Windows / Claude / 独立新契约 / 三 profile          | adapter/runner 归约；真实固定 SDK + 假 CLI，包括受监管直接子进程/WIF/插件取消      | 真实 CLI/模型策略、完整进程树、ACL、持久 runner；全部 candidate                              |
| Windows / Codex / 独立新契约 / 三 profile           | adapter/runner、真实固定 SDK + 假 CLI 成功/失败/取消与 drain                       | 真实模型/MCP/resume/进程监管；全部 candidate                                                 |
| Windows / CodeBuddy / 独立新契约 / 三 profile       | fake query + 真实 runner；固定 SDK 假 CLI 协议及明确缺口                           | ambient env merge/有界取消/公开进程监督、schema/resume/MCP；全部 candidate 且 prepare 硬拒绝 |
| Windows / 三 backend ID / 外层 agent / 三 profile   | 显式 trusted-host fixture + fake backend + 真实入口/runner、权限/取消/产物/summary | 各真实 SDK 外层实战、MCP可信映射、tracking comment生产可达性；生产无 host 拒绝               |
| Windows / 新契约 tag / 三 backend / workspace-write | 中立策略意图与模型前拒绝回归；legacy Claude wrapper/signing 参数兼容测试           | 新 backend tag Git/签名/不可信 PR 等价控制，不降级开放                                       |
| Linux / 三 backend / 各模式 / 三 profile            | 可移植纯契约测试代码存在                                                           | 本机未运行 Linux，所有真实能力未验证；远程 runner 暂缓                                       |

三个 backend × 两 OS × 三 profile 共 **18** 条 registry 仍 `candidate / verified:false / realControlVerified:false`。legacy Claude 是兼容路径，不计作新契约资格。计划中的真实模型、本地登录 CLI 实战、GitHub/OIDC/远程 runner/持久宿主阶段 W 继续暂缓；当前交付不包含推送、发布、远程触发或个人 CLI/全局 Git 配置变更。

本地提交映射（步骤 8 自身提交 ID 由最终交付报告给出，不为回填自身 ID 追加提交）：

| 步骤   | 本地提交     | 范围                                           |
| ------ | ------------ | ---------------------------------------------- |
| 0      | `a8b3a73`    | 兼容基线、环境与架构记录                       |
| 1      | `5b6c0ed`    | 固定 SDK/runtime 布局与离线资格证据            |
| 2      | `c089d36`    | 公共契约、规范化输入和产物                     |
| 3      | `0518d32`    | 生命周期、取消清理与 Claude runtime            |
| 4      | `03d2d9e`    | 独立 base-action 接入                          |
| 5a     | `0906600`    | Codex adapter 与离线组合                       |
| 5b     | `5ea0e83`    | CodeBuddy adapter 与有界离线生命周期           |
| 6      | `32b2039`    | 外层 agent 接线、权限取消与报告依赖            |
| 7      | `1d2f123`    | 报告消费者、MCP/inline buffer 与 tag 策略      |
| 8      | `e3bf159`    | 独立分发复核、README、证据矩阵及平台限制       |
| 8 补证 | 本节所在提交 | exec-git 原生 PID 夹具、原始基线及完整适用门禁 |

### 步骤 8 后迁移：统一 SDK 依赖与固定 reusable workflow（2026-12-02）

以下只记录步骤 8 之后的实现迁移，不重写上面的历史证据，也不把任何 candidate 提升为 verified。上面步骤 1 的 `runtime-sdks/<backend>` 描述是当时实录，已被本节取代；其余历史日志、失败记录和平台限制保持不变。

- **统一依赖布局（历史实现提交，不是当前调用 pin）**：`edc78de` 在根 action 与独立 `base-action` 的 `package.json` 和各自 lock 中同时固定三个 SDK：`@anthropic-ai/claude-agent-sdk@0.3.333`、`@openai/codex-sdk@0.172.0`、`@tencent-ai/agent-sdk@0.3.308`。`fac100f` 删除 `runtime-sdks/*` 的独立 manifest/lock，准备与资格工具改用这一份清单。两个分发根各自安装、各自持有 `node_modules`；没有按 backend 的第二套安装目录。
- **安装内容**：一次安装同时准备三个 SDK 库代码，不是按 backend 选择安装。Claude 的 optional 平台包自带 CLI，但被 `--omit optional` 省略；Codex SDK 依赖 `@openai/codex` 启动器包，其平台二进制属于 optional 包且未安装；CodeBuddy 的完整上游包自带 CLI，`--omit optional` 不能剥离，也没有在准备步骤中裁掉。安装三个 SDK 库不等于三个 CLI 都可用于执行：Codex/CodeBuddy 仍要求显式 preinstalled 可执行文件并核对 pin。
- **动态加载不等于选择安装**：`0bcb35b` 让 `resolveSdkModule()` 只从拥有该 SDK 的分发包根读取 `<packageRoot>/node_modules/<sdkPackage>`。外层 action 传入 `DISTRIBUTION_PACKAGE_ROOT`，直接使用独立 `base-action` 时默认本包根。禁止向上查找父目录、`PATH`、同级副本；只接受宿主显式传入的绝对分发根，缺失、包名不符、版本非 pin 或入口越界都失败；`363ae8d` 进一步要求链接的 realpath 仍位于该分发 `node_modules` 内，manifest 和声明入口必须落在 canonical package 内，realpath 失败或逃逸直接失败，不退回词法路径。导入只发生在所选 backend 执行时，不安装、不升级、不准备 runtime。
- **准备命令兼容**：`bun run base-action/scripts/prepare-sdk.ts <claude|codex|codebuddy>` 仍接受单个 backend 参数，但该参数只做校验，不限制安装范围；每次调用都执行一次冻结 lock、禁止生命周期脚本、忽略 optional 的安装，并同时准备三个 pin。子环境仍只保留系统/代理/证书白名单。`src/` 仍不导入该脚本，执行路径仍不调用它。
- **固定 reusable workflow**：`4a035f3` 新增 `.github/workflows/agent-run.yml`（唯一触发器为 `workflow_call`）和 `test/reusable-workflow.test.ts`；当前工作区另提供可复制的 `examples/agent-run.yml`。选择顺序为：显式 `agent_backend` 输入优先；否则 `repository-default` 读取调用方传入的 `repository_default_backend`（通常为仓库变量 `AGENT_BACKEND`）；仍为空则 `claude`。只读取所选 backend 的模型、路径和版本，其他 backend 的值不会进入本次运行，也不会让本次运行失败；`*_CLI_PATH` 必须是 runner 上的绝对路径，且含 NUL、CR 或 LF 时直接失败，避免路径值注入额外的 step output 行；Claude 的 `CLAUDE_CLI_VERSION` 不受支持，非空值直接失败并提示改用 `CLAUDE_CLI_PATH`。选择器还按与 hardening 相同的规则强制 `claude_model` 支持 auto 模式：4.6 及以上版本或 `opus`/`sonnet`/`default` 别名可用，更旧版本（如 `claude-sonnet-4-5`）、裸 `haiku` 别名和非 Claude 标识均拒绝；codex/codebuddy 的模型不套用该限制。
- **调用方与权限**：示例只申请 `contents: read` 与 `pull-requests: read`，不推送；被调用 job 保持 `ubuntu-24.04-firewall`，并在 checkout/action 前重新检查 actor 与 fork 状态。适用的网络白名单是调用方仓库自己的 `.github/egress-firewall.yaml`，不是本仓库的副本，需覆盖 `api.github.com`、`api.anthropic.com`、`registry.npmjs.org`、`downloads.claude.ai` 等实际依赖。私有 fork 还必须允许调用方仓库访问其 Actions。secrets 逐个显式映射 `anthropic_api_key`、`claude_code_oauth_token`、`github_token`，没有整体透传，也没有已批准的 Codex/CodeBuddy 凭据接口。
- **两个独立 pin**：示例文件的 reusable workflow 引用为 `cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@99ac2dcf6f796b11bc385bf03e9237b5c449953c`（本地提交，含 selector 边界修复），workflow 内 action step 的引用为 `cityofstars-UniApp/claude-code-action@363ae8d68a3d4de212919f730da974e4510fc84f`（本地提交，含 SDK/symlink realpath 边界修复）。两者是独立固定引用；workflow 不能引用添加它自身的提交，因此不能写成同一个 SHA，也不能改成 branch。这两个提交都只在本地、尚未 push：GitHub 当前无法解析它们，可达性未测试，也未发布；在 push 并确认调用方仓库可访问该 fork 之前，不要声称示例可直接运行。替换时只能换成包含所调用文件的已审查提交，并保持 action step 的独立 pin。
- **hardening**：脚本现在识别上游 action（`anthropics/claude-code-action`、其 `/base-action`、`anthropics/claude-code-base-action`）、本 fork 的 action（`cityofstars-UniApp/claude-code-action` 及 `/base-action`）、声明 `claude_args` 的本地 action，以及 federation 标记。本地 composite action 会被递归跟进到 `runs.steps`，藏在 wrapper 后的 Claude step 在真实执行处检查；本地 action 路径越界、缺少 action 文件或本地 action 调用环均 fail-closed。job 级 reusable 调用会被跟进：仅接受 `./.github/workflows/<file>` 或 fork 的 `cityofstars-UniApp/claude-code-action/.github/workflows/<file>@<40 位 commit>`；fork 引用必须从本仓库本地 Git 对象按该精确提交读取，不能读工作区副本，branch、tag 或缺失对象均 fail-closed，并以 `GIT_NO_LAZY_FETCH=1`、`GIT_TERMINAL_PROMPT=0` 禁止 partial clone 懒取。pinned workflow 内引用的本地 action 也按同一 revision 读取（历史 nested 同 revision），工作区同名文件不能替代。因此不能声称任意远程 `main` 会按本工作区内容通过；只有本地存在且被精确 pin 的提交可离线核验。调用方 job 不得设置 `runs-on`，未知远端、越界路径、非 YAML、缺失文件或调用环均 fail-closed。每个 step 必须使用字面量 `agent_backend`；动态或未知值拒绝。Claude step 仍需 auto 模式；codex/codebuddy step 不得收到 Claude 专用 `with:` 输入或 `ANTHROPIC_*`/`CLAUDE_*` 环境变量。
- **YAML 解析回退**：hardening 依次使用 PyYAML、`yq`、最后才用本地 `bun -e` 调用 `Bun.YAML.parse`。Bun 回退只读取传入的标准输入文本，不复制文件、不访问网络；三者都不可用时明确失败并给出准备指令，不跳过检查。不应改用需要网络的解析器或把 workflow 文件复制到别处来绕过。
- **现有 workflow 不切换**：仓库自己的 `claude.yml` 与 `claude-review.yml` 仍调用上游 `anthropics/claude-code-action`，本迁移只新增 reusable workflow 和调用方示例。`codex`/`codebuddy` 仍在候选契约处被拒绝，生产入口仍无 trusted host，不能据此宣称已生产可用。
- **证据边界**：以上迁移只涉及依赖布局、动态解析、准备命令、固定 reusable workflow 和 hardening 规则；没有运行真实模型、真实 CLI、GitHub/OIDC、远程 runner 或网络。第 18 节上面的 candidate 结论、失败记录和 171 项平台排除继续有效。

#### 本次迁移的最终离线验收

- 当前工作树根包 69 个测试文件逐文件独立进程运行：**1453 pass / 0 fail / 8 skip / 171 filtered**。原有 67 文件为 1349 pass；新增 workflow/selector/hardening 两文件为 104 pass。沿用步骤 8 的逐项排除清单，没有扩大排除。
- 独立包适用测试：**824 pass / 0 fail / 2 skip**，仅排除此前确认的三个 Windows 环境用例；真实固定 SDK + 假 CLI 的显式资格套件另计 **24 pass / 0 fail**。
- 根与 base-action 的 `typecheck`、`format:check` 均通过；hardening 实际检查 **18 jobs** 通过。完整逐文件结果与配置保护检查为 `node_modules/verify-final-zcflv5n9/summary.json`（`allChecksPassed: true`）。
- 两份没有 `node_modules` 的独立分发副本，分别以 `--offline --production --frozen-lockfile --ignore-scripts --omit optional` 从本地缓存安装成功；根副本安装 170 包，独立 base-action 副本安装 110 包。三个真实 SDK 均可从各自副本导入，解析入口不指向原仓库依赖；缺失 SDK 拒绝且不向上回退。证据为 `node_modules/.acceptance-final/acceptance-summary.json`（`ok: true`）。这是冷目录/热缓存验证，不是冷网络下载验证。实际 Bun 为 **1.4.5**；Action 固定的 1.4.4 在本机不可用，未实测其安装兼容性。
- 首轮综合验收失败暴露了入口夹具的 Git discovery 隔离缺口：当 TEMP 位于本工作树内，无 checkout 的 scenario 会向上发现父仓库并修改其 `.git/config`。已精准恢复原配置；`3e45850` 给 worker/helper 设置 scenario 根的 `GIT_CEILING_DIRECTORIES`，并增加工作区内临时目录与临时父仓库两个回归。修复后入口测试 **43 pass**，最终综合验收前后仓库配置与个人配置 hash 均未变化。失败首轮不作为通过证据。
- 本次没有修改生产 `configureGitAuth` 的非仓库容错行为；真实宿主仍必须提供有效 checkout，不能据测试隔离修复宣称生产端新增了 Git discovery 约束。18 个支持矩阵条目继续全为 candidate / verified:false / realControlVerified:false；未做生产资格或跨仓库远程验收。
