# 本地 Fake Backend 与 WSL E2E 设计

> 状态：已实现
>
> 关联设计：[声明式工作流](../README.md) · [Result MCP](../workflow/result-mcp.md) · [文件布局与 WSL 流程](../../guides/local-fake-e2e-wsl.md)
>
> 实现拆分：[本地 Fake Backend 实现拆分](../../history/2026-12-13-local-fake-backend/implementation-backlog.md)
>
> 权威来源：TypeScript/Zod 契约、编译器与运行时测试，以及生产运行时行为。

## 1. 目标

提供一条可在本地 Linux/WSL 中执行的端到端路径，在不安装、不调用真实 Codex、Claude、CodeBuddy CLI 的情况下，完整执行生产声明式工作流。

目标链路：

```text
GitHub 事件 fixture
  -> 真实 Action 入口与路由
  -> 真实声明式 Flow 编译器与运行时
  -> 真实节点环境与 Bubblewrap 策略
  -> Fake Backend 与 Fake CLI
  -> 真实 workspace tools 与 Result MCP
  -> 真实 transform、Judge 与发布映射
  -> Fake Octokit
```

只模拟模型执行与 GitHub 网络副作用。Flow 行为、文件系统隔离、Result MCP 校验、节点状态、结果归一化、Judge 输入、发布映射、诊断和清理仍使用生产代码。

## 2. 范围与非目标

范围内：

- 将 `fake` 加入 backend 身份、公开选择和执行组合。
- 复用生产 `AgentBackend` 契约。
- 复用生产 managed flow 的任务目录、prompt、mount、workspace tools 和 Result MCP。
- 使用测试目录中的机器可读 prompt 文件驱动 Fake CLI。
- 使用 Fake Octokit 运行 `comment` 和 `pr-review` Flow。
- 支持正向场景和确定性的失败注入。
- 提供使用真实 Bubblewrap 与 Unix domain socket 的 WSL 原生测试 harness。

非目标：

- 不声称验证真实 CLI 安装、鉴权或 provider 兼容性。
- 不测试真实模型路由或上游 gateway。
- 不替代 GitHub hosted acceptance 中的权限、并发、egress firewall、artifact 保留或 API 行为。
- 确定性本地测试不访问网络。
- 不实现或维护 `act`。
- 不允许 Fake 结果绕过 Result MCP 校验。

## 3. 当前行为

### 3.1 通用 backend 契约

共享执行契约定义在 `base-action/src/contracts/schemas.ts`：

```ts
export interface AgentBackend {
  readonly id: BackendId;
  prepare(
    request: AgentRunRequest,
    context: BackendContext,
  ): Promise<PreparedBackend>;
}

export interface PreparedBackend {
  readonly descriptor: BackendDescriptor;
  execute(
    emit: (event: BackendEvent) => Promise<void>,
  ): Promise<BackendExecutionResult>;
}
```

`AgentRunRequest` 已包含 prompt 文件、安装策略、sandbox 策略、resume handle、MCP server 定义和 backend options。最终 artifact 和 `AgentRunOutcome` 由 runner 而不是 backend 负责。

### 3.2 Managed Backend 组合

Root managed 路径：

```text
runManagedAgent(options)
  -> 私有 createManagedBackend(...)
  -> createAgentRunner({ backend })
  -> backend.prepare(...)
  -> prepared.execute(...)
  -> normalized ManagedAgentOutcome
```

当前 `createManagedBackend()` 是 `src/managed-agent.ts` 的私有函数，负责安装、CLI 准备、凭据选择、gateway 组合、Result MCP bridge 准备、版本探测和隔离执行。

`RunManagedAgentOptions.flow` 提供声明式节点所需的 Host-owned 环境：

- task root、HOME、temp 和 runtime 目录；
- 只读的 head/base/diff/context mount；
- workspace tools 和 native tools；
- skills、subagents、shell 与 patch 策略；
- Result MCP server ID 与 sandbox socket 路径；
- 可选 resume session。

### 3.3 已解决的实现缺口

