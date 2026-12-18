# PR review publication

> Status: implemented. D08 is retained in the decision log; this page describes the current PR review publication contract. Code and tests are authoritative.
>
> 关联设计：[compiler.md](../workflow/compiler.md) · [node-state.md](../workflow/node-state.md) · [scheduler.md](../workflow/scheduler.md) · [transforms.md](../workflow/transforms.md)
>
> 讨论进度：[decision-log.md](../decisions/decision-log.md)

## 1. 目标

`publish` 是 workflow 中唯一允许产生 GitHub 外部写入的节点类型。

首版只实现一个 Publisher：

```text
github-pr-review
```

它把已校验的：

```text
pr-review-report@1
```

发布为：

```text
一个正式的 GitHub COMMENT review
  + 一个 summary body
  + 0..N 条 inline findings
```

`review-pr` 路径统一使用该发布方式，包括：

- 通过打开标记验证的成功 `CI All` `workflow_run` 自动 review；
- PR conversation 开头的 `@agent review-pr ...` 显式 review；
- 以后其他受控入口显式选择的 `pr-review`。

Publication node 永远不能：

- APPROVE；
- REQUEST_CHANGES；
- merge；
- 推送或修改 branch；
- 创建新 commit；
- 修改 PR 标题或正文；
- 删除已有 Review；
- 把 model output 直接作为 GitHub API 参数。

## 2. Workflow 定义

```yaml
- meta:
    id: publish-review
    type: publish
    outputs:
      publication:
        contract: publication-result@1
        canonical: true
  publish:
    handler: github-pr-review
    input: results.compile-review-report.report
```

Compiler 必须验证：

- Publisher 在 Host registry 中存在；
- input contract 与 Publisher 接受的 contract 完全一致；
- Publisher 只接受 Host-owned GitHub token；
- Publisher 声明 `pull-requests: write` 能力；
- Publisher 需要 immutable PR snapshot；
- Publisher 的 freshness 策略是 `pull-request-required`；
- publish node 不获得 Result MCP、模型凭据、Agent HOME 或 workspace 写权限；
- publication output 是普通 named output，必须持久化到节点目录。

## 3. Host-only 边界

Agent/CLI 永远不能收到：

- `github.token`；
- GitHub App token；
- PAT；
- Reviewer 发布 API；
- Octokit client；
- PR number 到 Publisher 的可调用接口。

执行边界：

```text
Agent processes
  -> no GitHub token
  -> no publication API

Host scheduler
  -> loads finalized report
  -> validates publication invariants
  -> uses current job's github.token
  -> calls GitHub API
  -> persists receipt
```

Publication node 不经过 Result MCP。它读取 Host ResultStore 中已 terminal 的 named output，并直接写入 `state/nodes/publish-review/`。

## 4. 输入 Contract

输入固定为：

```text
pr-review-report@1
```

```ts
interface PrReviewReportResult {
  readonly summary: {
    readonly kind: "summary";
    readonly body: string;
  };
  readonly findings: readonly {
    readonly kind: "finding";
    readonly path: string;
    readonly line: number;
    readonly body: string;
  }[];
}
```

Publication 前必须重新校验：

- input contract ID 正确；
- summary 恰好一条；
- findings 数量在发布上限内；
- path 是 canonical repository-relative path；
- line 是本次 diff 的 RIGHT-side line；
- body 非空且经过清理；
- summary 和 findings 没有 credentials、headers 或内部诊断；
- input digest 与 ResultStore 记录一致；
- input node `status=succeeded`；
- input output 是登记过的 canonical/derived output。

Publication 不在这一步重新做模型语义判断，也不修改 finding 正文。

## 5. 输出 Receipt

建议 canonical output：

```text
publication-result@1
```

