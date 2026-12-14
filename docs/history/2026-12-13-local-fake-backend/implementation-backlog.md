# 本地 Fake Backend 实现拆分

> 状态：已完成，保留为历史实施记录
>
> 设计依据：[本地 Fake Backend 与 WSL E2E 设计](../../design/testing/local-fake-backend.md) · [WSL 操作指南](../../guides/local-fake-e2e-wsl.md)
>
> 目标：在同一分支上按顺序提交可独立测试和回滚的 commit；全部完成后统一创建一个 PR。

## 1. 实施原则

- 生产 Flow 拓扑始终来自 `config/flows/comment.yml` 和 `config/flows/pr-review.yml`。
- 测试 Scenario 只选择 `flow + case`，不定义节点或依赖。
- 生产 prompt 和测试 prompt 都使用 Agent node ID 命名。
- Fake Backend 位于 `base-action/src/backends/fake/`。
- Fake prompt、Fake Octokit、fixture、Scenario 和 harness 位于 `test/e2e/`。
- hosted workflow selector 不提供 `fake`；共享 `run()` 和本地 harness 仍可使用 `fake`。
- Fake result 必须经过真实 Result MCP。
- Publish 节点和 publisher 保持生产实现，只替换 Octokit。
- 本地 fixture snapshot 只替换 snapshot 来源，后续全部使用生产代码。
- 每个 commit 都先跑定向测试，再跑适用门禁。

## 2. Commit 顺序总览

| Commit | 名称                                   | 依赖               | 建议提交信息                                                |
| ------ | -------------------------------------- | ------------------ | ----------------------------------------------------------- |
| 1      | Config Prompt 路径与 ID 重排           | 无                 | `refactor(config): align prompt paths and IDs`              |
| 2      | Backend 身份与 Fake Runtime 基础       | Commit 1           | `feat(agent): add fake backend identity`                    |
| 3      | Fake Directive 与 Fake CLI             | Commit 2           | `feat(fake): add directive parser and fake CLI`             |
| 4      | Managed Fake Backend 组合              | Commit 3           | `feat(agent): run fake backend in managed isolation`        |
| 5      | Test Harness、Snapshot 与 Fake Octokit | Commit 2、Commit 4 | `test(e2e): add local workflow harness and fake GitHub`     |
| 6      | Comment Flow E2E                       | Commit 5           | `test(e2e): cover comment flow`                             |
| 7      | PR Review 正向 E2E                     | Commit 6           | `test(e2e): cover pr review success paths`                  |
| 8      | PR Review 失败、Resume 与 Stale E2E    | Commit 7           | `test(e2e): cover pr review failures and stale publication` |
| 9      | CI、文档与最终验收                     | Commit 8           | `ci: wire fake e2e and docs`                                |

## 3. Commit 1 · Config Prompt 路径与 ID 重排

### 目标

把生产 prompt 统一为：

```text
config/prompts/<flow>/<agent-node-id>.md
```

并同步重命名 prompt registration ID。

### 写集

```text
config/prompts/comment-reply.md
  -> config/prompts/comment/comment-agent.md

config/prompts/review/README.md
  -> config/prompts/pr-review/README.md

config/prompts/review/router.md
  -> config/prompts/pr-review/router.md

config/prompts/review/correctness.md
  -> config/prompts/pr-review/review-correctness.md

...其余 specialist

config/prompts/review/judge.md
  -> config/prompts/pr-review/judge.md

src/flows/registry.ts
config/flows/comment.yml
config/flows/pr-review.yml
test/fixtures/workflows/comment-v2.yml
test/fixtures/workflows/pr-review-v2.yml
相关 compiler/runtime/docs tests
```

### Prompt ID 映射

```text
comment-reply       -> comment-agent
review-router       -> router
review-correctness  -> review-correctness
review-compatibility-> review-compatibility
review-tests        -> review-tests
review-security     -> review-security
review-performance  -> review-performance
review-documentation-> review-documentation
review-duplication  -> review-duplication
review-judge        -> judge
```

