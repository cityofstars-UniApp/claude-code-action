# Runtime state, diagnostics, and artifacts

> Status: implemented. D09 is retained in the decision log; this page describes the current diagnostics and artifact contract. Code and tests are authoritative.
>
> 关联设计：[compiler.md](compiler.md) · [node-state.md](node-state.md) · [scheduler.md](scheduler.md) · [transforms.md](transforms.md) · [pr-review-publication.md](../flows/pr-review-publication.md)
>
> 讨论进度：[decision-log.md](../decisions/decision-log.md)

## 1. 目标

D09 要让一次远端 workflow run 结束后，能够从 Host state 和上传的 GitHub Actions artifact 中明确回答：

- workflow 实际调度了哪些节点；
- 每个节点的 activation 为什么为 true、false 或 error；
- 哪些节点 succeeded、skipped、failed 或 cancelled；
- 每个 Agent 使用的 backend、model role、实际 model、route 和 CLI version；
- 每个节点和 attempt 的开始、结束、耗时；
- 每个节点的 output、digest、大小和截断状态；
- 命令、stdout/stderr、backend events、gateway 和 delegation 的边界；
- 失败发生在 activation、context、execution、finalize、reduce、publish 还是 cleanup；
- artifact 是否包含任何明文 credential。

D09 不改变业务结果。Diagnostics 或 artifact 写入失败不得把已经成功的 Agent business result 改成 failure。

## 2. 核心原则

### 2.1 稳定节点路径

Artifact 主路径使用稳定的 node ID：

```text
nodes/<nodeId>/
```

不使用随机目录名表达节点身份。随机目录仍可存在于 runner 内部临时路径，但不能成为用户定位节点的唯一方式。

### 2.2 单一权威状态

状态权威关系固定为：

```text
workflow.json
  -> 不可变 run/plan identity

state/nodes/<nodeId>/meta.json
  -> 每个节点运行状态的唯一权威来源

stages.json
  -> artifact build 时从所有 meta.json 派生的索引

summary.md
  -> 从 workflow.json、meta.json 和 stages.json 派生的人类可读视图
```

`stages.json` 和 `summary.md` 不得成为第二套可变状态源。

### 2.3 Summary 保留业务 output

`summary` 模式不只保存 digest，还保存经过脱敏和有界限制的 node output，便于直接查看 Router、Specialist、Judge、reduce 和 publish 的实际结果。

### 2.4 Full 保存完整会话

`full` 保存实际发送的 prompt、模型输出、后端发出的 reasoning、工具调用及结果、Result MCP 请求与响应、校验错误、最终结果和 CLI 原始错误。工具可能返回仓库内容或其他凭据。仅强制脱敏 Host GitHub 凭据及对应认证形式。现有 workflow 将这些敏感产物上传并保留七天。

## 3. Artifact 目录

```text
agent-workflow-diagnostics/
├── workflow.json
├── stages.json
├── summary.md
└── nodes/
    ├── router/
    │   ├── meta.json
    │   ├── selection.json
    │   └── diagnostics/
    │       └── attempt-1/
    │           ├── agent.json
    │           ├── summary.md
    │           ├── host.log
    │           ├── commands.jsonl
    │           ├── events.jsonl
    │           ├── result.json
    │           └── gateway.jsonl
    ├── review-correctness/
    │   ├── meta.json
    │   ├── findings.json
    │   └── diagnostics/
    │       └── attempt-1/
    │           ├── agent.json
    │           ├── summary.md
    │           ├── host.log
    │           ├── commands.jsonl
    │           ├── events.jsonl
    │           ├── result.json
    │           ├── gateway.jsonl
    │           └── native.jsonl
    ├── review-tests/
    │   └── meta.json
    ├── normalize-candidates/
    │   ├── meta.json
    │   └── candidates.json
    ├── judge/
    │   ├── meta.json
    │   ├── report.json
    │   └── diagnostics/
    │       └── attempt-1/
    ├── compile-review-report/
    │   ├── meta.json
    │   └── report.json
    └── publish-review/
        ├── meta.json
        └── publication.json
```

规则：

