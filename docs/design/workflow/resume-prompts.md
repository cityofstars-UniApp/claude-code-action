# Configurable agent resume prompts

> 状态：**confirmed**（Issue #155：<https://github.com/cityofstars-UniApp/claude-code-action/issues/155>）。
> 本文是已确认的目标契约，尚未实现。实现落地前，当前运行时行为仍以 [Result store and Context](result-store-and-context.md) 和 [Node state](node-state.md) 为准；实现 PR 必须同步更新这些 current-contract 文档及生成文档。

## 1. 目标

当前声明式 workflow 只对 Result MCP finalize 的 `missing-result` / `invalid-item` 自动 resume，且两者共用一份写死在 `workflow-production-runtime.ts` 的通用 `RESUME_PROMPT`。`implement` / `implement-pr` 在 Host seal 阶段出现 `UNCOMMITTED_CHANGES` 时，还会在进入现有 finalize resume 路径之前直接失败并清理工作区，导致长时间运行后无法通过一次修正继续完成。

本设计把 resume 变成**按 agent node、按稳定错误码配置、提示词可审计、总次数有硬上限**的契约，使 Agent 能在同一 attempt/session/worktree 内修正收尾契约错误，同时保持现有授权、沙箱、凭据隔离、发布所有权和 fail-closed 行为。

## 2. 关键术语与边界

恢复语义必须保持三种不同机制，不能混用：

1. **Resume**：复用同一 node attempt、同一 agent session、同一 Result MCP draft/socket 和同一 worktree；只追加一个修正 turn，不增加 attempt index。
2. **Node retry**：创建新 attempt 和新环境，从 base 重新执行节点。它不适合 `UNCOMMITTED_CHANGES`，因为会丢失原 session 和未提交工作。
3. **Publication recovery**：不重新运行 Agent，使用已封存分支、tracking receipt 和 PR description artifact 完成或恢复发布。现有 `ImplementationPublisher` 的 `branch-pushed` / `published` 恢复路径属于这一类。

本设计只扩展 Resume；不启用生产 node retry/backoff，也不重做 publication recovery。

## 3. 当前基线

- `WorkflowRuntime.runAgentAttempt` 在 `resultLifecycle.finalize` 抛出 `ResultServiceError` 且错误码为 `missing-result` 或 `invalid-item` 时，最多自动 resume 一次；`NodeResultMcpLifecycle.execute` 中还有一份等价但独立的实现。
- 两份实现都复用 session/draft/socket，并在 `workflow-production-runtime.ts` 中追加硬编码的通用 `RESUME_PROMPT`；没有按错误类型或 node 配置提示词。
- `WorkflowRuntimeOptions` 有 `maxAttempts` / `retryPolicy` 的通用能力，但生产 runtime 没有配置，且没有 flow DSL 配置。
- `implement` / `implement-pr` 的 `sealAfterAgent` 在 `makeAgentExecutor.execute` 内、`resultLifecycle.finalize` 之前运行。`seal` 抛出的 `ImplementationGitError` 被包装为 `WorkflowRuntimeError(..., retryable=false)`，所以 `UNCOMMITTED_CHANGES` 不会到达当前 `canResumeFinalize`。
- `UNCOMMITTED_CHANGES` 失败后 tracking comment 记录 `failed/capture`，没有远端分支或 draft PR；手动重跑从 base 重新开始。
- GitHub PR review publisher 自身的 HTTP `retryWithBackoff` 是发布 API 重试，不是 Agent resume；不在本设计中改变。
- 发布失败后已有分支和 PR 描述 artifact 的同 trigger 恢复仍由 `ImplementationPublisher` / `recoverImplementationWorkflow` 处理；不在本设计中改变。

## 4. 已确认决策

### D01 · 分开 Resume、Node retry 和 Publication recovery

保持三种机制独立；`UNCOMMITTED_CHANGES` 必须走 Resume，不得通过整节点新 attempt 重做。

### D02 · 第一版可 resume 错误码

第一版只启用：

