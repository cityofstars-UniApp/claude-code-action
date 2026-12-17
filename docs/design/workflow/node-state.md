# Node state and named outputs

> Status: implemented. D02 is retained in the decision log; this page describes the current persistence contract. Code and tests are authoritative.
>
> Generated shape schema：[node-meta.schema.json](../schemas/node-meta.schema.json)
>
> 运行时 source of truth 是 TypeScript/Zod，不是 checked-in JSON Schema。`NodeMetaShape` 生成 TypeScript 类型和 JSON Schema；`NodeMetaSchema.superRefine(...)` 表达跨字段语义；Host verifier 校验文件系统完整性。
>
> 讨论进度：[decision-log.md](../decisions/decision-log.md)

## 1. 目标

`meta.json` 是整个 workflow run 中单个节点的权威执行账本，负责记录：

- 节点身份和 compiler-derived dependencies；
- 生命周期状态和状态迁移时间；
- activation 求值结果；
- canonical/derived output 索引；
- SHA-256 digest、文件大小；
- 失败阶段和结构化错误；
- 诊断目录引用。

它不保存业务结果正文。业务结果保存在同一节点目录的 `<output-name>.json`。

`meta.json` 永远属于 Host state，不能挂载进 Agent Context。

每个节点只能写自己的 `state/nodes/<nodeId>/`。Agent/CLI 不能直接写 Host state；它只通过 Result MCP 提交，最终由对应 Host stage 写入该节点目录。

## 2. 已确认的边界

- 节点进入 scheduler 时立即创建 `meta.json`，不是成功后补写。
- `pending -> ready -> running -> terminal` 的每次状态迁移都原子更新同一个文件。
- 终态为 `succeeded`、`failed`、`skipped` 或 `cancelled`。
- 终态不可修改；attempt/resume 必须通过显式的 attempt 记录表达，不能覆盖历史。
- `succeeded` 节点恰好一个 canonical output，其他 output 必须是 derived。
- `failed` / `skipped` / `cancelled` 只有 `meta.json` 与允许的诊断，不生成业务 output。
- 节点目录和 output 文件是否存在不能代替 `meta.status`。
- `succeeded` 节点缺少声明 output 是 Host invariant failure。
- `skipped` 节点在 reduce result-ref list 中解析为 `null`；严格 result ref fail closed。
- v1 不实现 Host 崩溃后的自动恢复。非 terminal 节点留下 output 时，一律视为不可消费的残留。
- 非 terminal 残留文件可在 retry 前 best-effort 删除或 quarantine；绝不自动接管为成功结果。
- Terminal meta/output 在 workflow 内不删除；cleanup 只处理临时文件、非 terminal 残留和已复制诊断。
- v1 不强制 file/directory `fsync`；Meta commit marker 仍使用 temp + rename。

## 3. 目录与固定文件

```text
state/nodes/<nodeId>/
├── meta.json
├── <canonical-output>.json
└── <derived-output>.json
```

规则：

- 不创建 `outputs/` 子目录。
- Output name 必须匹配 `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`。
- 文件名固定由 output name 推导：`<output-name>.json`。
- `meta` 是唯一保留 output name；`meta.json` 不能成为业务 output。
- 每个节点最多声明 16 个 outputs。
- Agent 不能指定任意 output 文件名。
- 所有 output 与 `meta.json` 位于同一层。

## 4. 生命周期与时间

| 状态        | 何时写入                                       | 主要新增字段                  |
| ----------- | ---------------------------------------------- | ----------------------------- |
| `pending`   | 节点进入 scheduler                             | `enteredAt`、`revision: 1`    |
| `ready`     | 所有 dependencies terminal，已求值 `when=true` | `readyAt`                     |
| `running`   | 开始准备环境或执行 payload                     | `startedAt`                   |
| `succeeded` | finalize 和 output 持久化成功                  | `finishedAt`、outputs、timing |
| `failed`    | activation/context/run/finalize/host 失败      | `finishedAt`、error、timing   |
| `skipped`   | `when=false`                                   | `finishedAt`、timing          |
| `cancelled` | workflow 在节点完成前取消                      | `finishedAt`、timing          |