```ts
interface PublicationReceipt {
  readonly version: 1;
  readonly provider: "github";
  readonly status: "published" | "existing" | "skipped-stale";
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly pullRequestNumber: number;
  readonly publicationKey: string;
  readonly reportDigest: string;
  readonly commitId: string;
  readonly reviewId: number | null;
  readonly reviewUrl: string | null;
  readonly event: "COMMENT";
  readonly findingCount: number;
}
```

字段规则：

- `publicationKey` 由 Host 生成，Agent 不可指定；
- `reportDigest` 使用 `sha256:<hex>`；
- `published` 表示本次调用创建了 Review；
- `existing` 表示相同 key 的 Review 已存在，没有再次发布；
- `skipped-stale` 表示发布前确认 PR 已经变化，未写入 GitHub；
- `reviewId` / `reviewUrl` 在 `existing` 时应返回已有 Review；
- `skipped-stale` 时 `reviewId` 和 `reviewUrl` 为 `null`；
- Receipt 不保存 token、request headers、完整 API error 或上游 prompt；
- Receipt 是可审计的普通节点输出，不替代 `meta.json`。

## 6. Publication Key 与幂等

GitHub 的 `createReview` API 不是天然幂等。相同请求重试可能创建两个 Review。

因此 Publication node 需要稳定 key 和隐藏 marker。

### 6.1 Key

建议：

```text
publicationKey = sha256(
  workflowId
  + workflowVersion
  + repositoryId
  + pullRequestNumber
  + triggerKind
  + triggerIdentity
  + baseSha
  + headSha
)
```

示例：

```text
pr-review:v2:repo=123:pr=456:opened:opened-event:head=abc
pr-review:v2:repo=123:pr=456:comment:987654:head=abc
```

规则：

- 自动 opened review 使用稳定的 opened trigger identity；
- 显式 mention review 使用触发 comment/review 的 ID；
- 不同用户评论即使都在同一 head 上，也属于不同 trigger，可以各自发布；
- 同一个 trigger/head 的 workflow rerun 使用同一个 key；
- `reportDigest` 记录在 Receipt 和 marker 中，但不参与 key，避免 API 成功后响应丢失时换 key 再发一次。

### 6.2 Marker

Review body 末尾追加 Host-owned 隐藏标记：

```html
<!-- agent-publication key=sha256:... report=sha256:... workflow=pr-review head=abc123 -->
```

Marker：

- 必须在 summary body 之后；
- 不能包含 secrets；
- 不能被模型删除或覆盖；
- 用户不可见；
- 用于发布前查询已有 Review 和 API 失败后的 reconciliation。

### 6.3 发布前查询

写 GitHub 前：

```text
list reviews for PR
  -> find exact marker publicationKey
     found -> return existing receipt
     absent -> continue
```

只匹配完整 key，不接受前缀或模糊匹配。

如果已有 Review 的 `reportDigest` 与本次不同：

- 不创建第二个 Review；
- 返回 `existing`；
- 在 diagnostics 写 warning `PUBLICATION_PAYLOAD_CHANGED`；
- 要求用户通过新的 comment trigger 显式要求新一轮 review。

## 7. Freshness 与零陈旧发布

Publication 必须在 Host 写 GitHub 前重新读取 PR 的权威状态。

比较值：

- repository ID/full name；
- PR number；
- PR state 必须为 `open`；
- PR 不得已 merged；
- base repository ID；
- head repository ID；
- base SHA；
- head SHA；
- diff/line snapshot identity。

任何一项变化：

```text
no GitHub write
-> status = skipped-stale
-> persist receipt
-> workflow summary records the observed mismatch
```

### 7.1 检查顺序

```text
resolve finalized report
  -> validate input
  -> calculate publicationKey
  -> lookup existing review by marker
  -> read fresh PR state
  -> compare repository/base/head/open state
  -> revalidate diff line anchors against frozen snapshot
  -> create COMMENT review with commit_id = snapshot.headSha
  -> validate API response
  -> persist publication receipt
```