| 错误码                | 允许的节点                                      | 说明                                                            |
| --------------------- | ----------------------------------------------- | --------------------------------------------------------------- |
| `RESULT_MISSING`      | 所有 agent node                                 | Host finalize 没收到 Result MCP item；对应内部 `missing-result` |
| `RESULT_INVALID`      | 所有 agent node                                 | Host finalize 拒绝提交的 item；对应内部 `invalid-item`          |
| `UNCOMMITTED_CHANGES` | 仅 `workspace-write` 且带 `shell` 的 agent node | Host seal 检测到 staged、unstaged 或非 ignored untracked 改动   |

每个 node attempt 最多自动 resume **一次**（`maxResumes: 1`，所有错误合计共享这个预算）。

以下错误第一版不通过提示词自动 resume：

- `RESULT_EXECUTION_FAILED`、`RESULT_INTERNAL`：节点级临时执行失败，不是同一个有效 session 的收尾修正问题；保留给以后的 node retry 设计。
- `RESULT_LIMIT_EXCEEDED`：可作为以后按节点显式 opt-in 的候选。
- `INVALID_COMMIT_HISTORY`：可能涉及重写历史或破坏性 Git 操作；第一版仅在同一 attempt 内不自动恢复；如需支持，必须单独评审提示词和边界。
- `PUBLICATION_POLICY_VIOLATION`、`TASK_CONFLICT`、`BRANCH_PUSH_FAILED`、`PR_PUBLICATION_FAILED`：安全/发布问题，不能靠模型提示词“修到通过”；使用 fail closed、publication recovery 或人工处理。
- 授权、plan、base 错误（`UNAUTHORIZED_TRIGGER`、`WRITE_POLICY_DISABLED`、`PLAN_REQUIRED`、`PLAN_NOT_FOUND`、`PLAN_STALE`、`BASE_NOT_FOUND`、`BASE_REWRITTEN`）、取消和超时：不自动 resume。

`RESULT_EXECUTION_FAILED` 等错误在代码里即使带有 `retryable` 标记，也不代表生产 runtime 会重试；本设计不把 node retry 配置和 resume 配置混为一谈。

### D03 · 按 agent node 配置，提示词引用注册资源

在 `config/flows/*.yml` 的 agent node 下增加可选 `resume`：

```yaml
resume:
  maxResumes: 1
  prompts:
    RESULT_MISSING: implement-resume-missing-result
    RESULT_INVALID: implement-resume-invalid-result
    UNCOMMITTED_CHANGES: implement-resume-uncommitted-changes
```

规则：

- `maxResumes` 可选，默认 1，第一版只允许 0 或 1；它是该 node attempt 所有可 resume 错误合计的总预算。
- `prompts` 必须是至少一项的映射，key 是稳定的 **node error code**（不是 Result MCP 内部的 `missing-result` 小写码），value 是已注册 prompt resource ID。
- resume prompt 文件放在 `config/prompts/resume/`，通过 `WORKFLOW_REGISTRY.prompts` 注册，并在编译阶段解析成 `{ id, path }` 进入 workflow plan。
- 编译/校验必须拒绝：未知或不在本节点允许列表内的错误码、未注册的 prompt ID、空的 `prompts`、`UNCOMMITTED_CHANGES` 用于只读或没有 `shell` 的节点、以及重复/无效配置。
- 没有为某错误配置映射时，该错误不自动 resume；不保留隐藏的硬编码 fallback。
- 为保持当前 `RESULT_MISSING` / `RESULT_INVALID` 自动 resume 行为，现有 flow 的相应 agent node 必须显式补充这两个映射。多个 node 可以复用同一 prompt resource ID。

编译后的 `WorkflowAgentNodePlan.agent` 增加不可变的 `resume` 配置：预算和已解析的 prompt `{ id, path }`。运行时不得从未声明的路径临时读取任意提示词。

### D04 · 提示词资源与 resume turn 组合

每个可 resume 错误使用独立 prompt 文件；文件内容只包含该错误需要的修正指令。推荐示例：

**`RESULT_MISSING`**

```text
Host 没有收到 Result MCP item。请调用 submit_result 提交且仅提交一个符合当前 contract 的 item；不要只把结果写在终端输出中。
```