- `BackendId`、`ManagedAgentBackend` 与 `NodeBackend` 已包含 `fake`。
- 生产 managed backend 与本地 harness 已支持 Fake adapter。
- Prompt 已收敛为 `config/prompts/comment/` 和 `config/prompts/pr-review/`。
- `act` 只执行 GitHub Actions YAML，不执行声明式 workflow runtime 或 Result MCP。

## 4. 术语

| 术语          | 含义                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| Fake Backend  | 替换真实 provider 执行、提供确定性本地行为的 `AgentBackend` 实现。                            |
| Fake CLI      | 通过 managed 隔离路径启动的真实子进程，读取 Fake prompt、调用工具并通过 Result MCP 提交结果。 |
| Agent node ID | Flow YAML 中 Agent 节点的 `meta.id`，例如 `review-correctness`。                              |
| Agent name    | Flow YAML 中 Agent 节点的 `agent.agentName`，仅用于诊断和身份。                               |
| Fake prompt   | 测试目录中的机器可读 directive 文件。                                                         |
| Local Harness | WSL/Bun 本地入口，负责提供 event、case、Fake Octokit 和依赖注入。                             |
| Result MCP    | Host-owned `submit_result` / `update_result` 写入通道。                                       |
| `act`         | 第三方 Docker GitHub Actions YAML runner，不是本地 Flow runtime。                             |

## 5. 已确认决策

### D01 · 在 `BackendId` 中包含 `fake`

状态：已确认

```ts
export type BackendId = "claude" | "codex" | "codebuddy" | "fake";
```

用户接受 `fake` 出现在公开 backend 列表和 Action 输入中。

### D02 · Fake 出现在所有 backend 选择面

状态：已确认

选择：A

`fake` 一致加入：

- `AGENT_BACKENDS`；
- `agentBackendSchema`；
- `ManagedAgentBackend`；
- `NodeBackend`；
- `action.yml` 的 backend 输入说明；
- 本地 workflow 和 harness 选择。

```ts
export const AGENT_BACKENDS = ["codex", "claude", "codebuddy", "fake"] as const;
```

诊断和 run outcome 必须报告 `backend: "fake"`。

### D03 · Fake 模型与路由行为

状态：已确认

选择：A

Fake 使用固定模型引用：

```text
fake/local
```

规则：

- main 与 subagent 模型都解析为 `fake/local`。
- 不需要 model catalog 条目、provider key 或上游 gateway。
- 跳过凭据解析和 gateway 启动。
- 现有 settings 校验和 run-level 模型赋值仍然执行。
- 不引入 per-node 模型覆盖。

### D04 · Fake Backend 实现位置

状态：已确认

选择：A

```text
base-action/src/backends/fake/
```

包含：

- `AgentBackend` adapter；
- Fake CLI 入口；
- directive parser；
- normalized event/result 构造。

Root managed 组合只在 `backend=fake` 时导入该 adapter。

### D05 · Fake prompt 按 Flow、Case 与 Agent node ID 组织

状态：已确认

选择：A

路径规则：

```text
test/e2e/prompts/<flow>/<case>/<agent-node-id>.txt
```

`<agent-node-id>` 是 Flow YAML 中 Agent 节点的 `meta.id`，不是 `agentName`。

完整 PR review 验证：

```text
test/e2e/prompts/pr-review/one-finding/
├── router.txt
├── review-correctness.txt
├── review-compatibility.txt
├── review-tests.txt
├── review-security.txt
├── review-performance.txt
├── review-documentation.txt
├── review-duplication.txt
└── judge.txt
```

Comment Flow：

```text
test/e2e/prompts/comment/success/comment-agent.txt
```

directive 示例：

```text
<local-fake-backend version="1">
node: review-correctness
steps:
  - kind: workspace
    tool: Read
    arguments:
      file_path: /agent/review/changes.diff
  - kind: sleep
    durationMs: 1000
  - kind: result
    tool: submit_result
    arguments:
      requestId: result-1
      item:
        kind: summary
        summary: review-correctness review completed with no findings.
</local-fake-backend>
```

Scenario 只选择 Flow 和 case：

