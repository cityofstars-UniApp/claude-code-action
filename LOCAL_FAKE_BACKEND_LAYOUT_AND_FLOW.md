# 本地 Fake Backend 文件布局与 WSL 测试流程

> 状态：设计已确认，实现待开始
>
> 关联设计：[本地 Fake Backend 与 WSL E2E 设计](LOCAL_FAKE_BACKEND_DESIGN.md) · [实现拆分](LOCAL_FAKE_BACKEND_IMPLEMENTATION_BACKLOG.md)
>
> 范围：描述计划中的文件布局和完整本地 WSL 执行路径。本文件不表示相关文件或测试已经实现。

## 1. 目标

本地 WSL 测试必须：

- 执行真实生产 `comment` 或 `pr-review` 声明式 Flow；
- 保持 Flow 拓扑、`when`、依赖、Context 和 Result MCP 行为不变；
- 使用真实 Fake CLI 替换 Agent 模型执行；
- 保留真实 GitHub publisher，只替换 Octokit；
- 使用本地 Git/仓库 fixture，不访问 GitHub 网络；
- 产出可检查的 node state、MCP 调用、GitHub 调用、诊断和断言；
- 不要求真实 Codex、Claude、CodeBuddy、provider key 或 GitHub token。

## 2. 源码与测试边界

### 2.1 生产源码改动

只有 Fake 必须参与生产可选择运行时接口的地方才修改生产源码：

```text
base-action/src/contracts/schemas.ts
base-action/src/backends/registry.ts
base-action/src/backends/fake/
src/flows/schema.ts
src/flows/node-environment.ts
src/managed-agent.ts
action.yml
```

职责：

- 将 `fake` 加入 backend 身份和校验；
- 定义 `fake/local` 模型行为；
- 组合 Fake backend，但不安装 provider CLI、不启动 gateway；
- 在共享 backend 契约下实现 Fake CLI adapter；
- 在 managed backend settings 和 diagnostics 中一致暴露 `fake`。

Fake Octokit 行为不得进入生产源码。

### 2.2 测试专用文件

所有本地 scenario、GitHub fake、fixture 和断言都放在：

```text
test/e2e/
```

测试代码可以导入生产类型和函数。生产 `src` 不得导入 `test/e2e`。

## 3. 计划中的文件布局