**`RESULT_INVALID`（`implement-pr` 版本）**

```text
Host 在 finalize 阶段拒绝了提交结果。请阅读 Result MCP 返回的 validation issues，修正并更新结果。若有代码改动，必须提供 prTitle 和非空的 prBody；prBody 必须按顺序包含 ## Motivation、## Changes、## Testing，且 Motivation 中恰好有一个 Fixes #N。不要重复已完成且已经提交的实现工作。
```

**`UNCOMMITTED_CHANGES`**

```text
Host 检测到工作区存在未提交变更。请运行 git status --porcelain，检查并保留应提交的改动，用逻辑 commit 提交；移除不应保留的未跟踪文件；如需要请重新运行测试；确认 git status --porcelain 为空后再提交或更新 Result MCP item。不要 push 或创建 PR。
```

Resume turn 的输入由 Host 组合：

1. 固定 Host 头部（包含规范化后的错误码）；
2. 该 node/错误配置的 resume prompt 文件内容；
3. 适用时，追加 Host 生成、已脱敏并有长度上限的错误详情（例如 Result MCP validation issues，或有界的 dirty path 列表）。

不要默认重发完整的原始任务 prompt；同一 session 已经保留原始任务和先前工具上下文。错误详情不能包含原始 prompt、凭据、完整结果正文或无界仓库内容。

`UNCOMMITTED_CHANGES` 的 dirty path 列表必须脱敏并限制条数/长度，写入 diagnostics；是否在 resume prompt 中附加该列表由 Host 决定，至少应提供足够信息让 Agent 自己运行 `git status --porcelain`。

### D05 · Runtime 生命周期、seal 顺序与清理

当前 `sealAfterAgent` 必须在生产实现中从 `makeAgentExecutor.execute` 的内部副作用，改为 runtime 可见的 post-turn validation，顺序为：

```text
Agent turn 完成
  -> implementation seal / clean-worktree 检查（仅 worktree flow）
  -> Result MCP finalize
  -> 提交 canonical output
```

resume 决策流程：

```text
贷款剩余预算 > 0
  -> 归一化当前错误为 node error code
  -> 查找 node.agent.resume.prompts[code]
  -> 未配置 / 非可恢复错误 / 无有效 session / backend 不匹配 /
     signal 已中止 / deadline 已过期：不 resume，失败并清理
  -> 打开同一 Result MCP lifecycle 的 resume turn
  -> 发送 Host 头部 + 配置的 resume prompt + 有界错误详情
  -> 再次执行 Agent turn，然后重新 seal、重新 finalize
  -> 第二次失败：终止 node 并清理，不再 resume
```

不可放宽的运行时规则：

- 判定为可 resume 之前，不得写入 terminal `failed` meta，不得清理 stage/worktree/session/draft/socket。
- resume 复用原 attempt index、session、draft、socket、worktree；不创建新 attempt，不增加 diagnostics attempt 目录。
- 每次 resume turn 前仍执行现有授权和 base/freshness 校验；resume 后先让旧 sealed candidate 失效，再重新 seal。
- 每次 resume turn 仍受原 workflow deadline、cancellation signal、sandbox、路径限制和脱敏规则约束。
- 只有最终失败或成功后需要清理时，才释放 stage/worktree/session/draft/socket。
- 若 seal 已经成功但后续 Result MCP finalize 失败并需要 resume，resume turn 结束后仍必须重新 seal；不能复用 resume 前的 candidate。
- 不能通过 Host 自动 `git add` / `git commit` 或丢弃 Agent 改动来“修复” `UNCOMMITTED_CHANGES`；提交边界仍由 Agent 负责。

### D06 · 诊断与可观测性

- 记录 `resumeCount`、原始/规范化错误码、选中的 prompt ID，以及每次 resume turn 的开始/成功/失败结果。
- 对 `UNCOMMITTED_CHANGES` 记录 bounded、redacted 的 dirty path 信息；不记录原始 prompt、凭据、headers、完整结果正文或无界路径。
- 不改变现有诊断 artifact 目录规则：resume 复用 attempt-1 diagnostics；node retry（将来）才使用新 attempt 目录。
- 诊断应足以区分“未配置即不 resume”、“预算耗尽”、“session 不可用”和“resume 后再次失败”。