```ts
export const prReviewOneFinding = defineLocalScenario({
  flow: "pr-review",
  case: "one-finding",
  // event / fixture / expect
});
```

Harness 根据 `flow + case + stageId` 自动查找 prompt。

规则：

- `<flow>` 必须是现有 Flow ID。
- `<case>` 必须匹配 `^[a-z0-9][a-z0-9-]*$`。
- `<agent-node-id>` 必须来自真实 FlowPlan 的 Agent node ID。
- 完整 case 必须覆盖 Flow 中所有 Agent node ID，即使部分节点最终被 Router 跳过。
- 启动前校验 prompt 文件集合，缺失、重复、多余或非普通文件 fail closed。
- Fake CLI 只接收 directive 文件内容。
- reduce/publish node 不需要 Fake prompt。
- 生产 prompt path 和 SHA-256 写入独立 provenance artifact。

### D08 · 生产 config prompt 目录按 Flow 和 Agent node ID 重排

状态：已确认

路径规则：

```text
config/prompts/<flow>/<agent-node-id>.md
```

目标结构：

```text
config/prompts/
├── comment/
│   └── comment-agent.md
└── pr-review/
    ├── README.md
    ├── router.md
    ├── review-correctness.md
    ├── review-compatibility.md
    ├── review-tests.md
    ├── review-security.md
    ├── review-performance.md
    ├── review-documentation.md
    ├── review-duplication.md
    └── judge.md
```

映射：

| Flow        | Agent node ID          | 目标路径                                           |
| ----------- | ---------------------- | -------------------------------------------------- |
| `comment`   | `comment-agent`        | `config/prompts/comment/comment-agent.md`          |
| `pr-review` | `router`               | `config/prompts/pr-review/router.md`               |
| `pr-review` | `review-correctness`   | `config/prompts/pr-review/review-correctness.md`   |
| `pr-review` | `review-compatibility` | `config/prompts/pr-review/review-compatibility.md` |
| `pr-review` | `review-tests`         | `config/prompts/pr-review/review-tests.md`         |
| `pr-review` | `review-security`      | `config/prompts/pr-review/review-security.md`      |
| `pr-review` | `review-performance`   | `config/prompts/pr-review/review-performance.md`   |
| `pr-review` | `review-documentation` | `config/prompts/pr-review/review-documentation.md` |
| `pr-review` | `review-duplication`   | `config/prompts/pr-review/review-duplication.md`   |
| `pr-review` | `judge`                | `config/prompts/pr-review/judge.md`                |

规则：

- Flow 名称必须与 `FlowId` 一致。
- 文件名必须与 FlowPlan Agent node ID 一致。
- 当前目录为 `config/prompts/pr-review/`；旧的 review 目录不再保留兼容副本。
- prompt registration ID 同步改为 Agent node ID。
- config/flows/\*.yml 的 prompt 字段同步指向新 ID。
- Result contract ID 保持独立，例如 comment-reply@1 不随 prompt ID 改名。
- `config/prompts/pr-review/README.md` 继续记录 specialist/Judge prompt 说明。
- 生成文档、测试和路径审计必须同步更新。

### D09 · Fake directive 支持的调用类型

状态：已确认

Fake directive 支持三类动作：

| 类型          | 名称                             | 说明                                               |
| ------------- | -------------------------------- | -------------------------------------------------- |
| workspace MCP | `Read`、`Glob`、`Grep`           | 仅访问当前节点允许的只读 workspace tool            |
| Result MCP    | `submit_result`、`update_result` | 通过真实 Host-owned Result MCP 提交或更新结果      |
| Fake 内置     | `sleep`                          | 使用可取消 timer 模拟 Agent 工作时间，不启动 shell |

`Read`、`Glob`、`Grep` 必须与真实 workspace MCP 使用相同 tool name、参数和返回值。Fake CLI 不得直接使用文件系统 API 代替这些工具。

`submit_result` 和 `update_result` 必须经过真实 Result MCP socket 与 contract validation。

`sleep` 规则：