```text
config/
├── flows/
│   ├── comment.yml                    # 不变，唯一的 comment 拓扑
│   └── pr-review.yml                  # 不变，唯一的 PR review 拓扑
├── prompts/
│   ├── comment/
│   │   └── comment-agent.md
│   └── pr-review/
│       ├── README.md
│       ├── router.md
│       ├── review-correctness.md
│       ├── review-compatibility.md
│       ├── review-tests.md
│       ├── review-security.md
│       ├── review-performance.md
│       ├── review-documentation.md
│       ├── review-duplication.md
│       └── judge.md
└── skills/                            # 生产 skill

base-action/src/
├── contracts/
│   └── schemas.ts                     # BackendId 包含 "fake"
├── backends/
│   ├── registry.ts                    # Fake backend 身份与支持矩阵类型
│   └── fake/
│       ├── index.ts                   # 测试 backend 组合入口
│       ├── adapter.ts                 # AgentBackend 实现
│       ├── cli.ts                     # Fake CLI 入口
│       ├── directive.ts               # 解析并校验 prompt directive
│       ├── events.ts                  # normalized backend events
│       └── types.ts                   # directive 和 action 类型

src/
├── flows/
│   ├── schema.ts                      # AGENT_BACKENDS 包含 "fake"
│   └── node-environment.ts            # NodeBackend 与环境行为包含 "fake"
├── managed-agent.ts                   # Fake backend factory 与 fake/local 路由
└── entrypoints/
    └── run.ts                         # 现有 createOctokit/runWorkflow 注入缝

test/e2e/
├── run-local.ts                       # CLI 入口：bun run e2e:local
├── local-workflow-runner.ts           # 组合 Action/runtime 依赖
├── scenario.ts                        # defineLocalScenario 类型与校验
├── scenario-runner.ts                 # 加载并执行单个 scenario
├── snapshot-fixture.ts                # 构造本地 head/base/diff artifact
├── fake-octokit.ts                    # Fake GitHub API client
├── fake-graphql.ts                    # 明确不支持或桩化的 GraphQL client
├── assertions.ts                      # 共享结果与调用断言
├── recording.ts                       # JSONL 调用/事件写入器
├── fake-prompt.ts                     # 加载、校验 Fake prompt 并记录 provenance
├── prompts/
│   ├── comment/
│   │   └── success/
│   │       └── comment-agent.txt
│   └── pr-review/
│       ├── one-finding/
│       │   ├── router.txt
│       │   ├── review-correctness.txt
│       │   ├── review-compatibility.txt
│       │   ├── review-tests.txt
│       │   ├── review-security.txt
│       │   ├── review-performance.txt
│       │   ├── review-documentation.txt
│       │   ├── review-duplication.txt
│       │   └── judge.txt
│       ├── no-findings/
│       ├── invalid-result/
│       ├── resume/
│       └── stale-head/
├── scenarios/
│   ├── comment/
│   │   └── success.ts
│   └── pr-review/
│       ├── one-finding.ts
│       ├── no-findings.ts
│       ├── invalid-result.ts
│       ├── resume.ts
│       └── stale-head.ts
└── fixtures/
    ├── events/
    │   ├── pull-request-opened.json
    │   ├── issue-comment-review-pr.json
    │   └── issue-comment-ordinary.json
    └── repositories/
        └── buggy-first-value/
            ├── base/
            │   └── src/first-value.ts
            ├── head/
            │   └── src/first-value.ts
            └── changes.diff

.artifacts/
└── local-e2e/
    └── <run-id>/
        ├── report.json
        ├── node-summary.json
        ├── result-mcp/requests.jsonl
        ├── fake-backend/
        │   ├── events.jsonl
        │   ├── prompts/
        │   │   └── <node-id>/
        │   │       └── attempt-<n>.txt
        │   └── prompt-provenance/
        │       └── <node-id>.json
        ├── github/calls.jsonl
        └── diagnostics/
```

## 4. 文件职责

### 4.1 `config/flows/*.yml`

以下内容的唯一来源：

- 节点身份与类型；
- 依赖和 `when` 条件；
- serial topological 顺序；
- scope、tools、prompt 和 timeout；
- Result contract；
- reduce 与 publish 行为。

测试 harness 不得复制、生成或覆盖节点图。

### 4.1.1 生产 Config Prompt 路径

生产 prompt 按 Flow 和 Agent node ID 组织：

```text
config/prompts/<flow>/<agent-node-id>.md
```

| Flow        | Agent node ID          | Prompt 路径                                        |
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

- 文件名必须使用 Flow YAML 中的 Agent node ID。
- `config/prompts/review/` 不再保留兼容副本。
- registry path、Flow 文档、测试和生成文档必须同步更新。
- prompt registration ID 同步改为 Agent node ID。
- config/flows/\*.yml 的 prompt 字段同步使用新 ID。
- Result contract ID 保持独立，不随 prompt ID 改名。

### 4.2 `base-action/src/backends/fake/adapter.ts`

实现共享 `AgentBackend` 接口：

```ts
interface AgentBackend {
  readonly id: BackendId;
  prepare(
    request: AgentRunRequest,
    context: BackendContext,
  ): Promise<PreparedBackend>;
}
```

职责：

- 拒绝不支持的 profile；
- 创建 prepared Fake execution descriptor；
- 在当前隔离任务环境中准备 Fake CLI；
- 使用生产 prompt 和 MCP 配置执行 Fake CLI；
- 将其事件和结果转换为 `BackendExecutionResult`。

### 4.3 `base-action/src/backends/fake/cli.ts`