Result contract ID 不改，例如 `comment-reply@1`。

### 测试

- registry 中所有 prompt ID 唯一。
- 每个 Flow 的 prompt reference 都能解析。
- 旧 `config/prompts/review/` 路径不再被引用。
- `docs:generate` 输出新路径。
- flow compiler/runtime 定向测试。

### 验收

- `bun run docs:generate` 无漂移。
- `bun run docs:check`、typecheck、定向 tests 通过。
- 无 Flow 行为变化。

## 4. Commit 2 · Backend 身份与 Fake Runtime 基础

### 目标

让 `fake` 成为完整可选 backend，但 hosted workflow selector 仍只暴露真实 backend。

### 写集

```text
base-action/src/contracts/schemas.ts
base-action/src/backends/registry.ts
src/flows/schema.ts
src/flows/node-environment.ts
src/managed-agent.ts
src/providers/model-routing.ts
action.yml
相关 backend/model/settings tests
```

### 实现

- `BackendId` 增加 `fake`。
- `AGENT_BACKENDS`、`ManagedAgentBackend`、`NodeBackend` 增加 `fake`。
- managed runtime 增加 `builtin` 类型。
- Fake pin：
  - version：`local-fake@1`
  - 无 npm package；
  - 无 credential；
  - 不启动 gateway。
- Fake 模型固定为 `fake/local`，其他模型输入 fail closed。
- `action.yml` 描述包含 `fake`。
- GitHub workflow backend selector 保持三个真实 backend。
- 所有 exhaustive record 增加 Fake 条目。

### 测试

- settings 解析：`backend=fake`、模型 `fake/local`。
- 非 `fake/local` 模型被拒绝。
- managed backend exhaustive map 测试。
- hosted workflow 文本测试确认 selector 不含 `fake`。
- shared `run()` 解析允许 `fake`。

### 验收

- `fake` 不安装 npm package、不读 key、不建 gateway。
- 真实 backend 行为不变。
- typecheck、定向 tests、workflow hardening 通过。

## 5. Commit 3 · Fake Directive 与 Fake CLI

### 目标

实现可独立测试的 Fake CLI 和严格 directive schema。

### 写集

```text
base-action/src/backends/fake/index.ts
base-action/src/backends/fake/adapter.ts
base-action/src/backends/fake/cli.ts
base-action/src/backends/fake/directive.ts
base-action/src/backends/fake/events.ts
base-action/src/backends/fake/types.ts
base-action/test/backends/fake/*.test.ts
```

### Directive 契约

```text
<local-fake-backend version="1">
node: review-correctness
steps:
  - kind: workspace
    tool: Read
    arguments:
      file_path: /agent/diff/changes.diff
  - kind: sleep
    durationMs: 1000
  - kind: result
    tool: submit_result
    arguments:
      items: []
</local-fake-backend>
```

限制：

- prompt <= 64 KiB；
- steps <= 128；
- `node` 必须等于当前 `stageId`；
- 只允许 `kind: workspace | result | sleep`；
- workspace tool 只允许 `Read`、`Glob`、`Grep`；
- result tool 只允许 `submit_result`、`update_result`；
- 未知字段 fail closed；
- sleep 单次 <= 60 秒，每节点累计 <= 120 秒；
- tool error 记录失败事件后继续后续 steps；
- 所有 steps 结束后正常退出，由 Host finalize。

### 测试

- directive schema 正反向测试。
- Read/Glob/Grep 参数校验。
- Result MCP tool name 校验。
- sleep 上限、累计上限、取消和 deadline。
- tool 失败后继续。
- 非法 kind/tool/字段/超限失败。
- Fake CLI 事件序列。

### 验收

- Fake CLI 只通过 MCP 工具和 Result MCP 行动。
- 不直接写节点 output、meta 或 GitHub。
- 定向 tests、typecheck、format 通过。

## 6. Commit 4 · Managed Fake Backend 组合

### 目标

把 Fake CLI 接入真实 managed isolation、prompt、mount 和 Result MCP 生命周期。