### 7.2 API 原子性限制

GitHub `createReview` 没有 compare-and-swap 或 `If-Match` 参数。因此 Host 能做到：

- 写前检查；
- 请求固定 `commit_id`；
- 写后验证响应 `commit_id`；
- 发现结果不确定时通过 marker reconciliation。

Host 不能理论上保证“读取 head 与 POST review 之间”没有另一个 push。

设计应明确这个边界：

> stale-head 检测是写前 fail closed 加固定 commit_id 的 best-effort 保护，不是与 GitHub 服务端 HEAD 的原子事务。

如果 API 返回的 Review `commit_id` 不是 snapshot head：

- 视为 `PUBLICATION_RESPONSE_INVALID`；
- 记录高优先级 error；
- 尝试通过 marker 重新读取并返回准确状态；
- 不声称发布成功。

## 8. Inline Finding 映射

每条 finding 映射为 GitHub Review comment：

```ts
{
  path: finding.path,
  line: finding.line,
  side: "RIGHT",
  body: finding.body,
}
```

Review：

```ts
{
  pull_number,
  commit_id: snapshot.headSha,
  event: "COMMENT",
  body: `${summary.body}\n\n${publicationMarker}`,
  comments,
}
```

规则：

- 零 finding 时只发布 summary-only `COMMENT` review；
- 不能把 line 映射到 deleted/left side；
- 不使用文件级 comment 代替无效 line；
- 不删除非法 finding 后继续发布；
- 任一 finding 地址非法时整个 publication fail closed；
- summary 与 findings 的顺序保持 `pr-review-report@1` 中的顺序；
- 发布正文必须先由 contract 清理、限长和脱敏。

## 9. Stale 的终态语义

当前仓库把 stale 映射为 `skipped-stale` 成功结果。D08 推荐保留该行为：

```text
publish node status = succeeded
receipt.status = skipped-stale
workflow summary = warning
```

原因：

- stale 是正常并发结果，不是 Host invariant 或 API failure；
- 没有向 GitHub 写入任何内容；
- receipt 仍可审计；
- 上层可以决定是否把 stale 提升为 workflow failure。

但必须记录：

- 若产品要求 stale 时 Action 失败，则改 `publish` node 为 `failed`，且不产生 canonical output；这会改变现有行为。

该点已确认：保持 `succeeded + skipped-stale`。

## 10. 错误分类与 Retry

| 情况                               | 结果                           | retryable                  |
| ---------------------------------- | ------------------------------ | -------------------------- |
| input contract/line/schema 无效    | failed                         | false                      |
| PR closed/merged/head/base changed | succeeded + `skipped-stale`    | 由上层决定                 |
| forbidden / permission denied      | failed                         | false                      |
| 422 validation failure             | failed                         | false                      |
| 429 / secondary rate limit         | failed                         | true                       |
| 5xx / network failure，确定无写入  | failed                         | true                       |
| API 响应丢失，写入状态未知         | failed                         | true，必须先 lookup marker |
| marker 冲突或 payload 变化         | existing + warning             | false 重新发布             |
| API 返回 commit_id 不匹配          | failed                         | false 或人工审计           |
| cancellation before write          | cancelled                      | false                      |
| cancellation during write          | failed/unknown，必须 reconcile | true 需审计                |

Retry 规则：

- publication 不自动重试超出 scheduler 统一策略；
- retry 前必须执行 marker lookup；
- 如果 marker 已存在，返回 `existing`，不能再次 POST；
- retry 新建 attempt，但 publicationKey 保持稳定；
- 已成功 persist 的 terminal receipt 不允许原地覆盖。

## 11. Error codes