作为真实子进程运行。

职责：

- 读取包含机器可读 directive 的 prompt 文件；
- 定位一个 `<local-fake-backend version="1">` 块；
- 解析其中的 YAML 内容；
- 调用允许的 workspace MCP tools：Read、Glob、Grep；
- 执行可取消的内置 sleep；
- 调用 Result MCP 的 `submit_result` 或 `update_result`；
- 通过退出状态和事件报告确定性的成功或失败；
- tool 错误记录为失败事件后继续后续 steps。

它不得：

- 直接写节点 output；
- 读取或写入 `meta.json`；
- 连接其他节点 socket；
- 调用 GitHub；
- 读取 provider 凭据。

### 4.4 `base-action/src/backends/fake/directive.ts`

定义测试专用 prompt directive schema。

directive 只描述当前 Agent 节点，支持：

- `kind: workspace`：`Read`、`Glob`、`Grep`；
- `kind: result`：`submit_result`、`update_result`；
- `kind: sleep`：使用 `durationMs` 的本地 timer；
- 可选失败、update 和 resume 行为。

`sleep` 规则：

- 单次最大 `60000` 毫秒；
- 每节点累计最大 `120000` 毫秒；
- 响应 AbortSignal、node deadline 和 workflow deadline；
- 不调用 shell、文件、网络或 MCP；
- 发出 `tool.started` / `tool.finished` 事件。

术语区分：

- `kind: workspace` 是 workspace MCP 动作，不是 Flow scope。
- Flow scope 只有 `head`、`base`、`diff`、`worktree`。
- `context` 只用于上游 Result Context 和 `agent.context`，不是 workspace tool 分类。

Schema 限制：

- prompt 文件最大 `64 KiB`；
- 最多 `128` steps；
- 顶层 `node` 必须等于 `options.stageId`；
- 未知字段、kind 或 tool 必须失败；
- workspace 参数复用现有 tool schema；
- result action 可以为零个。

directive 不描述 Flow 节点图。

### 4.5 `src/managed-agent.ts`

Fake backend 通过 managed backend factory 接入。

职责：

- managed runtime 使用 uiltin；Fake pin 版本为 local-fake@1，没有 package/credential；
- 将 ackend=fake 和 main/subagent 模型都映射到 ake/local；
- 其他模型输入 fail closed；
- 跳过 npm 安装、provider 凭据和 gateway 创建；
- 复用现有 task root、HOME、temp、mount、workspace tools 和 Result MCP socket；
- 保持正常 managed outcome、diagnostics 和 cleanup 结构。

### 4.6 `test/e2e/local-workflow-runner.ts`

单个本地测试的主要组合层。

职责：

- 加载 scenario；
- 创建 event context 和 Action inputs；
- 创建 `RUNNER_TEMP`、`GITHUB_OUTPUT` 和 `GITHUB_STEP_SUMMARY`；
- 构造 Fake Octokit 和 Fake GraphQL；
- 通过 runManaged wrapper 将生产 prompt 转换为 Fake directive；
- 调用 `src/entrypoints/run.ts` 导出的 `run(dependencies)`；
- 通过 `runWorkflow` wrapper 注入本地 snapshot provider；
- 收集输出、诊断和 Fake API 调用；
- 执行断言；
- 写入本地报告。

### 4.7 `test/e2e/fake-octokit.ts`

测试专用 GitHub client 依赖。

内存状态包括：

- pull request 元数据；
- changed files；
- reviews；
- comments；
- 调用记录；
- 可编程失败和 stale-head 变化。

必须显式实现当前生产代码实际调用的方法：

```text
pulls.get
pulls.listFiles
pulls.listReviews
pulls.createReview
issues.createComment
paginate
```

未知方法必须立即失败。

### 4.8 `test/e2e/snapshot-fixture.ts`

从本地 fixture 构造 `PreparedWorkflowSnapshot`。

提供：