### 写集

```text
src/managed-agent.ts
base-action/src/runtime/*
base-action/src/backends/fake/*
test/managed-agent*.test.ts
test/node-environment.test.ts
```

### 实现

- 提取可注入的 Host-owned managed backend factory。
- Fake backend 使用 `builtin` runtime。
- 不安装 provider package。
- 不解析 provider credential。
- 不创建 gateway。
- 复用：
  - task root；
  - HOME/TMPDIR；
  - head/base/diff/context mounts；
  - workspace MCP 配置；
  - Result MCP stdio bridge 和 socket；
  - signal、timeout、cleanup、diagnostics。
- Fake CLI 在 Bubblewrap 内运行。
- 报告 `backend: fake`、`cliVersion: local-fake@1`。

### 测试

- Fake backend 组合不调用安装逻辑。
- 无 credential env。
- Linux/Bubblewrap probe。
- Result MCP bridge 可达。
- cancellation 和 cleanup。
- 真实 backend 组合不回归。

### 验收

- Fake backend 可以执行一次空白/最小 directive turn。
- 生产真实 backend 单测继续通过。
- WSL/Linux 定向 managed-agent tests 通过。

## 7. Commit 5 · Test Harness、Snapshot 与 Fake Octokit

### 目标

建立 `flow + case` 驱动的本地 harness，但不加入完整业务 case。

### 写集

```text
test/e2e/run-local.ts
test/e2e/local-workflow-runner.ts
test/e2e/scenario.ts
test/e2e/scenario-runner.ts
test/e2e/snapshot-fixture.ts
test/e2e/fake-prompt.ts
test/e2e/fake-octokit.ts
test/e2e/fake-graphql.ts
test/e2e/recording.ts
test/e2e/assertions.ts
package.json
相关 harness tests
```

### 实现

- 命令：

```text
bun run e2e:local --flow pr-review --case one-finding
```

- 从 `test/e2e/scenarios/<flow>/<case>.ts` 加载 Scenario。
- 校验 Scenario 只有 `flow`、`case`、event、fixture、expect。
- 校验：

```text
test/e2e/prompts/<flow>/<case>/<node-id>.txt
```

覆盖真实 FlowPlan 中所有 Agent node ID，且没有额外文件。

- Prompt wrapper：
  - 读取生产 prompt；
  - 计算 SHA-256；
  - 使用 `flow + case + stageId` 读取 Fake prompt；
  - 记录 provenance；
  - 替换 `options.prompt`。
- `snapshot-fixture.ts` 构造 head/base/diff。
- Fake Octokit 记录 calls，并支持失败注入。
- Fake GraphQL 未使用时明确失败。
- `run()` 注入：
  - `createOctokit`；
  - `runWorkflow`；
  - policy checker fakes；
  - `RUNNER_TEMP`、`GITHUB_OUTPUT`、`GITHUB_STEP_SUMMARY`。
- 写 `report.json`、prompt provenance、GitHub calls 和 diagnostics。

### 测试

- `--flow` / `--case` 解析。
- Scenario 非法规格失败。
- prompt 缺失、额外文件、symlink、超大文件失败。
- production prompt hash 稳定。
- fake prompt hash 和 provenance 正确。
- Fake Octokit 未知方法失败。
- snapshot 路径只读。
- 无真实 token、无网络。

### 验收

- harness 可启动并执行到第一个 Agent node。
- `bun run e2e:local --flow ... --case ... --keep` 产出完整目录。
- 定向 tests、typecheck、format 通过。

## 8. Commit 6 · Comment Flow E2E

### 目标

完成第一条端到端生产 Flow。

### 写集

```text
test/e2e/scenarios/comment/success.ts
test/e2e/prompts/comment/success/comment-agent.txt
test/e2e/fixtures/events/issue-comment*.json
test/e2e/fixtures/repositories/*
test/e2e/assertions.ts
```

### 场景

- Issue comment 路由到 `comment`。
- PR 普通 `@agent` 评论路由到 `comment`。
- Fake Agent：
  - 可选 Read/Glob/Grep；
  - 可选 sleep；
  - submit `comment-reply@1`。