时间字段：

```text
enteredAt   进入 scheduler 的时间
readyAt     activation=true 后节点进入 ready 的时间
startedAt   真正开始运行 payload 的时间
finishedAt  进入终态的时间
updatedAt   最近一次 meta 写入时间
```

耗时：

```text
totalMs      finishedAt - enteredAt
executionMs  sum(所有 terminal attempt 的 durationMs)
```

Wall-clock 时间用 UTC ISO 8601；duration 由 monotonic runtime timer 计算，避免系统时间调整导致负值。

### 4.1 Activation

Activation 不是节点状态，而是 `when` 的求值结果：

```text
dependencies terminal
  -> evaluate when
     true  -> ready
     false -> skipped
     invalid/unavailable -> failed
```

- 没有 `when` 时 activation=true。
- `when` 读取 result 只形成 dependency，不自动把该 result 挂进 Agent Context。
- `skipped` 表示 activation 明确为 false，不是文件缺失或读取失败。
- Agent 不会因为 activation=true 自动获得整个节点目录的写权限；它仍只能走 Result MCP。

`activation` 使用固定结构：

```json
{
  "evaluated": true,
  "result": false,
  "evaluatedAt": "2026-12-11T02:00:05.000Z",
  "reason": "when",
  "conditionDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
}
```

状态映射：

| 场景                        | evaluated | result | evaluatedAt | reason                        |
| --------------------------- | --------- | ------ | ----------- | ----------------------------- |
| pending                     | false     | null   | null        | null                          |
| 无 when                     | true      | true   | 时间        | `always`                      |
| when=true                   | true      | true   | 时间        | `when`                        |
| when=false                  | true      | false  | 时间        | `when`                        |
| activation error            | true      | null   | 时间        | `when`                        |
| cancelled before evaluation | false     | null   | null        | `cancelled-before-evaluation` |

`reason` 是 enum，不保存自由文本。`conditionDigest` 记录实际执行的编译后 `when` AST；`always` 和未求值场景为 null。Activation error 的业务错误进入 `meta.error`，phase 为 `activation`。

## 5. Output Registry

案案采用 object map，以 output name 作为唯一 key，不重复保存 `name` 和固定推导出的 `file`：

```json
"outputs": {
  "candidates": {
    "contract": "normalized-candidates@1",
    "canonical": true,
    "digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "bytes": 2451
  },
  "judge-context": {
    "contract": "judge-context@1",
    "canonical": false,
    "derivedFrom": "candidates",
    "digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "bytes": 1830
  }
}
```

对应文件：

```text
state/nodes/normalize-candidates/
├── meta.json
├── candidates.json
└── judge-context.json
```

语义：

- `contract` 是 output 完整 JSON document 的 contract。
- `canonical` 标记节点唯一主结果。
- `canonical: true` 禁止声明 `derivedFrom`。
- `canonical: false` 必须声明 `derivedFrom`。
- `derivedFrom` 必须是同节点另一个 output name。
- Derived chain 可包含多个 derived output，但必须无环并最终指向 canonical output。
- `digest` 默认使用 SHA-256，格式固定为 `sha256:<64 lowercase hex>`。
- `bytes` 是持久化文件精确字节数。
- `meta.outputs` 是 output 索引的唯一权威来源。

## 6. Succeeded 示例