- 不可变的 head workspace；
- 可选 base workspace；
- review diff；
- repository ID 与 full name；
- head/base SHA；
- diff digest。

它不得从 GitHub 拉取。snapshot 创建后，真实 workflow compiler、scheduler、Context materializer 和 publisher 仍会运行。

### 4.9 `test/e2e/scenarios/<flow>/<case>.ts`

只包含测试数据和 case 选择：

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

Scenario 不包含：

- `nodes`；
- `edges`；
- `when`；
- dependencies；
- 执行顺序；
- node 到 prompt 的映射；
- publish handler；
- GitHub workflow 配置。

### 4.10 Fake Agent Prompt 文件

Fake prompt 按 Flow、case 和 nodeId 组织：

```text
test/e2e/prompts/<flow>/<case>/<nodeId>.txt
```

例如：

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

文件内容是完整机器可读 directive：

```text
<local-fake-backend version="1">
node: review-correctness
steps:
  - kind: workspace
    tool: Read
    arguments:
      file_path: /agent/diff/changes.diff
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
  - kind: sleep
    durationMs: 1500
  - kind: result
    tool: submit_result
    arguments:
      items: []
</local-fake-backend>
```

运行时仍会加载生产 prompt：

```text
config/prompts/pr-review/review-correctness.md
```

但生产 prompt 只用于：

- 校验当前节点 prompt binding；
- 计算 SHA-256；
- 写入 prompt provenance artifact。

Fake CLI 只读取测试目录中与 `nodeId` 同名的文件，不接收生产自然语言 prompt。

Resume 不创建额外文件：

- initial 和自动 resume 都读取同一个 `<nodeId>.txt`；
- resume 会重复同一行为；
- 第二次 finalize 仍失败时节点最终失败；
- 当前不验证“第一次失败、第二次成功”的 resume。

Harness 启动 case 前要求：

- 从真实 FlowPlan 收集所有 Agent 的 `nodeId`；
- 每个 `nodeId` 都有同名 `.txt` 文件；
- prompt 目录不能包含未声明的 Agent prompt；
- prompt 文件不得是 symlink 或其他非普通文件。

base-action runner 将 Fake prompt 写到：

```text
<context.runDir>/prompt.txt
```

本地 harness 为诊断复制到：

```text
.artifacts/local-e2e/<run-id>/fake-backend/prompts/<nodeId>/attempt-<n>.txt
```

并记录：

```text
.artifacts/local-e2e/<run-id>/fake-backend/prompt-provenance/<nodeId>.json
```

## 5. 注入结构

### 5.1 Fake backend 注入

Backend 通过正常 run-level 设置选择：

```text
agent_backend=fake
model=fake/local
```

生产 managed runner 从 `base-action/src/backends/fake/` 组合 Fake backend。

不使用单独的环境变量选择 Fake。

GitHub workflow 的 backend selector 只接受真实 backend；共享 `run()` 仍允许 `agent_backend=fake`，因此本地 WSL 测试可以覆盖 Action entrypoint，而 hosted workflow 不能选择 Fake。

### 5.2 Fake Octokit 注入

本地 runner 调用导出的 Action entrypoint：

```ts
await run({
  context,
  inputs,
  createOctokit: () => ({
    rest: fakeOctokit,
    graphql: fakeGraphql,
  }),
  setupToken: () => "local-fake-token",
  checkWritePermissions: async () => true,
  checkHumanActor: async () => undefined,
  checkBotActor: async () => true,
  isCommentOnRefusedForkPr: async () => false,
  runWorkflow: (options) =>
    runWorkflowEntrypoint(options, {
      prepareSnapshot: localSnapshotProvider,
    }),
});
```

这样可以保留：

- 真实 Action trigger 和 flow routing；
- 真实 `runWorkflowEntrypoint`；
- 真实 compiler/runtime；
- 真实 publish 节点和 publisher；
- 只替换 GitHub API client。

### 5.3 Fake prompt 注入

