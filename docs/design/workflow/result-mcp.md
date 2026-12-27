# Result MCP

> Status: implemented. D03 is retained in the decision log; this page describes the current Result MCP contract. Implementation entry points include `src/mcp/result-contracts.ts`, `result-draft.ts`, `result-broker.ts`, `src/flows/node-result-mcp.ts`, and `src/flows/node-result-store.ts`.
>
> 关联设计：[node-state.md](node-state.md) · [compiler.md](compiler.md)
>
> Discussion status：[decision-log.md](../decisions/decision-log.md)

按节点查阅[提交结构与恢复资源](../../workflows/prompt-assembly/README.md)。[Host 组装器](../agent-prompt-assembly.md)读取实际绑定的契约，Agent 不得自行变更版本。

## 1. 目标

Result MCP 是 Agent 向 Host 提交结构化结果的唯一写通道：

```text
Agent
  -> submit_result / update_result
  -> Host-owned ResultDraft
  -> Host-owned finalize
  -> canonical named output
  -> meta.json
```

它不负责 Agent 间读取，不承担 Context projection，也不是通用数据库。

## 2. 非目标

Result MCP 永不提供：

- `finalize` tool；
- `read_result` / `list_results` / `get_node_result`；
- 任意文件读取；
- 任意 JSON path 查询；
- 跨节点 ResultStore 访问；
- Agent 自定义 contract；
- Agent 指定 output 文件名；
- 任意 MCP server 注册。

Agent 间数据交换只能通过 Host materialize 的只读 Context。

## 3. 信任边界

每次 active attempt 拥有独立：

- ResultDraft；
- Unix domain socket；
- JSON-RPC handler；
- contract binding；
- trusted connection lease；
- diagnostics 记录。

规则：

- socket 权限为 `0600`；
- 每个节点只监听自己的 socket；
- 默认 authorizer 为 deny；
- 只有 Host 开出的 trusted main connection lease 可以调用 `tools/call`；
- subagent、其他 stage 或未知连接不能写入 draft；
- connection disconnect 不会自动 finalize；
- Host 在 CLI 正常退出后才执行 finalize。

## 4. Agent-facing Tools

Result MCP 只有两个工具：

```text
submit_result
update_result
```

qualified names 为：

```text
mcp__result__submit_result
mcp__result__update_result
```

### `submit_result`

输入：

```json
{
  "requestId": "req-001",
  "item": {}
}
```

行为：

1. 校验 `requestId`；
2. 生成 canonical request signature；
3. 同 requestId + 同内容返回原 receipt；
4. 同 requestId + 不同内容返回 `request-conflict`；
5. item-level validator 失败时不写入 draft；
6. 校验通过后追加 entry，递增 draft revision，返回 resultId/receipt。

成功 receipt：

```json
{
  "ok": true,
  "receipt": {
    "operation": "submit",
    "requestId": "req-001",
    "resultId": "result-1",
    "state": "accepted",
    "revision": 1
  }
}
```

### `update_result`

输入：

```json
{
  "requestId": "req-002",
  "resultId": "result-1",
  "operation": "replace",
  "item": {}
}
```

支持：

```text
replace  -> 用完整的新 item 替换已有 entry
withdraw -> 删除已有 entry，且不得携带 item
```

不支持：

- partial patch；
- merge；
- reorder；
- 客户端传入 revision；
- 重开 locked draft；
- 修改其他 attempt 的 draft。

成功 receipt：

```json
{
  "ok": true,
  "receipt": {
    "operation": "update",
    "requestId": "req-002",
    "resultId": "result-1",
    "state": "replaced",
    "revision": 2
  }
}
```

`state` 只允许 `replaced` 或 `withdrawn`。

## 5. Contract Binding

每个 agent/reduce 输入节点在开始前绑定：

```ts
interface AgentValidationBinding<TItem, TResult, TItemContext, TResultContext> {
  itemContractId: string;
  resultContractId: string;
  itemContext: TItemContext;
  resultContext: TResultContext;
}
```

校验职责：

```text
submit_result / update_result
  -> item validator
  -> itemContext

Host finalize
  -> full result validator
  -> resultContext
```

`itemContext` 与 `resultContext` 由 Host 提供，Agent 不能覆盖。示例：

