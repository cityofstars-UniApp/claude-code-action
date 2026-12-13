# Declarative Workflow Implementation Backlog

> Status: historical implementation record. The PR sequence below was used to deliver the declarative runtime; current behavior is defined by the code and tests.
>
> 设计总览：[README.md](../../design/README.md)

## 1. Delivery strategy

实现采用“先构建 v2 能力，最后一次性切换 public flow”的顺序：

```text
schema / state / IPC / context / transforms
  -> scheduler runtime
  -> publication / diagnostics
  -> v2 flow definitions and trigger binding
  -> legacy removal
  -> workflow pin uplift
  -> hosted acceptance
```

在最后 cutover 之前，旧 production path可以继续运行。禁止在生产路径中增加 v1/v2 runtime feature flag 或 dual-run。

每个 PR 必须：

- 有独立、可审查的边界；
- 更新对应设计或生成的 schema；
- 增加确定性测试；
- 运行定向测试、typecheck 和 formatting；
- 不混入无关清理；
- 在完整门禁后再进入下一个高风险阶段。

## 2. PR sequence

### PR 1 · Workflow schema and compiler foundation

目标：

- 引入 Zod workflow shape；
- 生成 checked-in `workflow.schema.json`；
- 实现 intrinsic `superRefine`；
- 实现 registry-aware compiler；
- 实现结果引用、condition AST、依赖推导和拓扑排序；
- 输出不可变 `WorkflowPlan`。

范围：

```text
src/flows/workflow-schema.ts
src/flows/workflow-compiler.ts
src/flows/workflow-plan.ts
src/flows/registry.ts
scripts/generate-workflow-schema.ts
test/workflow-schema.test.ts
test/workflow-compiler.test.ts
```

验收：

- schema drift test；
- duplicate node、missing dep、cycle、unknown ref；
- all-when dependency extraction；
- nodeStatus dependency；
- `head/base/diff/worktree` scope validation；
- one canonical output and derived graph；
- stable topo order；
- compiler 无副作用。

依赖：无。

---

### PR 2 · Node meta and ResultStore

目标：

- 实现 NodeMeta Zod contract；
- 生成 `node-meta.schema.json`；
- 实现 node directory lifecycle；
- 实现 canonical/derived output 持久化；
- 实现 digest/bytes/limits/permissions；
- 实现 NodeResult read model。

范围：

```text
src/flows/node-meta.ts
src/flows/node-result-store.ts
scripts/generate-node-meta-schema.ts
test/node-meta.test.ts
test/node-result-store.test.ts
```

验收：

- pending/ready/running/terminal transitions；
- revision 单调递增；
- atomic meta replace；
- canonical 唯一性；
- derived 无环；
- skipped/failed output 规则；
- symlink/missing/digest/bytes/integrity checks；
- terminal output 只读；
- retry 不覆盖 terminal output。

依赖：PR 1。

---

### PR 3 · Result MCP v2

目标：

- 按 node 创建独立 ResultDraft、socket 和 validator；
- 只暴露 `submit_result` / `update_result`；
- submit 时立即验证；
- Host-owned finalize；
- one resume，仅处理 `missing-result` / `invalid-item`；
- trusted connection authorizer 默认 deny。

范围：

```text
src/mcp/result-draft.ts
src/mcp/result-broker.ts
src/mcp/result-ipc.ts
src/flows/node-result-mcp.ts
test/result-mcp-v2.test.ts
test/result-ipc-v2.test.ts
```

验收：

- item、result、limit、contract validation；
- replace/withdraw；
- exactly-one summary/report；
- resume 复用 same attempt/session/socket/draft；
- disconnect 不 finalize；
- 跨 node socket 不可访问；
- diagnostics metadata 不含 item/prompt/headers/credentials。

依赖：PR 1、PR 2。

---

### PR 4 · Context compiler and isolated environment

目标：

- 编译 `NodeExecutionContextPlan`；
- 实现固定 scope mount；
- 实现通用 ContextMaterializer；
- 每个 output 每个 run 只物化一次；
- 2 MiB Context limit；
- 按 node 隔离 HOME/TMPDIR/IPC；
- skills 隔离复制；
- backend memory 保持默认行为。

范围：

```text
src/flows/context-materializer.ts
src/flows/node-environment.ts
base-action/src/runtime/context-mount.ts
base-action/src/runtime/mount-plan.ts
test/context-materializer.test.ts
test/node-environment.test.ts
```

验收：