- Agent、reduce、publish 都使用 `nodes/<nodeId>/`；
- reduce/publish 没有 Agent diagnostics 时不创建空的 `diagnostics/`；
- skipped 节点只有 `meta.json`；
- failed/cancelled 节点保存 `meta.json` 和允许保留的 partial diagnostics；
- retry 使用 `diagnostics/attempt-N/`；
- output 文件与 node state 保持同名同级，不新增 `outputs/`；
- `meta.json` 只保留在 node 根目录，不复制进 attempt 目录；
- artifact 不作为 ResultStore 的运行时读取源。

## 4. Authority 与派生关系

```text
runtime state
  state/nodes/<nodeId>/meta.json
  state/nodes/<nodeId>/<output>.json
  attempt diagnostics

artifact build
  read workflow manifest
  read every node meta
  validate terminal consistency
  copy permitted outputs
  copy bounded diagnostics
  redact
  derive stages.json
  derive summary.md
  write artifact root
```

Artifact build 失败：

- 记录 Host warning；
- 不改变 node terminal business result；
- 仍尽量上传已有 artifact；
- workflow Step Summary 显示 artifact 不完整；
- publication 前的 artifact cleanup failure 继续遵循 D05 fail-closed 规则。

## 5. `workflow.json`

`workflow.json` 是不可变 run manifest，不随节点状态变化。

```ts
interface WorkflowRunManifest {
  readonly version: 1;
  readonly workflowRunId: string;
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly planDigest: string;
  readonly schemaVersion: 2;
  readonly diagnosticMode: "summary" | "full";
  readonly runtime: "linux-bubblewrap";
  readonly trigger: {
    readonly kind:
      | "issue-comment"
      | "pull-request-comment"
      | "pull-request-opened"
      | "reusable";
    readonly identity: string;
  };
  readonly repository: {
    readonly id: number;
    readonly fullName: string;
  };
  readonly pullRequestNumber: number | null;
  readonly snapshot: {
    readonly snapshotId: string;
    readonly baseSha: string;
    readonly headSha: string;
    readonly diffDigest: string;
  };
  readonly backend: "codex" | "codebuddy";
  readonly models: {
    readonly main: string;
    readonly subagent: string | null;
  };
  readonly maxParallelNodes: number;
  readonly serial: boolean;
  readonly plannedNodeIds: readonly string[];
  readonly createdAt: string;
}
```

规则：

- `workflowRunId` 只代表本次 workflow invocation；
- 不直接使用 GitHub `run_id` 作为内部唯一标识；
- `planDigest` 绑定最终 compiled plan；
- `trigger.identity` 不含 prompt、token 或完整评论；
- `models` 保存配置的 provider/model ID，不保存 key；
- `maxParallelNodes` 保存本次 run 的并发上限，`serial` 仅在上限为 `1` 时为 true；
- `workflow.json` 不保存最终 status，节点状态从 metas 派生。

## 6. `stages.json`

`stages.json` 在 artifact build 时派生：

```ts
interface StagesIndex {
  readonly version: 1;
  readonly workflowRunId: string;
  readonly status:
    | "succeeded"
    | "failed"
    | "cancelled"
    | "timed_out"
    | "incomplete";
  readonly nodes: readonly StageIndexEntry[];
}

interface StageIndexEntry {
  readonly nodeId: string;
  readonly type: "agent" | "reduce" | "publish";
  readonly status: NodeStatus;
  readonly activation: "true" | "false" | "error" | "not-evaluated";
  readonly currentAttempt: number | null;
  readonly backend: "codex" | "codebuddy" | null;
  readonly modelRole: "main" | "subagent" | null;
  readonly model: string | null;
  readonly route: "direct" | "gateway" | null;
  readonly cliVersion: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly executionMs: number | null;
  readonly outputs: readonly {
    readonly name: string;
    readonly contract: string;
    readonly bytes: number;
    readonly digest: string;
    readonly artifactPath: string;
    readonly truncated: boolean;
  }[];
  readonly error: {
    readonly phase: string;
    readonly code: string;
  } | null;
  readonly diagnosticsPath: string | null;
}
```

规则：

- `stages.json` 不包含完整 error message；
- `outputs` 只引用成功节点登记的 output；
- skipped 节点的 activation 必须为 `false`；
- 尚未求值的 pending 节点 activation 为 `not-evaluated`；
- `diagnosticsPath` 指向稳定的 artifact 相对路径；
- `stages.json` 必须按 workflow plan/declaration order 排列；
- 如果 artifact build 时遇到不完整 terminal state，run status 为 `incomplete`，不能冒充成功。