- 真实 `GitHubReplyPublisher` 使用 Fake Octokit。
- 断言：
  - 一次 `issues.createComment`；
  - reply body 正确；
  - hidden marker/head 字段符合当前 publisher；
  - 无意外 GitHub 方法。

### 验收

```text
bun run e2e:local --flow comment --case success
```

- run status succeeded；
- publication status published；
- artifact 无 sentinel credentials；
- prompt provenance 正确。

## 9. Commit 7 · PR Review 正向 E2E

### 目标

运行完整生产 PR review graph。

### 写集

```text
test/e2e/scenarios/pr-review/one-finding.ts
test/e2e/scenarios/pr-review/no-findings.ts
test/e2e/prompts/pr-review/one-finding/*
test/e2e/prompts/pr-review/no-findings/*
test/e2e/fixtures/repositories/buggy-first-value/*
```

### one-finding

- Router 选择 Correctness + Tests。
- 两个 Specialist 走独立 Result MCP。
- Normalizer 合并候选。
- Judge 接受一个 finding。
- Report compiler 生成 `pr-review-report@1`。
- 真实 publisher 调用一次 `pulls.createReview`。
- 断言 `COMMENT`、head SHA、inline finding、无 APPROVE/REQUEST_CHANGES。

### no-findings

- Router 仍产生有效计划。
- Specialist/Judge 返回空 findings。
- 真实 publisher 仍发布一条 summary-only COMMENT review；
- indingCount 为 0，inline comments 为空；
- 验证空 findings 路径不会跳过真实 publish 节点。
- 验证零 finding 路径没有错误。

### 验收

```text
bun run e2e:local --flow pr-review --case one-finding
bun run e2e:local --flow pr-review --case no-findings
```

- Router/Specialist/Judge 节点集合与真实 FlowPlan 一致。
- 不应执行的 Specialist 被 skipped。
- artifact、Call 记录和 prompt provenance 完整。

## 10. Commit 8 · PR Review 失败、Resume 与 Stale E2E

### 目标

覆盖恢复、失败和发布竞争路径。

### 写集

```text
test/e2e/scenarios/pr-review/invalid-result.ts
test/e2e/scenarios/pr-review/resume.ts
test/e2e/scenarios/pr-review/stale-head.ts
test/e2e/prompts/pr-review/invalid-result/*
test/e2e/prompts/pr-review/resume/*
test/e2e/prompts/pr-review/stale-head/*
```

### 场景

- missing-result：
  - 第一轮无 result；
  - Host 自动 resume 一次；
  - 第二轮重复相同 Fake 行为；
  - 最终失败；
  - resumeCount 为 1。
- invalid-item：
  - 同样重复一次并最终失败。
- tool error：
  - tool 失败记录后继续；
  - 后续 update/submit 可影响最终结果。
- stale head：
  - publisher 在写入前检测 head 改变；
  - 返回 `skipped-stale`；
  - 不创建 review。
- 403/429/ambiguous response：
  - 错误分类和 artifact 记录正确。

### 验收

- 每个 negative case 在预期 phase 失败。
- 不产生意外 review、comment、branch write 或 merge。
- resume 不创建额外 prompt 文件。
- diagnostics 包含失败 phase、node、attempt、resume count 和 MCP error。

## 11. Commit 9 · CI、文档与最终验收

### 目标

把本地实现接入仓库验证和文档，完成最终审计。

### 写集

```text
package.json
.github/workflows/managed-agent-tests.yml
scripts/generate-docs.ts
docs/guides/development-environment.md
docs/design/*
docs/workflows/*
docs/design/testing/local-fake-backend.md
docs/guides/local-fake-e2e-wsl.md
相关 generated docs tests
```

### 实现

- 添加稳定脚本：

```text
bun run e2e:local --flow comment --case success
bun run e2e:local --flow pr-review --case one-finding
```