- diff line ranges；
- candidate role；
- node attempt；
- result limits。

contract 必须由 registry 注册；Agent 不能提交 contract ID。

## 6. Draft 状态与限额

ResultDraft 生命周期：

```text
open
  -> validating
  -> locked
```

- `open`：允许 submit/update。
- `validating`：finalize 进行中，拒绝写请求。
- `locked`：完整结果验证成功，永久拒绝写请求。

默认限额：

| Limit             | Value                 |
| ----------------- | --------------------- |
| requestId length  | 128 chars             |
| resultId length   | 64 chars              |
| accepted requests | 1,000                 |
| active items      | 256                   |
| per-item bytes    | 64 KiB                |
| total draft bytes | 512 KiB               |
| JSON-RPC frame    | 2 MiB                 |
| automatic resumes | 1 per logical attempt |

这些限制必须由 Host 强制执行，不能只写在 tool description。

## 7. 幂等与 Revision

- `requestId` 作用域是单个 ResultDraft/attempt。
- 同一个 requestId 重放相同 canonical request 返回相同 receipt。
- 同一个 requestId 携带不同内容返回 `request-conflict`。
- resultId 由 Host 生成，默认 `result-<sequence>`，Agent 不能自行选择。
- update replace/withdraw 会递增 draft revision。
- receipt revision 表示 draft 内逻辑写 revision，不是 node meta revision。
- retry 创建新 draft，requestId/resultId 历史重置；`producedByAttempt` 区分最终文件来源。

## 8. Result Tool Error Envelope

Tool 业务错误使用成功 JSON-RPC response 中的结构化结果：

```json
{
  "ok": false,
  "error": {
    "code": "invalid-item",
    "message": "The submitted item is invalid.",
    "issues": [
      {
        "path": "item.line",
        "message": "line must be a positive integer"
      }
    ]
  }
}
```

允许的 Result error code：

```text
invalid-request
invalid-item
unknown-result
request-conflict
forbidden
missing-result
locked-result
limit-exceeded
internal-error
```

规则：

- `issues[].path` 使用稳定字段路径；
- message 必须 sanitized；
- 不返回 credential、prompt、headers、response body；
- JSON-RPC protocol error 与 tool business error 分开；
- internal error 不泄露底层异常。

## 9. JSON-RPC Protocol Errors

协议层使用标准 JSON-RPC error：

| Code     | Meaning          |
| -------- | ---------------- |
| `-32600` | Invalid Request  |
| `-32601` | Method not found |
| `-32602` | Invalid params   |
| `-32603` | Internal error   |

未知 tool 和未授权 mutation 使用 tool-level `forbidden`，避免暴露 broker 内部行为。

## 10. Host-owned Finalize

`finalize` 不是 MCP tool：

```text
managed CLI exits successfully
  -> Host calls draft.finalize()
  -> full result validator
  -> lock draft
  -> write canonical output
  -> commit node meta
```

Finalize 失败时：

- draft 回到 `open`；
- 记录 finalize error；
- 不移交 output；
- 不让 Agent 直接调用 finalize。

Host 将 Result error 映射到节点 `meta.error`：

| Result error          | Meta error code          | Phase      |
| --------------------- | ------------------------ | ---------- |
| `missing-result`      | `RESULT_MISSING`         | `finalize` |
| `invalid-item`        | `RESULT_INVALID`         | `finalize` |
| `limit-exceeded`      | `RESULT_LIMIT_EXCEEDED`  | `finalize` |
| `internal-error`      | `RESULT_INTERNAL`        | `finalize` |
| 其他 finalize failure | `RESULT_FINALIZE_FAILED` | `finalize` |

Result MCP 对 Agent 继续使用 lower-case Result error code；node meta 使用 upper-case `META_*`/`RESULT_*` 错误码。

## 11. Resume

生产 workflow 对外仍使用 `RESULT_MISSING_RESULT` 和 `RESULT_INVALID_ITEM` 作为终止错误码。下文的短错误码用于选择修正提示词和恢复诊断。

Agent node 可在 `agent.resume.prompts` 中通过注册的 prompt ID 配置 `RESULT_MISSING`（`missing-result`）和 `RESULT_INVALID`（`invalid-item`）。带 shell 的可写 implementation node 还可配置 Host seal 错误 `UNCOMMITTED_CHANGES`。配置中的 `maxResumes` 是同一个 attempt 的总预算，省略时默认 1，可设为 0。