- 使用 `durationMs`，单位为毫秒。
- `durationMs` 必须是正整数。
- 单次上限 `60000` 毫秒。
- 每个 Agent node 累计 sleep 上限 `120000` 毫秒。
- sleep 必须响应 AbortSignal、node deadline 和 workflow deadline。
- 取消时必须尽快结束 timer，并以 cancelled 状态退出。
- sleep 不调用 shell、不访问文件、不访问 MCP。
- sleep 发出 normalized `tool.started` / `tool.finished` 事件，`serverId` 使用测试标识。

directive 使用显式 `kind` 区分三类动作：

```text
<local-fake-backend version="1">
node: review-correctness
steps:
  - kind: workspace
    tool: Glob
    arguments:
      pattern: "**/*.ts"
      path: /agent/workspace
  - kind: workspace
    tool: Grep
    arguments:
      pattern: firstValue
      path: /agent/workspace
  - kind: workspace
    tool: Read
    arguments:
      file_path: /agent/review/changes.diff
  - kind: sleep
    durationMs: 1500
  - kind: result
    tool: submit_result
    arguments:
      requestId: result-1
      item:
        kind: summary
        summary: review-correctness review completed with no findings.
</local-fake-backend>
```

规则：

- 未知 `kind` 或 tool 必须 fail closed。
- workspace tool 必须存在于当前节点已启用工具集合。
- result action 必须匹配当前节点的 canonical output contract。
- sleep 不得绕过 timeout、cancellation 或整体 run deadline。

术语区分：

- `kind: workspace` 表示调用 workspace MCP capability，不是 Flow scope。
- Flow scope 仍只使用 `head`、`base`、`diff`、`worktree`。
- `context` 保留给 `agent.context.scopes`、`agent.context.results` 和 `/agent/context`，不用于 workspace tool 分类。

## 6. 架构

### 6.1 Backend 身份与组合

```text
runManagedAgent({ backend: "fake", prompt, flow, ... })
  -> Fake backend factory
  -> createAgentRunner({ backend: FakeAgentBackend })
  -> FakeAgentBackend.prepare(request, context)
  -> PreparedBackend.execute(emit)
  -> 正常隔离节点环境中的 Fake CLI
  -> 通过 Result MCP submit_result
  -> BackendExecutionResult
```

Fake backend 不得直接写：

- `nodes/<node>/meta.json`；
- canonical output 文件；
- 其他节点的 Result MCP socket；
- workflow run state；
- GitHub review 或 comment payload。

为避免复制 managed-agent 逻辑，`createManagedBackend()` 应重构为 Host-owned factory 测试缝。

### 6.2 Fake CLI 生命周期

Fake CLI 是与真实 managed CLI 处于相同隔离边界内的真实 Bun 子进程。

准备阶段：

1. 校验 backend request 和 profile。
2. 不安装 provider package。
3. 不创建模型 gateway。
4. 不读取 provider 凭据。
5. 准备 Fake CLI 和现有 Result MCP stdio bridge。
6. 复用 `ManagedFlowOptions` 中的 node task root、HOME、temp、mount、workspace tools 和 Result MCP socket。

执行阶段：

1. 读取 Fake prompt 文件。
2. 解析固定 directive。
3. 调用允许的 workspace MCP 工具。
4. 调用 Result MCP `submit_result` 或 `update_result`。
5. 发出 normalized events。
6. 按 scenario 定义的状态退出。

缺失或非法 directive 必须 fail closed。

### 6.3 Fake prompt 选择、读取与替换

生产 prompt 按 D08 重排，FlowPlan 仍通过 registry 解析生产 prompt path。

运行时流程：

```text
makeAgentExecutor 加载并构造生产 prompt
  -> test-only runManaged wrapper 收到 options.prompt
  -> 计算生产 prompt SHA-256
  -> 使用 scenario.flow + scenario.case + options.stageId 定位 Fake prompt
  -> 读取 test/e2e/prompts/<flow>/<case>/<node-id>.txt
  -> 校验 directive
  -> 写 prompt provenance
  -> runManagedAgent({ ...options, backend: "fake", prompt: fakePrompt })
```