```json
{
  "format": "node-meta@1",
  "workflowRunId": "run-2026-12-11-example",
  "workflowId": "pr-review",
  "workflowVersion": 2,
  "nodeId": "normalize-candidates",
  "nodeType": "reduce",
  "revision": 4,
  "status": "succeeded",
  "currentAttempt": 1,
  "attempts": [
    {
      "index": 1,
      "kind": "initial",
      "status": "succeeded",
      "startedAt": "2026-12-11T02:00:00.100Z",
      "finishedAt": "2026-12-11T02:00:00.250Z",
      "backend": null,
      "sessionId": null,
      "resumeCount": 0,
      "durationMs": 150,
      "exitCode": null,
      "signal": null,
      "errorCode": null,
      "diagnostics": {
        "directory": "agent-diagnostics-normalize-candidates-attempt-1-xxxx",
        "mode": "summary",
        "manifestDigest": "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
      }
    }
  ],
  "dependencies": ["review-correctness", "review-tests", "review-security"],
  "activation": {
    "evaluated": true,
    "result": true,
    "evaluatedAt": "2026-12-11T02:00:00.050Z",
    "reason": "always",
    "conditionDigest": null
  },
  "enteredAt": "2026-12-11T02:00:00.000Z",
  "readyAt": "2026-12-11T02:00:00.050Z",
  "startedAt": "2026-12-11T02:00:00.100Z",
  "finishedAt": "2026-12-11T02:00:00.250Z",
  "updatedAt": "2026-12-11T02:00:00.250Z",
  "timing": {
    "totalMs": 250,
    "executionMs": 150
  },
  "outputs": {
    "candidates": {
      "contract": "normalized-candidates@1",
      "canonical": true,
      "producedByAttempt": 1,
      "digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "bytes": 2451
    },
    "judge-context": {
      "contract": "judge-context@1",
      "canonical": false,
      "derivedFrom": "candidates",
      "producedByAttempt": 1,
      "digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "bytes": 1830
    }
  },
  "error": null
}
```

## 7. Skipped 示例

```json
{
  "format": "node-meta@1",
  "workflowRunId": "run-2026-12-11-example",
  "workflowId": "pr-review",
  "workflowVersion": 2,
  "nodeId": "review-security",
  "nodeType": "agent",
  "revision": 3,
  "status": "skipped",
  "currentAttempt": 0,
  "attempts": [],
  "dependencies": ["router"],
  "activation": {
    "evaluated": true,
    "result": false,
    "evaluatedAt": "2026-12-11T02:00:05.000Z",
    "reason": "when",
    "conditionDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  },
  "enteredAt": "2026-12-11T02:00:00.000Z",
  "readyAt": null,
  "startedAt": null,
  "finishedAt": "2026-12-11T02:00:05.001Z",
  "updatedAt": "2026-12-11T02:00:05.001Z",
  "timing": {
    "totalMs": 5001,
    "executionMs": null
  },
  "outputs": {},
  "error": null
}
```

## 8. Failed 示例

```json
{
  "format": "node-meta@1",
  "workflowRunId": "run-2026-12-11-example",
  "workflowId": "pr-review",
  "workflowVersion": 2,
  "nodeId": "review-security",
  "nodeType": "agent",
  "revision": 4,
  "status": "failed",
  "currentAttempt": 1,
  "attempts": [
    {
      "index": 1,
      "kind": "initial",
      "status": "failed",
      "startedAt": "2026-12-11T02:00:00.100Z",
      "finishedAt": "2026-12-11T02:00:09.250Z",
      "backend": "codex",
      "sessionId": "session-xxx",
      "resumeCount": 1,
      "durationMs": 9150,
      "exitCode": 1,
      "signal": null,
      "errorCode": "BACKEND_EXECUTION_FAILED",
      "diagnostics": {
        "directory": "agent-diagnostics-review-security-attempt-1-xxxx",
        "mode": "full",
        "manifestDigest": "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
      }
    }
  ],
  "dependencies": ["router"],
  "activation": {
    "evaluated": true,
    "result": true,
    "evaluatedAt": "2026-12-11T02:00:00.050Z",
    "reason": "when",
    "conditionDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  },
  "enteredAt": "2026-12-11T02:00:00.000Z",
  "readyAt": "2026-12-11T02:00:00.050Z",
  "startedAt": "2026-12-11T02:00:00.100Z",
  "finishedAt": "2026-12-11T02:00:09.250Z",
  "updatedAt": "2026-12-11T02:00:09.250Z",
  "timing": {
    "totalMs": 9250,
    "executionMs": 9150
  },
  "outputs": {},
  "error": {
    "code": "BACKEND_EXECUTION_FAILED",
    "phase": "execution",
    "message": "Codex CLI exited with code 1",
    "retryable": true,
    "issues": [],
    "details": {
      "exitCode": 1,
      "signal": null,
      "sessionId": "session-xxx"
    }
  }
}
```