- 单元测试进入 `managed-agent-tests.yml`。
- 新增 Linux `fake-e2e` CI job：
  - 安装 Bubblewrap；
  - 无真实 provider secret；
  - 运行 Fake E2E；
  - 上传 local-e2e artifacts。
- 更新开发环境指南。
- 更新 prompt 路径、registry ID、generated docs。
- 增加路径守卫：
  - 当前文档不得引用旧 `config/prompts/review/`；
  - hosted workflow selector 不得包含 `fake`。
- 增加 design consistency test。

### 最终门禁

```text
bun test
bun run typecheck
bun run format:check
bun run docs:generate
bun run docs:check
python .github/scripts/check_workflow_hardening.py
git diff --check
```

WSL：

```text
bun run e2e:local --flow comment --case success
bun run e2e:local --flow pr-review --case one-finding
bun run e2e:local --flow pr-review --case invalid-result
bun run e2e:local --flow pr-review --case resume
bun run e2e:local --flow pr-review --case stale-head
```

### 最终 Definition of Done

- Hosted workflow 不能选择 `fake`。
- 本地 `run()` 可以执行 Fake backend。
- config prompt 新路径和 ID 全部生效。
- production flow topology 未复制。
- Fake prompt 文件完整、严格校验、有 provenance。
- workspace tools、Result MCP、sleep 行为符合设计。
- tool error 继续执行，不崩。
- resume 重复相同行为并在第二次失败后终止。
- publish 节点和 publisher 为真实实现，Fake Octokit 调用可断言。
- 本地 snapshot 边界有文档且不声称 hosted acceptance。
- 所有 artifact 无凭据泄漏。
- 所有本地和 WSL 门禁通过。

## 12. 最终统一 PR 交付

9 个 commit 全部完成并通过门禁后：

- 分支建议：`codex-local-fake-backend`；
- 基于 `codex`；
- 只创建一个 draft PR；
- 不创建中间 PR；
- 每个 commit 保持独立、可回滚；
- PR 描述汇总 9 个 commit 的范围、测试证据和未覆盖项。

建议 PR 标题：

```text
feat: add local fake backend and WSL E2E harness
```

PR 描述至少包含：

- production Flow 仍由 `config/flows/` 驱动；
- hosted workflow 不允许 `fake`；
- Fake prompt 路径和 ID 迁移；
- Fake CLI 支持的 workspace/result/sleep 行为；
- Fake Octokit 和本地 snapshot 边界；
- WSL 命令与实际结果；
- 未覆盖的 hosted、provider、真实 snapshot 和成功 resume。

## 13. 最终验收矩阵

| 能力                          | 覆盖 Commit            | 验收方式                     |
| ----------------------------- | ---------------------- | ---------------------------- |
| config prompt 路径/ID         | Commit 1               | registry/compiler/docs tests |
| fake backend 类型与模型       | Commit 2               | settings/backend tests       |
| directive schema              | Commit 3               | parser tests                 |
| workspace tools               | Commit 3、Commit 6/7   | Fake CLI + WSL E2E           |
| Result MCP                    | Commit 3、Commit 7     | WSL E2E                      |
| sleep                         | Commit 3、Commit 8     | unit + WSL E2E               |
| tool error 继续               | Commit 3、Commit 8     | unit + WSL E2E               |
| managed isolation             | Commit 4               | Linux tests                  |
| prompt replacement/provenance | Commit 5               | harness tests                |
| Fake Octokit                  | Commit 5、Commit 6/7/8 | publisher E2E                |
| comment flow                  | Commit 6               | WSL E2E                      |
| PR review 正向                | Commit 7               | WSL E2E                      |
| resume/失败/stale             | Commit 8               | WSL E2E                      |
| CI/docs/final                 | Commit 9               | full gates                   |

## 14. 非目标

- hosted Fake backend。
- 真实 provider、CLI、gateway 或 credential。
- 真实 GitHub fetch/materialization。
- HTTP Fake GitHub server。
- `act`。
- “第一次失败、第二次成功”的成功 resume。
- workflow-level retry。
- 实际并行调度。