`runWorkflowEntrypoint` 已提供 `runManaged` 依赖注入缝。

本地 harness 使用 `flow + case + nodeId` 直接定位 prompt：

```ts
const runFakeManaged: typeof runManagedAgent = async (options) => {
  const nodeId = options.stageId;
  if (nodeId === undefined) {
    throw new Error("Fake Agent prompt requires nodeId");
  }

  const fakePromptPath = join(
    "test/e2e/prompts",
    scenario.flow,
    scenario.case,
    `${nodeId}.txt`,
  );
  const fakePrompt = await readFile(fakePromptPath, "utf8");

  await parseFakePrompt(fakePrompt);
  await recordPromptProvenance({
    flow: scenario.flow,
    case: scenario.case,
    nodeId,
    productionPrompt: options.prompt,
    productionPromptPath: promptPathByNodeId[nodeId],
    fakePromptPath,
    fakePrompt,
  });

  return runManagedAgent({
    ...options,
    backend: "fake",
    prompt: fakePrompt,
  });
};
```

该 wrapper 不修改生产 prompt 文件，只构造新的 options：

- `options.prompt` 是真实加载并组装的生产 prompt；
- wrapper 计算其 SHA-256；
- 使用 `scenario.flow`、`scenario.case` 和 `options.stageId` 解析测试 prompt；
- 校验 Fake prompt 文件；
- 使用 `{ ...options, prompt: fakePrompt }` 调用真实 `runManagedAgent`；
- 原生产 prompt 不进入 Fake 执行目录。

该 wrapper 通过 `runWorkflow` 注入：

```ts
runWorkflow: (options) =>
  runWorkflowEntrypoint(options, {
    prepareSnapshot: localSnapshotProvider,
    runManaged: runFakeManaged,
  }),
```

启动前，harness 会从真实 FlowPlan 收集所有 Agent 的 `nodeId`，并检查：

```text
test/e2e/prompts/<flow>/<case>/
```

包含且仅包含这些同名 `.txt` 文件。

以下注入缝已经存在，所以 prompt 替换不需要改 `src`：

```ts
WorkflowEntrypointDependencies.runManaged;
RunDependencies.runWorkflow;
```

需要改 `src` 的是 Fake Backend 的身份、factory 和 CLI adapter；prompt replacement wrapper、prompt 文件和 provenance 写入都位于 `test/e2e`。

### 5.4 本地 snapshot 注入

`runWorkflowEntrypoint` 已接受 `prepareSnapshot` 依赖。

本地实现返回 fixture-backed 的 head/base/diff snapshot。该模式明确不执行生产 `prepareSnapshot` 的 GitHub API 调用和 HTTPS `git fetch`，但 snapshot 之后的 compiler、scheduler、Context、transform、Judge 和 publisher 全部使用生产代码。

它避免：

- 从 GitHub clone；
- 使用真实 GitHub token；
- 测试期间访问网络。

其余 workflow 使用真实 snapshot 对象和真实 Context materialization。

## 6. 完整 WSL 执行流程

### 第 1 步：进入 WSL 原生 checkout

使用 ext4 路径，不要使用 `/mnt/c`：

```bash
cd ~/src/claude-code-action
```

需要的工具：

```text
bun
git
python3
bwrap
```

不需要真实 provider CLI。

### 第 2 步：安装依赖

```bash
bun install --frozen-lockfile
```

### 第 3 步：触发一个 scenario

计划命令：

```bash
bun run e2e:local --flow pr-review --case one-finding
```

每个 scenario 在独立进程中运行，避免 `GITHUB_OUTPUT` 和环境变量在 case 之间泄漏。

### 第 4 步：加载并校验 scenario

`run-local.ts` 加载 TypeScript scenario 并校验：

- `flow` 是现有 Flow ID；
- `case` 匹配 `^[a-z0-9][a-z0-9-]*$`；
- Scenario 只选择 flow 和 case，不包含逐 Agent prompt 映射；
- prompt 目录覆盖真实 FlowPlan 中所有 Agent 的 `nodeId`；
- prompt 目录不包含未声明的额外文件；
- expectation 只包含支持的断言类型。