- head/base/diff 固定路径；
- worktree 独占 schema，不实现 writable flow；
- meta/未声明 output 不挂载；
- same output reused；
- mount conflict/escape/symlink rejected；
- env allowlist；
- role keys和 GitHub token 不进入 Agent；
- activate=false 不创建任何 attempt resources。

依赖：PR 1、PR 2。

---

### PR 5 · Transform handlers

目标：

- 实现 `review-normalizer@1`；
- 实现 `review-report-compiler@1`；
- 稳定 candidate ID、dedupe、sort、limits；
- Judge accepted fields 进入 publisher report；
- 发布前 invariant recheck。

范围：

```text
src/flows/review-normalizer.ts
src/flows/review-report-compiler.ts
src/flows/transform-registry.ts
src/flows/review-stage-contracts.ts
test/review-normalizer.test.ts
test/review-report-compiler.test.ts
```

验收：

- 七路 nullable result refs；
- per specialist 20、global 140；
- exact duplicate merge；
- source candidate IDs；
- stable bytewise ordering；
- all-null/zero finding；
- missing/duplicate/unknown accepted ID fail closed；
- deterministic restrictions；
- no Context side effect。

依赖：PR 2。

---

### PR 6 · Serial scheduler and managed node runtime

目标：

- 实现 activation 求值和状态迁移；
- serial-topological scheduler；
- workflow deadline 3600s；
- Agent attempt 1800s、reduce/publish 120s；
- fail-fast、cancellation、cleanup；
- 复用 managed CLI、gateway、install、runtime 和 Result MCP；
- one active node/Agent。

范围：

```text
src/flows/workflow-scheduler.ts
src/flows/workflow-runtime.ts
src/flows/node-execution.ts
src/flows/deadline.ts
test/workflow-scheduler.test.ts
test/workflow-runtime.test.ts
```

验收：

- ready 按 declaration order；
- skipped/failed activation；
- succeeded/skipped satisfy dependencies；
- failed/cancelled fail closed；
- timeout vs cancellation；
- pending nodes after fail-fast；
- resume 同 attempt；
- explicit retry 新 attempt；
- cleanup failure at publish boundary；
- no partial publication。

依赖：PR 1-PR 5。

---

### PR 7 · GitHub publication node

目标：

- 实现 `github-pr-review` publisher；
- formal `COMMENT` review + inline RIGHT-side findings；
- stable publication key 和 hidden marker；
- existing review lookup；
- publication receipt；
- repository/base/head/open freshness；
- stale no-write；
- response commit_id validation；
- no approve/request-changes/merge。

范围：

```text
src/flows/github-pr-review-publisher.ts
src/github/pr-agent-review.ts
src/mcp/result-contracts.ts
test/github-pr-review-publisher.test.ts
test/publication-idempotency.test.ts
test/publication-stale.test.ts
```

验收：

- summary-only 和 findings review；
- published/existing/skipped-stale；
- same trigger rerun no duplicate；
- different trigger/head new review；
- marker exact lookup；
- response lost reconciliation；
- permissions/rate-limit/API errors；
- no token in Agent；
- publication.json receipt。

依赖：PR 5、PR 6。

---

### PR 8 · Diagnostics and artifact export

目标：

- 实现稳定 `nodes/<nodeId>/` artifact；
- `workflow.json` immutable manifest；
- `stages.json` derived index；
- `summary.md` derived view；
- summary 完整上传 bounded outputs；
- full 增加 native/tail；
- redaction before truncation；
- partial artifact on failure/cancel；
- 7 天 retention workflow 接口。

范围：

```text
src/diagnostics/workflow-artifact.ts
src/diagnostics/artifact-redaction.ts
src/diagnostics/artifact-index.ts
test/workflow-artifact.test.ts
test/artifact-redaction.test.ts
```

验收：

- workflow/meta/stages authority；
- stable node paths；
- summary/full matrix；
- output 5 MiB / node 16 MiB；
- digest + preview；
- attempt separation；
- no raw prompt/HTTP/headers/token；
- Step Summary；
- diagnostic build failure不改变 business result。

依赖：PR 2、PR 6、PR 7。

---

### PR 9 · v2 flow definitions and trigger binding

目标：

- 定义 schemaVersion 2：

  ```text
  config/flows/comment.yml
  config/flows/pr-review.yml
  ```

- `comment` graph：agent -> publish；
- `pr-review` graph：router -> specialists -> normalize -> judge -> compile -> publish；
- 删除 `pr-review-multi.yml`；
- 实现 TriggerContext；
- Issue/PR comment 必须以 `@agent` 开头；
- `@agent review-pr` 路由到 `pr-review`；
- `pull_request.opened` 路由到 `pr-review`；
- Issue/PR/Review body 和 inline comment 不触发；
- reusable caller 从 event 自动推导 flow/target/prompt；
- run-level backend precedence。