错误规则：

- `code` 使用稳定的大写机器可读错误码。
- `phase` 固定为 activation/context/execution/finalize/publication/host。
- `message` 只保存 sanitized summary，不包含凭据、prompt、headers 或 response body。
- `retryable` 只是建议；是否重试仍服从 workflow 策略。
- `issues` 最多 20 条，用于 schema/validation 多错误，包含 code/path/message。
- `details` 首版只允许 exitCode/signal/sessionId，禁止任意扩展对象。
- 原始异常和完整日志只进入受控 diagnostics/host.log。

## 8.1 Attempts、Resume 与 Retry

- `initial`：节点首次执行，attempt index=1。
- `resume`：根据 node 显式配置的错误码和 prompt 资源执行，复用同一 attempt、backend session、ResultDraft、Result MCP socket、worktree 和 deadline，增加该 attempt 的 `resumeCount`。
- `retry`：追加新的 attempt，使用新的 ResultDraft 和 backend session，但复用同一个 node directory 和同样的逻辑 output 路径。
- Attempt 进入 `succeeded` / `failed` / `cancelled` 后，该条记录不可修改。
- Node 只有 `succeeded` / `skipped` 是最终不可重开的终态。
- Node 处于 `failed` / `cancelled` 时允许显式 retry；top-level status 可回到 `running`，旧 attempt 历史保持不变。
- 每个 output 的 `producedByAttempt` 指向实际生成最终文件的 attempt。
- Retry 前清理 non-terminal 残留 output；最终 output 文件路径保持不变。
- `currentAttempt=0` 且 `attempts=[]` 表示节点尚未启动过执行，例如 pending 或 skipped。

## 8.2 Attempt Diagnostics

Diagnostics 属于 attempt，而不是 node 顶层：

```text
diagnostics/
└── agent-diagnostics-<nodeId>-attempt-<index>-<random>/
    ├── manifest.json
    ├── summary.md
    ├── commands.jsonl
    ├── events.jsonl
    ├── result.json
    ├── host.log
    ├── gateway.jsonl
    └── native.jsonl
```

规则：

- 每次 retry 创建新的 diagnostics directory。
- Resume 复用同一 attempt 的 diagnostics directory 并追加记录。
- `meta.attempts[].diagnostics` 保存 directory identifier、mode 和 manifest digest。
- `manifest.json` 固定文件名，登记文件 name、bytes、digest、redaction 状态。
- `summary.md`、`commands.jsonl`、`host.log` 必须存在；其他文件按 backend/flow 条件产生。
- `native.jsonl` 只在 diagnostic mode=`full` 时产生。
- Diagnostics 是 best-effort，不代表节点业务结果。
- 日志正文不写入 meta，meta 只保存引用和 manifest digest。
- 所有文件写入前执行 exact-secret、Authorization 和 credential-format redaction。
- 继续沿用现有 diagnostics 限额：command tail 16 KiB、commands total 5 MiB/1,000 条、host.log 1 MiB、gateway 100 条/256 KiB、events/native 单条 64 KiB 且各 8 MiB。
- GitHub repository workflows 的 artifact retention 保持 7 天。

## 9. Validation ownership

校验分为三层，职责不能混用。

### 9.1 Zod Shape：运行时类型与生成契约

Zod 是运行时和 TypeScript 语义的 source of truth：

```text
NodeMetaShape
  -> z.infer<typeof NodeMetaShape> = NodeMeta
  -> generate node-meta.schema.json
```

要求：