### D07 · 兼容与文档收口

- 保持现有 Result MCP、workflow DSL 的 strict 校验和现有 Caller/Action 接口；resume 是 flow 内部配置，不增加公共 Action 输入或输出。
- 不改变 owner-only trigger、frozen plan、write policy、fork guard（已允许 fork 仓库但继续拒绝 PR/非 Issue 上下文）、Host-owned Git/PR publication 或 sandbox 边界。
- 收敛或测试证明以下两处 resume 逻辑等价：`NodeResultMcpLifecycle.execute` 与 `WorkflowRuntime.runAgentAttempt`；不允许两层长期保留不同语义。
- 实现落地时更新：
  - `docs/design/workflow/result-store-and-context.md`（从“只处理 missing-result/invalid-item”改为新的配置化 resume 契约）；
  - `docs/design/workflow/result-mcp.md`（resume turn、错误详情和结果 draft 生命周期）；
  - `docs/design/decisions/decision-log.md` D03（标注被 Issue #155 扩展）；
  - `config/README.md` 和受影响 `docs/workflows/*.md` 的生成内容；
  - 相关生成 schema（如 flow DSL/compiler schema 有变化）及生成文档。
- `docs/history/` 不改写。

## 5. Flow 配置示例

`implement-pr` 的 `implement` agent 示例：

```yaml
resume:
  maxResumes: 1
  prompts:
    RESULT_MISSING: implement-resume-missing-result
    RESULT_INVALID: implement-resume-invalid-result
    UNCOMMITTED_CHANGES: implement-resume-uncommitted-changes
```

`implement` flow 的实现节点同样配置 `UNCOMMITTED_CHANGES`。`comment` 和 `pr-review` 的现有 agent node 若要保持当前自动 resume 行为，必须显式映射 `RESULT_MISSING` 和 `RESULT_INVALID`；可按需要复用通用或角色专用 prompt resource。任何 node 都不应依赖代码内默认 `RESUME_PROMPT`。

## 6. 错误分类汇总

| 错误类别                                                                                       | 第一版行为                                                       | 后续机制                                |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------- |
| `RESULT_MISSING`、`RESULT_INVALID`                                                             | 配置后，同 attempt 自动 resume 一次                              | 保持可配置提示词                        |
| `UNCOMMITTED_CHANGES`                                                                          | `implement` / `implement-pr` 配置后，同 attempt 自动 resume 一次 | 可在提示词中继续细化收尾要求            |
| `RESULT_EXECUTION_FAILED`、`RESULT_INTERNAL`                                                   | 不自动 resume                                                    | 单独设计有界 node retry                 |
| `RESULT_LIMIT_EXCEEDED`、`INVALID_COMMIT_HISTORY`                                              | 不自动 resume                                                    | 可逐个评审后显式 opt-in                 |
| `PUBLICATION_POLICY_VIOLATION`、`TASK_CONFLICT`、`BRANCH_PUSH_FAILED`、`PR_PUBLICATION_FAILED` | 不通过 Agent prompt resume                                       | fail closed 或既有 publication recovery |
| 授权、plan、base、取消、超时                                                                   | 不自动 resume                                                    | 修正输入、人工重触发或取消处理          |

## 7. 实现影响面（供实现 PR 使用）

主要 candidate 文件：