示例：

```ts
const fakePromptPath = join(
  "test/e2e/prompts",
  scenario.flow,
  scenario.case,
  `${options.stageId}.txt`,
);

const fakePrompt = await readFile(fakePromptPath, "utf8");

return runManagedAgent({
  ...options,
  backend: "fake",
  prompt: fakePrompt,
});
```

Provenance artifact：

```json
{
  "flow": "pr-review",
  "case": "one-finding",
  "nodeId": "review-correctness",
  "productionPromptPath": "config/prompts/pr-review/review-correctness.md",
  "productionPromptSha256": "sha256:...",
  "fakePromptPath": "test/e2e/prompts/pr-review/one-finding/review-correctness.txt",
  "fakePromptSha256": "sha256:..."
}
```

规则：

- 生产 prompt 只用于路径校验和 hash provenance。
- Fake prompt 文件不通过字符串模板动态生成。
- Prompt replacement wrapper 存在于 `test/e2e`。
- 不需要修改 `src`，因为已有 `WorkflowEntrypointDependencies.runManaged` 和 `RunDependencies.runWorkflow` 注入缝。

### 6.4 工具、Result MCP 与 sleep

Fake CLI 支持三类动作：

1. workspace MCP：`Read`、`Glob`、`Grep`；
2. Result MCP：`submit_result`、`update_result`；
3. Fake 内置：`sleep`。

Workspace 调用必须使用真实 MCP tool name、参数和 capability。Fake CLI 不得直接读取文件系统。

Result MCP 调用必须经过真实 Unix socket、stdio bridge、authorizer 和 contract validation，不得直接调用 `NodeResultMcpLifecycle.handleRequest()` 或写 NodeResultStore。

`sleep` 是 Fake CLI 自己实现的 timer：

- 不启动 shell；
- 不访问网络、文件或 MCP；
- 使用 `durationMs`；
- 单次最大 `60000`；
- 每节点累计最大 `120000`；
- 响应 AbortSignal、node deadline 和 workflow deadline；
- 发出 normalized `tool.started` / `tool.finished` 事件。

`sleep` 的目的是模拟 Agent 工作耗时并支持未来并行调度测试，不是生产 tool，也不进入真实 Agent capability set。

### 6.5 Fake Octokit 注入

发布边界：

```text
真实 publish node
  -> 真实 publisher
  -> Fake Octokit
  -> 记录 GitHub API 请求
```

#### Runtime Harness 注入

```ts
await runWorkflowEntrypoint({
  root,
  inputs,
  context,
  octokit: fake.octokit,
  githubToken: "local-fake-token",
  cwd,
  tempRoot,
  signal,
});
```

#### Action 入口注入

```ts
await run({
  context,
  inputs,
  createOctokit: () => ({
    rest: fake.octokit,
    graphql: fake.graphql,
  }),
  checkWritePermissions: async () => true,
  checkHumanActor: async () => undefined,
  checkBotActor: async () => true,
  isCommentOnRefusedForkPr: async () => false,
  setupToken: () => "local-fake-token",
});
```

#### 源码边界

- Fake Octokit 位于 `test/e2e/fake-octokit.ts`。
- 生产 `src` 不导入测试代码。
- 不增加 `FAKE_OCTOKIT` 环境变量旁路。
- Fake backend 位于 `base-action/src/backends/fake/`。
- Fake Octokit 位于测试目录。

Fake Octokit 至少实现：

```text
pulls.get
pulls.listFiles
pulls.listReviews
pulls.createReview
issues.createComment
paginate
```

未知方法必须抛错。支持 403、429、timeout、ambiguous response、duplicate review 和 stale head。

## 7. 测试 Scenario

本地测试不定义第二套 declarative Flow YAML。

唯一流程定义来自：

```text
config/flows/comment.yml
config/flows/pr-review.yml
```

Scenario 只选择：

```ts
export const prReviewOneFinding = defineLocalScenario({
  flow: "pr-review",
  case: "one-finding",
  event: {
    kind: "pull_request.opened",
    repositoryFixture: "buggy-first-value",
  },
  expect: {
    runStatus: "succeeded",
    publicationStatus: "published",
    findingCount: 1,
  },
});
```