## 7. Node observability 字段

`meta.json` 仍是唯一状态源。D09 要求 NodeMeta 至少能表达以下 observation：

```ts
interface NodeObservation {
  readonly activation: {
    readonly result: "true" | "false" | "error" | "not-evaluated";
    readonly evaluatedAt: string | null;
    readonly refs: readonly {
      readonly ref: string;
      readonly kind: "result" | "node-status";
      readonly valueType: string | null;
      readonly valueDigest: string | null;
      readonly summary: string | null;
    }[];
    readonly errorCode: string | null;
  };
  readonly runtime: {
    readonly backend: "codex" | "codebuddy" | null;
    readonly modelRole: "main" | "subagent" | null;
    readonly model: string | null;
    readonly route: "direct" | "gateway" | null;
    readonly cliVersion: string | null;
  };
}
```

Activation 记录规则：

- 保存布尔结果和引用来源；
- scalar 可以保存 bounded value；
- object/array 只保存类型和 digest，不把完整上游内容复制进 meta；
- condition 求值失败时保存结构化 error code；
- `when` 读取 result 不意味着该 result 自动进入 Agent Context；
- activation 记录不能包含 credentials、prompt 或完整 response。

Attempt 记录：

```ts
interface NodeAttemptObservation {
  readonly attempt: number;
  readonly status:
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "timed-out";
  readonly reason: "initial" | "resume" | "retry" | "explicit";
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly executionMs: number | null;
  readonly diagnosticsPath: string | null;
  readonly error: {
    readonly phase: string;
    readonly code: string;
    readonly retryable: boolean;
  } | null;
}
```

Resume 不新增 attempt，只更新当前 attempt 的 resume 记录。Retry 创建新 attempt。

## 8. `summary.md`

`summary.md` 至少包含：

- workflow ID/version；
- workflow run ID；
- trigger kind，但不含完整评论；
- backend、main/subagent model、route；
- snapshot base/head/diff digest；
- final run status；
- 所有 planned nodes 的 status；
- skipped 节点及 activation ref；
- failed 节点及 phase/code/attempt；
- 成功节点的 output 名称、数量、bytes/digest；
- 最近 5 条测试命令的 exit code；
- artifact 是否完整。

示例：

```text
Workflow: pr-review v2
Run: run-7f6c...
Trigger: pull-request-opened
Backend: codex
Models: main=openai/gpt-5.2 subagent=opencode/deepseek-v4.1-flash
Route: gateway
Snapshot: base=def456 head=abc123 diff=sha256:...

Nodes
OK  router          agent   12.3s  selection
OK  correctness     agent   41.2s  findings (2)
--  tests           agent           skipped: results.router.selection.tests=false
OK  security        agent   37.8s  findings (1)
OK  normalize       reduce           candidates (3)
OK  judge           agent   28.4s  report (2 accepted)
OK  compile-report  reduce           review-report (2 findings)
OK  publish-review  publish          published review #123

Artifact: complete
```

GitHub Step Summary 使用同一内容的有界版本，不单独维护另一套格式。

## 9. Output 上传策略

`summary` 模式上传通过脱敏和大小校验的 node output。

单个 output：

```text
<= 5 MiB
  -> copy complete sanitized JSON to nodes/<nodeId>/<output>.json

> 5 MiB
  -> do not copy full file
  -> stages.json 保留 bytes/digest
  -> 写 bounded preview 到 nodes/<nodeId>/<output>.preview.txt
  -> stages.json output.truncated=true
```

总策略：

- 单 node 完整 output 上传总量不超过 16 MiB；
- 超过 node 总量时按 output 声明顺序保留，其他 output 降级为 digest + preview；
- reduce/publish output 与 Agent output 使用同一规则；
- preview 只从合法 UTF-8 边界截断；
- output 的 digest 始终针对宿主完整 canonical JSON，而不是截断后的 artifact 文件；
- artifact 不修改运行时 output 或 ResultStore。

## 10. Diagnostic 文件边界

每个 Agent attempt 的诊断目录复用现有文件名：