CLI 成功退出后，Host 在实现节点先检查并封存工作区，再 finalize。匹配已配置错误、预算剩余、session 有效且 backend 一致、deadline 未过期且未取消时，Host 在同一 attempt 中重开 trusted connection window，追加一个修正 turn。该 turn 通过[统一组装入口](../agent-prompt-assembly.md)读取绑定的 ResultContract 描述、注册的修正资源与当前草稿的安全投影，复用 session、draft、socket、worktree 和原 deadline。

Specialist 每次提交独立的 summary 或 finding。Host 建议先交 summary，整组校验兼容任意顺序，要求一个有效 summary 和零至二十个 finding。已有 finding 时只补缺失的 summary。草稿进度仅供 Host 组装修正提示，不增加模型工具。

恢复后重新验证实现授权和 base，并重新 seal 后 finalize。再次失败或遇到未配置、不可恢复的错误时，Host 结束 attempt 并释放资源。控制面诊断记录原始和规范化错误码、prompt ID、`resumeCount`、恢复结果和有界脱敏的 dirty path。

## 12. Session、Socket 与 Cancellation

- socket disconnect 不等于结果完成；
- Host 不得因 connection idle 自动 finalize；
- broker close 必须清理自己拥有的 socket inode；
- cancellation 取消当前 turn，关闭 trusted window，不发布 draft；
- resume 必须等待已有连接空闲，超时返回 `request-conflict`，不打开新窗口。新 trusted turn 必须使用新 epoch/lease；
- 同一时刻只允许一个 trusted main connection；
- stale connection 的 tools/call 一律拒绝。

## 13. Attempt 集成

- 每个 retry 创建新的 ResultDraft 和 socket。
- Resume 不创建新 attempt，继续使用当前 draft/socket。
- Attempt 结束时记录：
  - backend/session；
  - resumeCount；
  - result validation/finalize status；
  - tool request counts；
  - final diagnostics manifest digest。
- Node finalize 成功后 output 写 `producedByAttempt`。
- Retry 前清理 non-terminal 残留 output，并创建新 draft。

## 14. Diagnostics

`result-mcp.jsonl` 是有界控制面记录。它与 [full 会话](../../base-action/diagnostics.md#reading-full-sessions) 分开，后者含实际请求、响应、校验与最终结果，可能暴露敏感信息。控制面记录以下信息。

- prompt 事件的 `contractId`、`promptVersion`、草稿 revision 和有效条目计数；

- JSON-RPC event type；
- tool name；
- requestId；
- resultId；
- operation；
- receipt state/revision；
- error code；
- issue count；
- connection epoch；
- finalize/resume start/end 和 error code。

控制面禁止记录以下内容。

- item body；
- prompt；
- model output；
- credentials；
- Authorization；
- headers；
- full validator input/output。

Diagnostics 写入失败不能改变 Result MCP 或节点业务结果。

## 15. 与 Node Meta 的关系

```text
ResultDraft command + item contract
  -> finalize
  -> canonical output file
  -> digest/bytes/producedByAttempt
  -> node meta.outputs
```

- Draft 只存在 Host 内存/临时区。
- 失败 attempt 不产生 canonical output。
- Attempt terminal 后旧 request/receipt 历史不再由 Agent 修改。
- Meta 不保存 draft item body。
- NodeResult read view从已 committed meta/output 构造，不读取 Result MCP。

## 16. 已确认关键点

- [x] 保留 write-only 双工具 `submit_result/update_result`，不开放 finalize/read/validate_result。
- [x] 配置后的自动 resume 最多一次，复用同一 attempt/draft/socket/session/worktree。
- [x] 保留现有 1,000 requests、256 items、64 KiB/item、512 KiB/draft、2 MiB/frame 限额。
- [x] `update_result` 只支持完整 replace 和 withdraw，不支持 partial patch。
- [x] trusted main connection 才能调用 tools；默认 deny，disconnect 不自动 finalize。
- [x] `result-mcp.jsonl` 只记录控制面 metadata，不记录 item/prompt/response 正文。