命令行：

```text
bun run e2e:local --flow pr-review --case one-finding
```

加载：

```text
test/e2e/scenarios/pr-review/one-finding.ts
test/e2e/prompts/pr-review/one-finding/<agent-node-id>.txt
```

强制不变量：

- 拓扑唯一来源是 `config/flows/<flow>.yml`。
- Scenario 没有 `nodes`、`edges`、`when` 或执行顺序。
- Scenario 没有逐 Agent prompt 映射。
- Fake prompt 文件集合由真实 FlowPlan 的 Agent node ID 决定。
- 节点是否执行由生产 `when` 和 Result 决定。

### 7.1 与 `comment` / `pr-review` Flow 的关系

| 层次                   | 示例                                           | 作用                          |
| ---------------------- | ---------------------------------------------- | ----------------------------- |
| GitHub Actions wrapper | `.github/workflows/pr-review-multi.yml`        | 接收 GitHub 事件并调用 Action |
| 生产声明式 Flow        | `comment`、`pr-review`                         | 唯一节点图和生产行为          |
| 本地 E2E Scenario      | `test/e2e/scenarios/pr-review/one-finding.ts`  | Flow、case、事件和断言        |
| 生产 Prompt            | `config/prompts/<flow>/<node-id>.md`           | 真实 Agent prompt             |
| Fake Prompt            | `test/e2e/prompts/<flow>/<case>/<node-id>.txt` | Fake CLI directive            |

## 8. 本地 Harness

命令：

```text
bun run e2e:local --flow pr-review --case one-finding
```

职责：

- 加载 scenario、event fixture 和 repository snapshot；
- 设置隔离的 `RUNNER_TEMP`、`GITHUB_OUTPUT` 和 `GITHUB_STEP_SUMMARY`；
- 调用真实 Action entrypoint；
- 注入 Fake backend、Fake prompt wrapper 和 Fake Octokit；
- 保存 node state、MCP 调用、GitHub 调用、prompt provenance、诊断和断言；
- 任一断言失败时以非零状态退出。

建议报告结构：

```text
local-e2e/
  report.json
  nodes/
  result-mcp/requests.jsonl
  fake-backend/
    events.jsonl
    prompts/
    prompt-provenance/
  github/calls.jsonl
  diagnostics/
```

## 9. 安全与失败边界

- Fake backend 不接收 GitHub token 或真实 provider key。
- 本地 harness 注入 sentinel 值，证明凭据没有进入 Fake CLI 或 artifact。
- Fake CLI 在真实 Bubblewrap 布局中运行。
- head、base、diff 和 Context mount 保持只读。
- Fake CLI 不能访问其他节点的 socket 或 stage 目录。
- Fake prompt 缺失或非法时 fail closed。
- 直接写节点 output 或 meta 必须失败。
- Prompt replacement wrapper 位于 `test/e2e`。

## 10. 测试与验收

确定性测试：

- Fake backend 满足共享 `AgentBackend` 契约。
- 生产 config prompt 新路径和 registry 映射一致。
- Fake prompt 文件集合覆盖 FlowPlan 中所有 Agent node ID。
- Fake directive 解析和格式错误路径。
- Workspace `Read`、`Glob`、`Grep` 分别通过 MCP capability 调用。
- `sleep` 发出 started/finished 事件，并正确响应取消和 deadline。
- 单次 sleep 超过 `60000` 毫秒、累计超过 `120000` 毫秒或 `durationMs` 非正整数时失败。
- 未知 directive `kind` / tool 被拒绝。
- Result MCP submit/update、resume 和 invalid-item 路径。
- 不能直接访问节点 output 和 meta 文件。
- Fake Octokit 覆盖发布映射、重复发布和 stale-head 行为。

WSL E2E 验收：