| 文件                           | 产生条件              | 内容                                                                    |
| ------------------------------ | --------------------- | ----------------------------------------------------------------------- |
| `agent.json`                   | summary/full          | 稳定 nodeId、backend、status、runId、route、observed models             |
| `summary.md`                   | summary/full          | 该 attempt 的人类可读摘要                                               |
| `host.log`                     | summary/full          | Host lifecycle，bounded                                                 |
| `commands.jsonl`               | summary/full          | 命令、exit code、bounded stdout/stderr tail                             |
| `events.jsonl`                 | 有 normalized events  | normalized backend event records                                        |
| `result.json`                  | 有 normalized result  | managed CLI normalized outcome                                          |
| `gateway.jsonl`                | 使用 loopback gateway | role/model/provider/host/status，无 body/header/key                     |
| `delegation.json`              | Codex run             | spawn/wait/child completion 的结构化证据                                |
| `result-mcp.jsonl`             | Agent attempt         | 有界控制面，含 contractId、promptVersion、草稿 revision、分类计数与回执 |
| `turns.json`、`session*.jsonl` | 仅 full               | 按 turn 和 seq 索引完整会话，可能包含敏感正文                           |
| `native.jsonl`                 | 仅 full               | 保留原始事件，脱敏 Host GitHub 凭据                                     |

边界规则：

- Result MCP socket 不进入 artifact；
- ResultDraft 不持久化到 artifact；
- Context tree 不整体上传；
- 完整 managed CLI run tree 不上传；
- 不主动采集 Host 环境、网关 HTTP 请求或响应正文；
- repository/diff 内容不批量复制进 diagnostics；
- 完整会话只在 full 中采集；
- Host process stderr 文本默认不持久化，只保存 bytes、overflow 和 exit metadata。

所有 Agent 的 `attempt-N/turns.json` 按顺序索引 initial（当前目录）与 resume（`resume/`），retry 使用下一个 attempt。各 turn 的 `session.jsonl` 按同一 attempt 内单调递增的 seq 排序，超过 5 MiB 时按记录边界分片，单条大记录保持完整。完整会话、native 和 normalized events/result 独立于摘要预算。写入失败标记 incomplete 并保留已有证据。`result-mcp.jsonl` 保留 attempt 级有界控制面记录。

## 11. Summary 与 Full

| 内容                       | `summary`      | `full`                    |
| -------------------------- | -------------- | ------------------------- |
| workflow.json              | 是             | 是                        |
| stages.json                | 是             | 是                        |
| summary.md                 | 是             | 是                        |
| node meta                  | 是             | 是                        |
| node output <= 上限        | 脱敏后的输出   | 仅屏蔽 Host GitHub 凭据   |
| output preview/truncation  | 是             | 是                        |
| host.log                   | 是             | 是                        |
| commands.jsonl             | 是             | 是，保留更多 bounded tail |
| events.jsonl               | 有则上传       | 有则上传                  |
| result.json                | 有则上传       | 有则上传                  |
| gateway.jsonl              | 有则上传       | 有则上传                  |
| delegation.json            | Codex 有则上传 | Codex 有则上传            |
| native.jsonl               | 否             | 是                        |
| session.jsonl / turns.json | 否             | 是                        |