- 使用 `z.discriminatedUnion("status", ...)` 表达 `pending/ready/running/succeeded/failed/skipped/cancelled` 的状态专属 shape。
- 使用 strict object，未知字段直接拒绝。
- JSON Schema 只从 Zod shape 生成，不尝试把 refinements 完整表达为 JSON Schema。
- Checked-in `node-meta.schema.json` 是 generated artifact，供文档、编辑器和未来非 TypeScript 消费者使用。
- 必须提供 drift test：重新生成 shape schema，格式化后与 checked-in 文件逐字节比较；不一致时输出生成命令。
- 直接开发依赖固定为 `zod-to-json-schema@3.24.6`，不依赖传递安装。
- 生成器只接受 `NodeMetaShape`，固定 `$schema`、`$id` 和稳定 definitions 顺序，不写时间戳或随机值；输出统一 LF 并通过 Prettier。
- Refinement 错误映射至少包括 `META_SCHEMA_INVALID`、`META_CANONICAL_COUNT`、`META_DERIVED_INVALID`、`META_STATUS_TIMING_INVALID`、`META_ATTEMPT_INVALID`、`META_DIAGNOSTICS_INVALID`。

实现模块边界：

```text
src/flows/node-meta.ts
  -> NodeMetaShape
  -> NodeMetaSchema = NodeMetaShape.superRefine(...)
  -> type NodeMeta
scripts/generate-node-meta-schema.ts
  -> deterministic shape-only JSON Schema generation
test/node-meta-schema.test.ts
  -> shape generation drift test
  -> semantic and filesystem-boundary tests
```

### 9.2 Zod Refinement：运行时语义校验

`NodeMetaSchema.superRefine(...)` 负责 shape 无法表达的约束：

- `succeeded` 恰好一个 canonical output；
- 非 canonical output 必须有 `derivedFrom`；
- `derivedFrom` 指向同节点 output，且无环；
- canonical output 不允许声明 `derivedFrom`；
- status/timing/activation 一致性；
- output registry 与附带的 workflow dependencies 一致；
- 结构化 issue path 和 error code，供 Host/Result MCP 使用。

Refinement 产生稳定、可机器消费的错误，不只返回自然语言字符串。

### 9.3 Host Verifier：文件系统完整性

唯一的 `nodeId` 已经决定唯一的节点目录。并发节点不会写同一个 output 文件，因此 v1 不需要全局文件锁或跨节点 revision CAS。

`verifyNodeOutputs(meta, nodeDirectory)` 只用于关键完整性边界，不能在每次 Context/Agent 读取时重复执行：

- Node finalize：写完后计算 digest/bytes，并验证一次即将提交的 output。
- Publish preflight：重新验证 publisher 实际输入文件的 bytes/digest。
- Explicit integrity audit：诊断或 Host verification 命令可以主动重算。
- Recovery：v1 不自动恢复，因此没有默认 recovery 校验路径。

边界验证包括：

- output 文件存在且是普通文件；
- 拒绝 symlink 和越界路径；
- 单个 output 最大 `5 MiB`；
- 单节点全部 output 总计最大 `16 MiB`；
- `meta.json` 最大 `256 KiB`；
- `bytes` 等于真实文件大小；
- `digest` 等于真实文件 SHA-256；
- terminal output 和 terminal meta 设置为 `0400`；
- `revision` 单调且与状态迁移记录一致；
- missing output、bad bytes、digest mismatch、超限都 fail closed。

Agent/Context 读取仍检查 `meta.status=succeeded`、output 登记和文件存在，但默认不重新计算 digest。Terminal output 已只读且 writer 唯一，默认信任 Host state 边界。

写入隔离规则：

- 每个 node 同时最多一个 active writer；
- resume/retry 必须串行执行；
- scheduler 只在 output 持久化完成并提交 terminal meta 后满足依赖；
- consumer 只读取 `succeeded` meta 中登记的 output；
- v1 revision 只用于审计和重复 finalize 检测，不做 expected-revision CAS；
- 已 terminal 的 output 不允许原地修复；修复只能通过新的 attempt 重新执行；
- cleanup 不删除终态 meta/output。

建议错误分组：