Scenario 不能修改拓扑。

### 第 5 步：准备本地执行状态

Harness 创建隔离目录：

```text
$RUNNER_TEMP/local-e2e-<uuid>/
```

设置：

```text
GITHUB_EVENT_NAME
GITHUB_EVENT_PATH
GITHUB_OUTPUT
GITHUB_STEP_SUMMARY
RUNNER_TEMP
```

还会写入 sentinel 凭据值，供最终 artifact 扫描证明这些值没有泄漏。

### 第 6 步：创建 Fake Octokit

Harness 根据 scenario 创建初始 GitHub state：

- repository 与 PR 元数据；
- base/head SHA；
- changed files；
- 已有 reviews/comments；
- 可选失败行为。

所有调用记录在内存中，随后写入 `github/calls.jsonl`。

### 第 7 步：调用真实 Action entrypoint

`local-workflow-runner.ts` 调用：

```ts
await run({
  context,
  inputs,
  createOctokit,
  setupToken,
  checkWritePermissions,
  checkHumanActor,
  checkBotActor,
  isCommentOnRefusedForkPr,
  runWorkflow,
});
```

Action entrypoint 执行正常的：

- context 解析；
- trigger 和 fork 校验；
- flow 选择；
- settings 校验；
- output 与 step summary 发布。

### 第 8 步：编译真实 Flow

`runWorkflowEntrypoint` 加载：

```text
config/flows/comment.yml
```

或：

```text
config/flows/pr-review.yml
```

并编译生产 `WorkflowPlan`。

该 plan 是以下内容的唯一来源：

- node ID；
- 条件；
- 依赖；
- serial 执行顺序；
- scopes 与 tools；
- prompt binding；
- Result contract；
- publish 节点。

### 第 9 步：生成局部 snapshot

注入的 snapshot provider 创建：

```text
snapshot/workspace/
snapshot/base/
snapshot/review/changes.diff
```

路径按当前 snapshot 契约设为只读。

### 第 10 步：启动真实 workflow runtime

真实 scheduler 创建 `NodeResultStore`、Context root、diagnostics 和节点执行状态。

### 第 11 步：执行每个被激活的 Agent 节点

对真实 Flow 和 `when` 结果选中的每个节点：

1. 准备 HOME、TMPDIR、runtime 和 IPC 目录；
2. 准备只读 head/base/diff/context mount；
3. 启动节点专属 Result MCP broker 和 Unix socket；
4. 读取 FlowPlan prompt 并构造正常生产 prompt；
5. 本地 runManaged wrapper 计算生产 prompt SHA-256；
6. 根据 `scenario.flow`、`scenario.case` 和 `options.stageId` 定位并读取 `<nodeId>.txt`；
7. 校验 Fake directive，并写入 prompt provenance；
8. 调用 `runManagedAgent({ ...options, backend: "fake", prompt: fakePrompt })`；
9. 在 Bubblewrap 内启动 Fake CLI；
10. Fake CLI 只解析 directive，可调用 workspace MCP 的 Read/Glob/Grep；
11. Fake CLI 可执行受控 sleep，模拟 Agent 工作时间；
12. Fake CLI 调用 Result MCP submit/update；
13. Host 校验并 finalize canonical output；
14. 写入节点 `meta.json` 和 output 文件；
15. 清理节点环境。

被 skipped 的节点不执行，也不需要 Fake prompt。

### 第 12 步：执行 reduce 节点

真实 handler 运行：

```text
review-normalizer@1
review-report-compiler@1
```

它们通过真实生产 contract 消费 canonical output。

### 第 13 步：执行 Judge

Judge 是另一个真实 Agent 节点：