- `src/flows/workflow-schema.ts`：agent node `resume` schema 和编译期/资源校验。
- `src/flows/workflow-plan.ts`：compiled resume prompt 引用与预算。
- `src/flows/workflow-compiler.ts`：解析、校验 prompt resource ID，生成 plan。
- `src/flows/registry.ts`：注册 resume prompt resources（及必要文档元数据）。
- `src/flows/workflow-runtime.ts`：统一的 resume 决策、预算、session/backend 校验、attempt 生命周期；不要只在 `canResumeFinalize` 增加字符串判断。
- `src/flows/node-result-mcp.ts`：收敛/对齐现有 `missing-result` / `invalid-item` resume 路径。
- `src/flows/workflow-production-runtime.ts`：删除硬编码 `RESUME_PROMPT` 的默认路径；按选中的 prompt 构建 resume turn；将 implementation seal 检查纳入 runtime-visible post-turn validation。
- `src/flows/implementation-run.ts` / `src/flows/implementation-git.ts`：提供可寻址的 seal/dirty 状态信息（有界、脱敏），不改变 Host-owned commit/push 边界。
- `src/managed-agent.ts` 及必要时 backend adapters：确保 resume turn 的 prompt/session 语义一致。
- `config/flows/*.yml`、`config/prompts/resume/*.md`、`config/README.md`：显式配置与生成文档。
- `docs/design/workflow/result-store-and-context.md`、`result-mcp.md`、`docs/design/decisions/decision-log.md`：实现后同步更新。

测试至少覆盖：

- schema/compiler：合法映射、未知错误码、未注册 prompt、空映射、只读/shell 限制、compiled plan 的 prompt path 和预算。
- runtime：`RESULT_MISSING`、`RESULT_INVALID`、`UNCOMMITTED_CHANGES` 的 resume 成功；未配置错误不 resume；预算耗尽；session/backend 不匹配；取消/deadline；resume 后第二次失败清理；无 terminal failure 提前写入。
- implementation：seal 在 result finalize 之前；resume 后重新 seal；dirty path 脱敏；不产生分支/PR 直到成功；授权/base 重新校验。
- Fake Backend E2E：第一轮留下未提交改动，resume prompt 促使 Agent commit/清理，随后 result finalize 和 draft PR 发布成功。
- WSL：按 `docs/guides/local-fake-e2e-wsl.md` 跑受影响 `implement` / `implement-pr` 场景，并覆盖新增 uncommitted-changes resume 场景。
- 文档/hardening/format/full `bun test`/typecheck/diff check。

## 8. 验收条件

1. `resume` 配置按 agent node 解析到 compiled plan，未知错误码/未注册 prompt/不合法节点能力在编译期失败。
2. V1 三个错误码在配置且预算剩余时可触发一次同 attempt/session/draft/socket/worktree 的 resume，并使用对应 prompt。
3. resume turn 不重发完整基础 prompt；使用 Host 头部 + 配置 prompt + 有界脱敏错误详情。
4. `UNCOMMITTED_CHANGES` 的 seal 检查位于 runtime 可见的 post-turn validation 中；resume 后重新 seal，再 finalize Result MCP；第二次失败或预算耗尽会清理且不发布分支/PR。
5. 未配置、不可恢复、无 session/backend 不匹配、取消、过期 deadline 与预算耗尽均不自动 resume。
6. 既有 `RESULT_MISSING` / `RESULT_INVALID` 行为通过显式 flow 配置保持并有回归测试。
7. 两处旧 resume 逻辑已收敛或由测试证明等价；诊断记录 resume 次数、错误码、prompt ID 和 bounded 结果。
8. Fake Backend（含新 resume E2E）、WSL E2E、full Bun tests、typecheck、docs generate/check、workflow hardening、format、diff check 通过；不把本地/WSL 证据冒充 hosted acceptance。

## 9. 已拒绝或不采用的方案

- **Host 自动 commit/clean dirty worktree**：会隐藏 Agent 未遵守契约，并让 Host 代替 Agent 决定提交边界；拒绝。
- **把 `UNCOMMITTED_CHANGES` 当作整节点 retry**：会丢弃 session、worktree 和已完成实现，成本高且不保留上下文；拒绝。
- **按错误无限/多次 resume**：一次实现可能已运行 20 多分钟，必须有总预算；拒绝。
- **在 flow YAML 内直接写 inline prompt 字符串**：绕过 prompt registry、审查和生成文档；拒绝。
- **对安全/策略/授权错误自动 resume**：不能把 fail-closed 边界交给模型修复；拒绝。
- **继续保留隐藏的硬编码 resume fallback**：会使 flow 行为不可审计，无法实现按错误配置；拒绝。