```text
META_SCHEMA_INVALID
META_CANONICAL_COUNT
META_DERIVED_INVALID
META_STATUS_TIMING_INVALID
META_OUTPUT_MISSING
META_OUTPUT_NOT_REGULAR
META_OUTPUT_SYMLINK_REJECTED
META_OUTPUT_BYTES_MISMATCH
META_OUTPUT_DIGEST_MISMATCH
META_OUTPUT_TOO_LARGE
META_OUTPUT_TOTAL_TOO_LARGE
META_TOO_LARGE
META_OUTPUT_NOT_READ_ONLY
META_NONTERMINAL_RESIDUAL
META_REVISION_INVALID
```

### 9.4 Compiler/Runtime 必须强制的语义

JSON Schema 无法完整表达以下约束：

1. 每个 `succeeded` node 恰好一个 `canonical: true` output。
2. 每个非 canonical output 必须提供 `derivedFrom`。
3. `derivedFrom` 必须指向同节点存在的 output，且不能形成环。
4. Canonical output 不能声明 `derivedFrom`。
5. `meta.outputs` 的 key 不得为 `meta`，不得与保留文件冲突。
6. `revision` 每次状态迁移严格递增。
7. 终态后 output registry 不可修改。
8. `status=skipped` 时 activation result 必须为 false。
9. `status=pending/ready` 时不能存在 outputs。
10. `status=running` 时可以存在 ResultDraft，但不得对外暴露 canonical output。
11. `finishedAt`、duration 和终态必须一致。
12. `digest` 和 `bytes` 必须与实际文件一致。
13. Error message 必须脱敏，不能包含 credentials、prompt、headers、Authorization 或 response body。
14. Error issues 最多 20 条，details 只能使用已声明字段。
15. Attempt index 从 1 开始并且唯一；除前前活动 attempt 外，历史 attempt 字段不可修改。
16. `producedByAttempt` 必须指向同节点存在且已 terminal 的 attempt。
17. Diagnostics directory 必须属于对应 attempt；resume 不创建新目录，retry 必须创建新目录。
18. Diagnostic manifest 必须存在且 digest 匹配；diagnostics failure 只记录 warning，不改变节点业务结果。

## 10. Run 与 Node 唯一性

- `workflowRunId` 由 Host 在每次 workflow invocation 开始时生成一次，建议使用 lowercase UUIDv4；相同 invocation 内所有节点共享。
- `workflowRunId` 不直接使用 GitHub `run_id`，也不跨 workflow invocation 复用。
- 标准 run root 为 `$RUNNER_TEMP/agent-workflow-<workflowRunId>/`。
- Compiler 必须拒绝同一 workflow plan 中重复的 `nodeId`。
- Resume 和 retry 复用同一 node directory。
- 新的 workflow invocation 创建新的 run root 和 node directories。

## 11. NodeResult Read Model

`NodeMeta` 是持久化模型；`NodeResult` 是 ResultStore 提供给 Host 的只读 view。二者不能混用。

```ts
type NodeResult<T = unknown> =
  | {
      status: "pending" | "ready" | "running";
      meta: NodeMeta;
      outputs: Readonly<Record<string, never>>;
    }
  | {
      status: "skipped";
      meta: NodeMeta;
      outputs: Readonly<Record<string, never>>;
    }
  | {
      status: "failed" | "cancelled";
      meta: NodeMeta;
      outputs: Readonly<Record<string, never>>;
      error: NodeError;
    }
  | {
      status: "succeeded";
      meta: NodeMeta;
      canonical: NodeOutputRef<T>;
      outputs: Readonly<Record<string, NodeOutputRef<unknown>>>;
      readOutput<R = unknown>(name: string): Promise<R>;
      readCanonical(): Promise<T>;
    };
```

规则：

- `NodeResult` 不包含磁盘路径，只暴露 output metadata 和读取函数。
- `readOutput` 默认只检查 `succeeded` meta、output 登记和文件存在，不重复计算 digest。
- `readCanonical<T>()` 等价于按唯一 canonical output name 读取。
- `skipped` 没有 outputs，也不提供读取函数。
- `failed/cancelled` 必须带非空 error view。
- Active states 不向调用方暴露 ResultDraft 内容。
- Result resolver 通过 `NodeResult` 判断 value/null/unavailable，不直接读取 `meta.json` 或目录结构。