范围：

```text
config/flows/*.yml
src/flows/trigger-context.ts
src/flows/trigger-router.ts
src/entrypoints/run.ts
.github/workflows/agent-run.yml
test/trigger-router.test.ts
test/flow-compiler-v2.test.ts
```

验收：

- only `comment` and `pr-review` registered；
- `pr-review-multi` ID is rejected；`pr-review` resolves only to the v2 multi-review graph，旧 single-agent semantics 不再存在；
- ordinary `@agent` vs review-pr routing；
- issue comments、PR comments、opened PR；
- body/inline no-op；
- explicit caller / AGENT_BACKEND / codex precedence；
- backend/model run-level only；
- external caller cannot pass YAML or unknown flow。

依赖：PR 1、PR 6、PR 7。

---

### PR 10 · Legacy removal and v2 cutover

目标：

- 删除旧单 Agent PR review；
- 删除 `runPrReviewMulti()` 命令式编排；
- 删除 v1 flow runtime/loader fallback；
- 删除旧 `pr-review-multi` public ID；
- 将旧测试意图迁移到 compiled workflow；
- 确保生产 route 只调用 v2。

范围：

```text
src/flows/pr-review-multi.ts
src/flows/run-flow.ts
src/flows/schema.ts
src/flows/compiler.ts
src/flows/flow-runtime.ts
test/pr-review-multi.test.ts -> compiled workflow regression
```

验收：

- v1 config 明确 `WF_UNSUPPORTED_SCHEMA_VERSION`；
- old flow IDs explicit failure；
- no dual runtime/feature flag；
- no route can invoke old imperative review；
- behavior tests retained；
- comment public behavior unchanged except flow internals；
- pr-review is the only multi-review flow。

依赖：PR 9。

---

### PR 11 · Workflow pins, generated docs, and caller examples

目标：

- 使用 PR 10 的完整 SHA 更新内部 Action/reusable pins；
- 更新 `claude.yml`、`claude-review.yml`、`agent-run.yml`；
- 更新 `examples/agent-run.yml`；
- 生成 workflow/Action/variable/backend/diagnostics 文档；
- 当前行为文档改为 v2；
- `docs/history/` 不改。

范围：

```text
.github/workflows/*.yml
examples/agent-run.yml
docs/**
scripts/*-docs.ts
action.yml
```

验收：

- pin 是已存在完整 SHA；
- only comment/pr-review routes；
- permissions 最小化；
- generated docs check；
- workflow hardening；
- no stale flow names；
- Claude docs明确 hosted 不在本轮验收；
- no `ANTHROPIC_API_KEY` 或 legacy path 回归。

依赖：PR 10。

---

### PR 12 · Hosted and WSL acceptance

目标：

- 三 backend deterministic fake-provider tests；
- CodeBuddy WSL 真实多 Reviewer 全流程；
- Codex hosted opened-PR；
- Codex hosted explicit `@agent review-pr`；
- Claude 仅单元测试；
- stale-head、idempotency、artifact、redaction、no-write；
- 记录 run URL、SHA、model、route、artifact 证据。

范围：

```text
docs/guides/hosted-acceptance-*.md
test fixtures / acceptance scripts
```

验收：

- hosted formal `COMMENT` review；
- inline finding 合法；
- marker 和 receipt 正确；
- same trigger rerun existing；
- stale no new review；
- no approve/request-changes/merge/branch；
- artifact stable layout；
- no secret plaintext；
- CodeBuddy WSL full run；
- Claude no hosted claim。

依赖：PR 11。

## 3. Parallelization

可并行：

```text
PR 1 + PR 2
PR 3 + PR 4（在 PR 1/2 完成后）
```

必须串行的高风险链路：

```text
PR 5 -> PR 6 -> PR 7 -> PR 9 -> PR 10 -> PR 11 -> PR 12
```

PR 8 可在 PR 6/7 完成后并行于 PR 9。

## 4. Definition of done for the program

- design docs internally consistent；
- schema JSON drift checks pass；
- v1 runtime removed；
- only `comment` and `pr-review` exist；
- compiler, meta, Result MCP, context, transforms, scheduler, publisher and diagnostics all tested；
- CodeBuddy WSL acceptance passes；
- Codex hosted opened/mention acceptance passes；
- Claude unit tests pass and no hosted claim is made；
- workflow hardening and docs checks pass；
- all Action/reusable/example pins use reviewed full SHAs；
- no secret appears in artifacts or workflow logs。