- 使用生产 Judge prompt；
- Context 包含真实 normalized candidates；
- Fake directive 可以接受、拒绝或合并已有 candidate；
- Host 校验 Judge 不能新增 finding。

### 第 14 步：执行真实 publish 节点

拓扑不变：

```text
type: publish
handler: github-pr-review
```

或：

```text
type: publish
handler: github-reply
```

真实 publisher 针对 Fake Octokit 执行。

PR review 测试记录：

- `pulls.get`；
- `pulls.listReviews`；
- `pulls.createReview`；
- marker 与 commit SHA；
- inline findings；
- publication receipt。

Comment 测试记录：

- `issues.createComment`；
- reply body；
- 适用时的隐藏 head marker。

### 第 15 步：完成诊断和输出

Runtime 写入：

- node state 与 outputs；
- workflow summary；
- diagnostics；
- publication receipt；
- Action outputs；
- GitHub step summary。

本地报告写入：

```text
report.json
node-summary.json
result-mcp/requests.jsonl
fake-backend/events.jsonl
github/calls.jsonl
diagnostics/
```

### 第 16 步：运行断言

Harness 至少验证：

- run status 与 publication status；
- 生产 plan 对应的准确 executed/skipped node ID；
- 所有 Result MCP contract 校验；
- prompt provenance artifact 中的 production prompt path 和 SHA-256 与真实加载结果一致；
- 最终 Review 或 comment payload；
- review `event === "COMMENT"`；
- review `commit_id === headSha`；
- 没有 APPROVE 或 REQUEST_CHANGES；
- 没有 branch write 或 merge；
- 没有意外的 GitHub API 调用；
- 子进程环境中没有 provider credential；
- artifact 和 diagnostics 中不包含 sentinel credential；
- 预期 diagnostics 文件存在。

### 第 17 步：清理并报告

默认清理会移除临时执行根目录，但保留报告目录。

`--keep` 保留完整 `RUNNER_TEMP` 目录树。

命令退出规则：

- runtime 和全部断言通过时退出 `0`；
- 执行、校验、发布或断言失败时退出非零。

终端摘要打印 scenario、Flow、实际执行节点、发布结果和报告路径。

## 7. 失败行为

Harness 区分：

```text
PREPARE_FAILURE
FLOW_COMPILE_FAILURE
AGENT_RESULT_FAILURE
REDUCE_FAILURE
JUDGE_FAILURE
PUBLICATION_FAILURE
ASSERTION_FAILURE
CLEANUP_FAILURE
```

失败时必须保留：

- 失败 phase 和 node ID；
- attempt 与 resume count；
- Result MCP error code；
- 截断并脱敏的 stdout/stderr 尾部；
- Fake backend 调用历史；
- Fake Octokit 调用历史；
- diagnostic directory 路径。

失败测试不得通过 fallback 路径转为成功。

## 8. 明确的非目标

本地 WSL 测试不证明：

- 真实 CLI 安装或版本兼容性；
- provider 鉴权；
- 真实模型或 gateway 行为；
- GitHub 权限语义；
- GitHub Actions 并发；
- egress firewall 行为；
- artifact retention；
- 原生 CLI tool-call 行为。

这些仍属于 GitHub hosted acceptance。

## 9. 实现验收条件

满足以下条件后可进入 review：

- `config/flows/*.yml` 仍是唯一拓扑来源；
- 生产源码不导入 Fake Octokit；
- 一条命令可以端到端运行 `comment` 和 `pr-review` scenario；
- 所有 Agent 写入都经过 Result MCP；
- publish 节点和 publisher 保持真实；
- Read、Glob、Grep、Result MCP 和 sleep 均有正反向测试；
- tool 错误后继续后续 step，并保留失败事件；
- WSL 使用 ext4、Bubblewrap 和真实 Unix socket；
- 负向 scenario 在预期 phase 失败；
- artifact 与终端输出足以诊断失败，无需先重跑 GitHub hosted workflow；
- resume 场景断言一次自动 resume 以及重复行为后的最终失败。