- `comment` Flow 成功并发布一条确定性 reply。
- `pr-review` opened Flow 运行 Router、被选中的 Specialist、Judge 和 publisher。
- `@agent review-pr` 路由到 `pr-review`。
- 普通 `@agent` PR 评论路由到 `comment`。
- missing-result 触发一次自动 resume，resume 重复相同行为后最终失败。
- invalid-item 触发一次自动 resume，resume 重复相同行为后最终失败。
- 不验证“第一次失败、第二次成功”的 resume。
- 在 WSL ext4 存储上实际运行 Bubblewrap 和 Unix domain socket。
- artifact 与诊断中不包含 sentinel 凭据。

这仅是本地验收。真实 CLI 安装、鉴权、模型路由、gateway 行为、GitHub 权限、workflow 并发和 artifact 保留仍属于 hosted acceptance。

## 11. 决策状态

### D07 · 发布模拟边界

状态：已确认

选择：B

- 保留真实 publish 节点；
- 保留真实 publisher；
- 只替换 Octokit；
- 不注入 Fake publish executor 到主 E2E；
- 不新增 fake publish handler。

### D06 · `act` 支持

状态：已被否决

不实现或维护 `act` 集成。

### D10 · Hosted 环境中的 Fake fail closed

状态：已确认

选择：B，仅放在 GitHub workflow 入口

- GitHub workflow 的 backend selector 只接受 `codex`、`claude`、`codebuddy`。
- hosted workflow 不提供 `fake` 选项。
- 共享类型、registry、managed runtime 和导出的 `run()` 仍允许 `agent_backend=fake`。
- 本地 WSL harness 仍通过真实 `run()` 执行 Fake backend 和 Fake CLI。
- 不在共享 runtime 中增加 hosted/local 环境变量判断。

这样 hosted 无法选择 Fake，而本地仍能覆盖 Action entrypoint。

### D11 · Fake runtime pin 与模型输入

状态：已确认

选择：A

- managed runtime 增加 `builtin` 类型。
- Fake pin 不包含 npm package，也不包含 credential。
- Fake CLI 版本标识使用 `local-fake@1`。
- main/subagent 模型强制解析为 `fake/local`。
- 输入其他模型值时 fail closed。
- Fake backend 不执行安装、凭据解析或 gateway 启动。

### D12 · Prompt registration ID 同步重命名

状态：已确认

选择：B

Prompt ID 与 Agent node ID 保持一致：

| Flow        | Prompt ID / Agent node ID | Path                                               |
| ----------- | ------------------------- | -------------------------------------------------- |
| `comment`   | `comment-agent`           | `config/prompts/comment/comment-agent.md`          |
| `pr-review` | `router`                  | `config/prompts/pr-review/router.md`               |
| `pr-review` | `review-correctness`      | `config/prompts/pr-review/review-correctness.md`   |
| `pr-review` | `review-compatibility`    | `config/prompts/pr-review/review-compatibility.md` |
| `pr-review` | `review-tests`            | `config/prompts/pr-review/review-tests.md`         |
| `pr-review` | `review-security`         | `config/prompts/pr-review/review-security.md`      |
| `pr-review` | `review-performance`      | `config/prompts/pr-review/review-performance.md`   |
| `pr-review` | `review-documentation`    | `config/prompts/pr-review/review-documentation.md` |
| `pr-review` | `review-duplication`      | `config/prompts/pr-review/review-duplication.md`   |
| `pr-review` | `judge`                   | `config/prompts/pr-review/judge.md`                |

同步更新：

- `src/flows/registry.ts` prompt ID 和 path；
- `config/flows/comment.yml` prompt reference；
- `config/flows/pr-review.yml` prompt reference；
- `test/fixtures/workflows/*.yml`；
- compiler/runtime/docs 测试；
- 生成的 flow/prompt 文档。

Result contract ID 不改，例如 `comment-reply@1`、`review-candidates@1` 和 `publication-result@1`。

### D13 · Fake directive 严格 schema 与上限

状态：已确认

选择：A

- prompt 文件最大 `64 KiB`。
- 最多 `128` steps。
- 顶层 `node` 必须等于当前 `stageId`。
- 未知顶层字段、step 字段、`kind` 或 tool 必须 fail closed。
- workspace 参数必须复用现有工具 schema。
- `result` action 可以为空，用于 missing-result 测试。
- 多个 step 保持声明顺序执行。