```text
PUBLICATION_INPUT_INVALID
PUBLICATION_CONTRACT_MISMATCH
PUBLICATION_LINE_INVALID
PUBLICATION_TARGET_INVALID
PUBLICATION_PR_NOT_OPEN
PUBLICATION_REPOSITORY_CHANGED
PUBLICATION_BASE_CHANGED
PUBLICATION_HEAD_CHANGED
PUBLICATION_FORBIDDEN
PUBLICATION_RATE_LIMITED
PUBLICATION_API_ERROR
PUBLICATION_RESPONSE_INVALID
PUBLICATION_IDEMPOTENCY_LOOKUP_FAILED
PUBLICATION_PAYLOAD_CHANGED
PUBLICATION_ABORTED
```

错误只能保存结构化 code、phase、HTTP status 和脱敏后的 message。

## 12. 权限与 Workflow

PR review publisher 需要：

```yaml
permissions:
  contents: read
  pull-requests: write
```

不需要：

```text
issues: write
actions: write
checks: write
contents: write
id-token: write
```

`github.token` 只存在于 Host publication step 的执行环境，不能传给任何 backend CLI。

## 13. 并发与去重

同一个 publicationKey：

- 最多声明一次成功发布；
- Publisher 必须接收 Host 注入的跨进程 single-flight/lease；acquire 失败必须 fail closed；
- 本地进程锁只能作为同一进程内的附加保护，不能单独承担 exactly-once；
- 后续 workflow wiring 必须提供跨进程实现（例如 Actions concurrency group 或显式 lease）；
- 并发两次相同 key 时，Host 应先用跨进程 lease 串行 lookup+create，再在 lease 内二次 lookup；
- 跨 runner 并发无法完全原子化，GitHub 也没有 create-if-absent API；
- 因此最终依靠 marker read-back 和 Review 列表去重；
- 不为首版引入外部数据库或 GitHub App。

同一 PR、同一 head、不同 trigger：

- 允许发布不同 Review；
- 因为用户明确重新请求了 review；
- key 中包含 trigger identity。

同一 trigger 的 rerun：

- 不重复发布；
- 返回已有 Review。

## 14. 测试与验收

### 确定性测试

- summary-only review；
- 一个或多个 inline findings；
- invalid right-side line fail closed；
- input contract mismatch；
- no APPROVE / REQUEST_CHANGES；
- token 不进入 Agent environment；
- publication receipt schema 和 digest；
- exact marker lookup；
- existing review 返回 existing；
- reportDigest 变化不重复发布；
- different trigger/head 允许新 Review；
- PR closed、merged、head changed、base changed；
- 429、5xx、network unknown、response lost reconciliation；
- cancellation before/after POST；
- API response commit_id mismatch；
- retry 不重复创建 Review。

### Hosted 验收

- 首次打开 PR 的 `CI All` 成功且通过 opening marker 验证后，自动发布一个 `COMMENT` review；
- synchronize 或 reopen 的 CI 缺少 opening marker，解析器以 `missing-opened-marker` 跳过；
- review 的 `commit_id` 等于 opening head SHA；
- review body 非空，含隐藏 marker；
- inline findings 位于合法 RIGHT-side lines；
- `@agent review-pr` 发布同一格式的正式 Review；
- rerun 不产生重复 Review；
- 新评论触发允许产生新 Review；
- stale head 不产生任何新 Review；
- 普通 `@agent` 仍只发 conversation reply；
- Issue 不触发 PR Review publisher。

## 15. D08 已确认摘要

- [x] stale 保持 `succeeded + skipped-stale`。
- [x] publicationKey 不包含 `reportDigest`。
- [x] 同一 trigger rerun 发现 payload 变化时返回 existing 并 warning。
- [x] marker 固定为 HTML comment 并放在 Review body 末尾。
- [x] 首版直接 `createReview`，不引入 pending review + submit 两阶段。
- [x] 同一 PR/head 的不同 mention comment 允许各自发布一份 Review。
- [x] 零 finding 时仍发布 summary-only formal review。
- [x] 429/5xx 只由 scheduler 显式 retry，不做 Publisher 内部自动 backoff。