[实现](../../../src/flows/workflow-diagnostics-artifacts.ts)默认对每条命令的 stdout 和 stderr 分别保留尾部，summary 每路 16 KiB，full 每路 64 KiB。参见[排查结果缺失](../../base-action/diagnostics.md#investigating-an-incomplete-result)。

## 12. Redaction

Full 对 Host GitHub token、对应认证 header、Git URL 和 Basic 编码做精确脱敏。Summary 继续使用以下规则：

- 精确匹配当前 job 的所有已知 secrets；
- Authorization/Bearer/Basic；
- GitHub token 格式；
- provider API key 格式；
- URL userinfo；
- cookies；
- common private-key blocks；
- 已登记的 role key；
- artifact host path 中的用户目录不进入公开 summary。

规则：

- 先 redaction，再 truncation；
- 不能先截断导致 secret 前缀绕过检测；
- binary、非 UTF-8 或无效 JSON 不作为 preview；
- redaction 命中计数写入 summary，但不记录 secret 值；
- sanitizer 失败时 fail closed，不把未清理文件复制进 artifact。

## 13. Attempts、Retry 与 Cancellation

- resume 更新当前 attempt，不创建新 attempt；
- retry 创建 `attempt-2` 等新目录；
- 每个 attempt 有独立 diagnostics；
- terminal attempt 不覆盖；
- pending/ready 节点没有 attempt diagnostics；
- skipped 节点没有 Agent diagnostics；
- cancellation 时当前 running attempt 为 cancelled/timed-out，并尽量保留 partial diagnostics；
- fail-fast 后未调度节点保持 pending，artifact 仍包含其 meta 和 stages entry；
- artifact upload 使用 workflow 的 `always()` 路径，失败、超时和取消也尝试上传已有内容。

## 14. Artifact Build 顺序

```text
workflow reaches final/cancelled state
  -> best-effort stop active processes
  -> flush attempt diagnostics
  -> verify node metas
  -> build artifact staging directory
  -> copy workflow.json
  -> copy/limit node outputs
  -> copy/limit attempt diagnostics
  -> apply redaction
  -> derive stages.json
  -> derive summary.md
  -> atomic publish diagnostic directory
```

Artifact 中不能出现仍在变化的文件：

- staging 完成后才替换 `agent-workflow-diagnostics`；
- 失败时保留上一个完整版本或明确标记 incomplete；
- artifact build 不读取 Result MCP socket；
- artifact build 不改变 meta terminal state。

## 15. Workflow 上传

沿用现有 Action 输入和输出：

```yaml
with:
  diagnostic_mode: ${{ vars.AGENT_DIAGNOSTIC_MODE || 'summary' }}
```

Root Action：

```text
input:  diagnostic_mode
output: diagnostic_dir
```

Upload step：

```yaml
- uses: actions/upload-artifact@<full-sha>
  if: always()
  with:
    name: agent-diagnostics-${{ backend }}-${{ github.run_id }}-${{ github.run_attempt }}
    path: ${{ runner.temp }}/agent-workflow-diagnostics
    if-no-files-found: warn
    retention-days: 7
```

规则：

- 不新增 diagnostic mode；
- `AGENT_DIAGNOSTIC_MODE` 是仓库变量；
- artifact retention 保持 7 天；
- 上传失败不改变 business result，但影响 publication 前 fail-closed 的条件继续适用；
- 不把 secret 作为 artifact path 或名称。

## 16. 测试与验收

### 确定性测试

- 稳定 `nodes/<nodeId>` 路径；
- skipped/failed/pending/cancelled 节点的正确文件集合；
- router successful、skipped 和 failed activation records；
- model/backend/route/cliVersion 派生；
- output <= 5 MiB 完整上传；
- output > 5 MiB digest + preview；
- single node 16 MiB 总量限制；
- summary/full 文件矩阵；
- retry 的 attempt-2 不覆盖 attempt-1；
- resume 不创建新 attempt；
- Host GitHub 凭据脱敏在每个文件中生效；
- Authorization、token、URL userinfo、private key block；
- summary 不保留完整会话；
- Step Summary 与 stages.json 一致；
- artifact build failure 不改变 terminal business result；
- cancellation 和 fail-fast 后 partial artifact 可上传。

### Hosted 验收

- 通过打开标记验证的成功 `CI All` `workflow_run` run 产生完整 artifact；
- artifact 中存在 Router、实际 Specialist、normalize、Judge、compile 和 publish；
- 未选中 Specialist 在 stages.json 中为 skipped；
- 每个 Agent 的 model 和 gateway route 可定位；
- 每个 output 在 artifact 中可查看或至少有 digest/preview；
- failure run 能定位失败 node、phase 和 attempt；
- full run 有 native.jsonl，summary run 没有；
- artifact 7 天保留；
- 所有 artifact 中无明文 Host GitHub 凭据；
- ordinary comment 和 PR review 的 artifact 均可定位来源 trigger。

## 17. D09 已确认摘要

- [x] Artifact 使用稳定 `nodes/<nodeId>/` 路径。
- [x] `summary` 模式上传经过脱敏和限额的 node output，不只上传 digest。
- [x] `full` 保存实际会话与原生事件，不主动采集网关 HTTP 正文。
- [x] `workflow.json` 是不可变 manifest，`meta.json` 是节点状态权威源，`stages.json` 和 `summary.md` 是派生视图。
- [x] 复用现有 diagnostic mode、文件名、redaction、7 天 retention 和 root Action 接口。