### D14 · 本地 Snapshot 保真边界

状态：已确认

选择：A

- 首版由 `test/e2e/snapshot-fixture.ts` 构造 `PreparedWorkflowSnapshot`。
- 不执行生产 `prepareSnapshot` 中的 GitHub API 和 HTTPS `git fetch`。
- snapshot 之后继续使用真实 Flow compiler、scheduler、Context materializer、transform、Judge 和 publisher。
- Fake Octokit 仍覆盖 publisher 的 PR freshness、marker、幂等和 stale-head 行为。
- 真实 `prepareSnapshot` 保留给 hosted acceptance；本地 fixture snapshot 明确记录为非覆盖范围。

### D15 · Resume turn 重复相同 Fake 行为

状态：已确认

选择：C

- Fake backend 不区分 initial 和 resume prompt 文件。
- 每次 turn 都读取同一个 `test/e2e/prompts/<flow>/<case>/<node-id>.txt`。
- 生产 Host 在 missing-result / invalid-item 后仍自动 resume 一次。
- Resume turn 会重复第一轮 Fake 行为。
- 如果第一轮持续缺少或提交同一非法结果，第二轮 finalize 仍失败，节点最终失败。
- 不创建 `<node-id>.resume.txt`。
- 成功 resume（第一次失败、第二次成功）不由当前 Fake backend 覆盖，需要未来通过 case 内状态或单独 directive 机制扩展。
- 当前生产 workflow 未配置 retryPolicy/maxAttempts；workflow-level retry 不在本轮覆盖范围。

### D16 · Tool 错误与退出语义

状态：已确认

Tool 调用失败不等同于 Agent turn 崩溃，行为与真实 Agent 保持一致：

- workspace tool 失败时记录 `tool.finished status=failure`，然后继续后续 steps；
- Result MCP 返回 `missing-result`、`invalid-item` 或其他业务错误时，Fake CLI 记录错误并继续后续 steps；
- 后续 step 可以通过 `update_result` 修复结果；
- 所有 steps 执行完后，Fake turn 正常退出，由 Host finalization 决定成功或进入一次 resume；
- 只有非法 directive、Fake CLI 进程崩溃、超时或取消会使 turn 失败；
- 默认不因单个 tool error 立即退出。

这一行为与真实 Agent 一致：工具失败是 observability 和 recovery 输入，不是进程级异常。

## 12. 实现顺序

1. 定义并测试扩展后的 `BackendId` 及所有 exhaustive backend record。
2. 重排 `config/prompts/<flow>/<node-id>.md` 并更新 registry、flow 和生成文档。
3. 提取可注入的 Host-owned managed backend factory。
4. 使用测试 prompt 文件实现 Fake backend 与 Fake CLI。
5. 实现 Fake Octokit 注入与调用记录。
6. 增加 `--flow --case` WSL harness 和 prompt provenance。
7. 增加 `comment` 与 `pr-review` 正向 case。
8. 增加 Resume、timeout、stale-head 和隔离失败 case。
9. 更新文档和生成引用。

## 13. 实现入口条件

开始实现所需的决策均已确认。实现必须保持：

- `fake` 在所有 backend 选择类型和诊断中保持一致可见。
- Fake 使用 `fake/local`，不需要 provider 凭据，也不启动 gateway。
- Fake adapter 与 CLI 位于 `base-action/src/backends/fake/`。
- 生产 prompt 位于 `config/prompts/<flow>/<node-id>.md`。
- 测试 prompt 位于 `test/e2e/prompts/<flow>/<case>/<node-id>.txt`。
- Fake CLI 只解析机器可读 directive。
- Prompt replacement wrapper 位于 `test/e2e`。
- Publish 节点和 handler 保持生产定义；Fake Octokit 是唯一 GitHub 边界替换。
- WSL harness 不需要真实 provider 凭据。
- 本地验收不得报告为 hosted acceptance。
