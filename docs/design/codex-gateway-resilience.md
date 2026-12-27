# Managed Responses Gateway pacing and retry design

> 状态：confirmed（D01-D06）
>
> 关联 Issue：[#177 · Pace and retry upstream model requests at the managed gateway](https://github.com/cityofstars-UniApp/claude-code-action/issues/177)
>
> 实现状态：已实现 D01-D06。第 9 节按 [#182](https://github.com/cityofstars-UniApp/claude-code-action/pull/182) 更新流错误的处理。
>
> 相关文档：[Codex backend](../base-action/backend/codex.md) · [Architecture overview](overview.md) · [Scheduler](workflow/scheduler.md) · [Diagnostics](workflow/diagnostics.md)

## 1. 目标

在 Host-owned 的 managed Responses gateway 层解决两类问题：

1. 同一 v2 workflow invocation 内，多个并行 Agent node 同时向同一个上游 provider 发出请求，缺少共享的主动限速，容易形成突发流量并触发上游 `429`。
2. 上游 `429`、瞬态 `5xx` 或响应前网络失败会直接暴露给 Codex；一个短暂错误会导致整个并行流程 fail-fast，并可能被 Codex event reducer 误判为 `PROTOCOL_ERROR`。

目标结果是：

- 同一次 invocation 内的所有 Agent node 共享一份按上游 bucket 划分的主动限速预算；
- 安全的上游失败在到达 Codex 之前得到有界重试；
- `429` 后的共享冷却可以阻止其他并行节点继续形成惊群；
- 重试耗尽后，Codex 和工作流诊断能明确报告 backend/upstream failure，而不是协议错误；
- 成功响应的流式透传、上游凭据隔离和现有路由行为保持不变。

## 2. 范围与非目标

### 2.1 In scope

- 一次 Action job / v2 workflow invocation 内唯一的 loopback Responses HTTP 服务；
- 所有 node 使用同一个服务、端口和 run-scoped bearer token；
- 每个 node attempt 使用独立 path 标签关联诊断和清理，但不把 path 当作鉴权边界；
- 按上游 provider/route 划分共享 bucket；
- 并发上限、请求起始 pacing、有界 FIFO 队列；
- `429`、瞬态 `5xx`、响应前网络失败的有界 gateway retry；
- `Retry-After`、指数退避和 jitter；
- 请求取消、gateway shutdown、workflow deadline 与清理；
- 不记录敏感内容的诊断；
- Codex event reducer 对 `error` 后跟 `turn.failed` 的正确失败归类；
- 确定性单元测试、workflow 并行测试和本地集成测试。

### 2.2 Out of scope

- 跨 GitHub runner job、跨 workflow run 或跨仓库的全局限速；
- 外部共享 limiter service 或分布式配额；
- 重试模型内容错误、无效请求、鉴权失败；
- 在 `2xx` body/SSE 已开始交付后透明重试；
- 重试整个 workflow、整个 PR review 或单个 Agent node；
- 新增 provider、模型、凭据或改变 model routing；
- 修改 PR review 发布、授权或安全检查；
- 第一版中向仓库暴露可任意调节的 retry/pacing 变量。

## 3. 实施前的行为

### 3.1 Gateway 拓扑

v2 workflow 中，当前每个 managed Agent node attempt 都会独立调用 `startResponsesGateway`：

- 每个 gateway 有独立的 loopback 端口和随机 bearer token；
- 每个 gateway 独立持有该 node 需要的上游 route 和 API key；
- 但所有 gateway 最终请求的是同一个上游 provider endpoint；
- 因此并行 node 共享上游配额，却不共享任何 limiter 状态。

相关实现：[src/managed-agent.ts](../../src/managed-agent.ts)、[src/codex/responses-gateway.ts](../../src/codex/responses-gateway.ts)。

`AGENT_MAX_PARALLEL_NODES` 只限制同时运行的 workflow node 数量。它既不限制单个 node 的多次模型请求，也不能阻止多个 node 在同一时刻发起请求或重试。

### 3.2 原有重试与失败处理

当前 `startResponsesGateway` 在第一次上游 `fetch` 后：

- 非 `2xx` 响应会取消上游响应体并直接返回通用 gateway error；
- 没有重试，也不解析 `Retry-After`；
- 没有共享队列、并发额度、请求起始间隔或 cooldown；
- `429` 会直接到达 Codex，成为一次 turn failure。

部分单模型/同 key 场景当前还可以绕过 loopback gateway 直连 provider，因此仅在 gateway 内增加策略并不能覆盖所有 managed Codex 路径。

### 3.3 原有 reducer 误判

Codex 原生事件出现：

```text
error
turn.failed
```

时，[base-action/src/backends/codex/execution.ts](../../base-action/src/backends/codex/execution.ts) 先把 `error` 标记为 failure，随后把后续 `turn.failed` 当作 terminal event 之后的数据，从而产生 `PROTOCOL_ERROR`。真实原因应为 backend/upstream failure。

## 4. 术语与权威边界

- **Run scope**：一次 Action job 内的一个 v2 workflow invocation。同一次 GitHub workflow run 中若有多个独立 job，它们不共享内存状态。
- **Shared gateway**：整个 run scope 唯一的 loopback HTTP 服务。它拥有一个端口和一个 run-scoped bearer token。
- **Node path tag**：每次 Codex CLI execution（initial turn、resume turn 或 retry attempt）使用的入口 path，例如 `/nodes/<opaque-execution-id>/v1`。它用于关联 `stageId`/`attemptIndex`/`turnKind`、诊断 sink 和该 execution 的活跃请求，不是鉴权边界。
- **Bucket**：上游限速和冷却的共享域，由 `provider + 规范化 upstream origin + path` 组成。Inbound node path 不参与 bucket identity。
- **Permit**：请求获准向上游发起 `fetch` 后持有的配额。成功响应期间 permit 持有到流结束、取消或错误；非成功响应在记录结果后释放。
- **Committed response**：gateway 已决定把上游响应头或 body/SSE 交给 Codex。`2xx` 一旦成为 committed response，就不再透明重试。

Issue #177 跟踪需求和验收；代码与测试是最终行为权威。本文记录已确认设计和实施契约。

## 5. 已确认架构（D01）

采用“每个 workflow invocation 一个 HTTP 服务、一个端口、一个 token，所有 node 共享”：

```text
Node A -> /nodes/<exec-A>/v1 ─┐
Node B -> /nodes/<exec-B>/v1 ─┼─> Shared loopback HTTP server
Node C -> /nodes/<exec-C>/v1 ─┘        │
                                          ├─ node context / diagnostics / cancel
                                          ├─ shared limiter and FIFO queues
                                          ├─ shared retry and 429 cooldown
                                          └─ upstream provider endpoint
```

D01 的确认内容：

- 不再为每个 node 创建独立的 `startResponsesGateway`、端口或 token；
- 不再引入跨多个 per-node gateway 的独立 coordinator；
- 整个 invocation 只有一个 loopback server、一个端口、一个 run-scoped token；
- 限速、队列、并发 permit、retry 和 bucket cooldown 直接由该 server 持有；
- 所有 node 的请求都经过同一个 server，因此共享同一套 bucket 限速与队列；
- 每个 Codex CLI execution 仍有自己的 path 标签，用于诊断、请求归属和该 execution 的 cleanup；
- Node path 不是安全边界，不提供额外的模型权限；
- Codex CLI 仍然只拿到 loopback token，拿不到上游 API key；
- server 在 workflow invocation 结束时关闭，token 随之失效。

每 node 独立 token 在原始设计中曾用于保留 per-node gateway。该方案已被 D01 取代：当前 workflow 中所有 node 属于同一 run scope，并使用相同的 run-level backend/model 权限，因此 per-node token 没有形成有意义的额外权限隔离。

### 5.1 Inbound path 与限速 bucket 的关系

所有 node 的请求都参与限速。需要区分两个不同的 path：

```text
Inbound  node path       /nodes/<exec-A>/v1/responses
Outbound upstream path   https://opencode.ai/inference/go/openai/v1/responses
```

- Inbound node path 只用于在共享 server 内找到该 Codex execution 的上下文、诊断 sink 和取消句柄；
- Bucket identity 只由 outbound provider + 规范化 upstream origin + path 计算；
- Inbound node path 有意不参与 bucket identity；
- 因此 Node A、B、C 虽然进入不同入口 path，仍进入同一个上游 bucket，共享并发额度、token bucket、等待队列和 `429` cooldown；
- 如果 inbound node path 参与 bucket，每个 node 会获得独立额度，重新产生本 Issue 要解决的并行突发问题。

例如三个 review node 都调用 OpenCode：

```text
Node A /nodes/exec-A/v1 -> bucket(opencode, opencode.ai, /inference/go/openai/v1)
Node B /nodes/exec-B/v1 -> same bucket
Node C /nodes/exec-C/v1 -> same bucket

三个请求共享一个并发上限、一个请求启动节奏和一个 cooldownUntil。
```

不同 provider 或不同 upstream host/path 才进入不同 bucket，互不阻塞。

### 5.2 Shared server、execution registration 与 resume/retry 生命周期

两个生命周期必须分开：

- **Server 生命周期**：整个 workflow invocation。Server、端口和 run-scoped token 在第一个 node 执行前创建，直到 invocation 正常结束、fail-fast abort 或 workflow timeout 才关闭。
- **Execution registration 生命周期**：每次 `runManagedAgent` / Codex CLI 进程执行。它对应 initial turn、resume turn 或 retry attempt 中的一次 CLI execution。

每次 execution 注册自己的 inbound path，并向 shared server 提供：

- opaque execution id 到 `stageId`、`attemptIndex`、`turnKind` 的映射；
- 本次 execution 的 allowed route/模型集合；
- 本次 execution 的诊断 sink；
- 本次 execution 当前活跃请求的取消句柄；
- 本次 execution 的 cleanup 状态。

CLI execution 结束或失败时：

1. 停用对应 inbound path，后续请求不能继续使用它；
2. 取消仍由该 execution 持有的活跃请求；
3. 释放其 permit 和队列等待项；
4. 移除 path 映射；
5. **不停止 shared server**，其他 node 和后续 resume/retry 继续使用同一个端口和 token。

只有整个 workflow invocation 结束时才关闭 server，并取消所有剩余请求。

因此：

- **Resume**：同一 node attempt 的第一次 execution 结束后会清理它自己的 path 和 CLI 进程；resume execution 在该 attempt 仍存活时向同一个 shared server 注册新的 path，使用相同端口和 run-scoped token 重新连接。Bucket 限速状态和 cooldown 不清空。
- **Retry attempt**：新 attempt 会以新的 `attemptIndex` 注册新 path，但仍连接同一个 shared server，并继承该 invocation 内的 bucket 限速和 cooldown。
- **Sibling fail-fast / workflow abort**：整个 invocation 终止时不再允许 resume/retry，shared server 取消所有 registration 并关闭。

当前 `runManagedAgent` 的 cleanup 会调用自己的 `gateway.stop()`。实现 D01 时必须拆成两个操作：

- execution cleanup：只撤销本次 execution 的 path registration，并终止本 execution 的 CLI；
- invocation cleanup：由 workflow production runtime 调用，负责停止 shared server 并使 token 失效。

任何单次 CLI execution 的失败都不得停止 shared server。

Node path 共享同一个 bearer token，因此它只提供操作上的归属和清理，不提供不可伪造的身份认证。当前 run 内所有 node 具有相同模型权限；如果未来出现 per-node 模型权限隔离需求，再单独设计 per-node capability，不在本次范围中。

## 6. 限速与路由契约

### 6.1 Bucket identity

Bucket 由以下非敏感字段派生：

```text
provider + normalized upstream origin + normalized upstream path
```

- 不按 loopback port 划分；
- 不按 inbound node path 划分；
- 不按 API key 划分，也不记录 API key；
- 同一 provider 下的 main/subagent 模型共享 bucket，因为 `429` 往往是 provider/账号级；
- 不同 provider 或不同上游 host/path 使用不同 bucket，互不阻塞；
- `model` 作为诊断属性记录，不参与 bucket identity。

### 6.2 每 bucket 的共享状态

每个 bucket 维护：

- 当前被占用的并发 permit 数；
- token bucket 的可用 token 和下一次补充时间；
- 最近一次允许请求启动的时间；
- 共享 `cooldownUntil`；
- 有界 FIFO waiter 队列；
- 有界计数器：排队、限流、429、重试、取消、队列满、超时等。

### 6.3 已确认的初始策略

以下为 D04/D05 已确认的 Host-owned 固定初值。首版不新增 Action input 或 GitHub Variable；测试可注入 clock、random 和 policy。

| 项                       | 已确认值 | 说明                               |
| ------------------------ | -------: | ---------------------------------- |
| 每 bucket 最大并发响应流 |        3 | permit 覆盖完整响应体/SSE 生命周期 |
| 起始 burst               |        2 | token bucket 初始容量              |
| token 补充速度           |  1 个/秒 | 约 60 次请求启动/分钟              |
| 最小启动间隔             |    250ms | 即使有 token 也不在同一时刻启动    |
| 每 bucket 队列上限       |       32 | 队列项不持有请求体                 |
| 最大排队等待             |      60s | 同时受 workflow deadline 约束      |
| 最大尝试次数             |        3 | 1 次初始请求 + 2 次重试            |
| `429` 计算退避起点       |       5s | 无有效 `Retry-After` 时使用        |
| `429` 单次退避上限       |      30s | 不超过剩余 wait budget             |
| `5xx`/网络退避起点       |       1s | 与 `429` 分开                      |
| `5xx`/网络单次退避上限   |       8s | 不超过剩余 wait budget             |
| 单逻辑请求总重试等待预算 |      60s | 不含正常排队和实际上游执行时间     |

这些数值是已确认的第一版策略。如果 hosted 观测证明需要调优，再另行设计受约束的配置接口。测试通过注入 clock、random 和 policy 覆盖边界，不依赖真实时间。

## 7. 请求生命周期与重试状态机

### 7.1 正常执行

1. Shared server 接收请求，校验 run-scoped bearer token 和 active inbound node path。
2. Server 从 path 上下文读取该 Codex execution 的 allowed route、诊断 sink 和取消句柄。
3. Server 完成 JSON 校验、模型路由和上游 header 构造。
4. Server 按 outbound route 计算 bucket，并申请 permit。
5. 若队列已满或排队等待超过预算，立即以有界 gateway error 失败，不继续放大上游负载。
6. 获得 permit 后，使用已构造好的同一请求 body 和 headers 发起一次上游 `fetch`。
7. 上游返回 `2xx` 时，gateway 原样透传状态、content type 和流式 body。
8. Permit 在响应体读完、客户端取消、流错误、execution cleanup 或 gateway shutdown 时恰好释放一次。

成功流不得被整段缓冲。需要包装 `ReadableStream`，确保上游 EOF、reader 取消、客户端断开和 `cancel()` 都能释放 permit，并且不会 double-release。

### 7.2 可重试失败

仅对以下尚未形成 committed response 的失败重试：

- HTTP `429`；
- HTTP `500 / 502 / 503 / 504`；
- `fetch` 在返回任何响应之前抛出的网络/连接错误。

不重试：

- `400 / 401 / 403 / 404` 等客户端错误；
- disabled redirect；
- 本地请求校验失败；
- 已收到 `2xx` header 后，body/SSE 中途断开或报错；
- 已开始向 Codex 交付 body 后的任何错误；
- request abort、workflow timeout、gateway shutdown。

### 7.3 `429` 与共享 cooldown

收到 `429` 时：

1. 立即取消上游错误响应体，不读取或记录其内容；
2. 优先解析合法的 `Retry-After`，支持 delta-seconds 和 HTTP date；
3. 缺失或非法时，使用有界指数退避加 jitter；
4. 将同一 bucket 的 `cooldownUntil` 更新为 `max(existing, now + delay)`；
5. 释放当前 permit，再等待并重新排队；
6. 其他同 bucket 的 waiter 在 cooldown 之前不会被放行；
7. 无关 bucket 不受影响。

Retry 在 backoff/cooldown 期间不持有 permit，并在恢复后进入 bucket 队列尾部，避免持续插队。Cooldown 结束后仍经过 token bucket 和最小启动间隔，防止多个 waiter 同时恢复形成第二波惊群。

### 7.4 瞬态 `5xx` 与网络错误

这类错误只应用当前逻辑请求的退避，不写入共享 bucket cooldown。每次重试前重新申请 permit；总尝试次数和总等待时间都受 Host-owned 预算约束。

### 7.5 重试耗尽与返回

重试耗尽后，返回最后一次上游失败的有界状态，不吞掉真实类别：

- 最后是 `429` 时返回 `429`；
- 最后是瞬态 `5xx` 时保留该类状态或映射为稳定的 gateway upstream failure；
- 最后是响应前网络错误时返回 `502`；
- 不向上游错误体透传或回显任何原文。

Gateway 自身的“队列已满”“排队超时”属于本地过载错误，不在同一逻辑请求内继续重试，避免自我放大。

### 7.6 取消与截止时间

所有队列等待、cooldown、backoff、fetch 和流透传都必须监听：

- 当前下游 HTTP request 的 `AbortSignal`；
- 对应 node attempt 的 cleanup signal；
- 整个 workflow invocation 的 cancellation/deadline signal；
- shared server shutdown signal。

Abort 时必须：

- 取消正在进行的 timer 和 fetch；
- 立刻从 waiter 队列移除并唤醒后续 waiter；
- 取消已获得的 permit，且只释放一次；
- 取消上游响应体或 reader；
- 不再发起下一次尝试。

### 7.7 Resume 与 retry 的重新连接保证

Gateway 内部 retry 和 Codex node 的 resume/retry 是两层不同机制：

- Gateway retry 发生在同一个 HTTP 请求尚未 committed response 时，Codex 不需要重新连接；
- Node resume/retry 会启动新的 Codex CLI execution，因此必须重新连接 shared gateway。

D01 通过以下契约保证重新连接：

1. Shared server 的端口和 run-scoped token 属于整个 workflow invocation，不随某次 Codex CLI execution 结束而失效。
2. 每次 initial、resume 或 retry execution 都向仍存活的 shared server 注册新的 inbound path。
3. Resume execution 使用同一个 Codex session id 继续原对话，并通过新注册的 path 使用同一个 gateway 端口和 token。
4. Server 不重置 bucket limiter、FIFO 队列或 `429` cooldown；恢复执行继续遵守整个 invocation 的共享限速状态。
5. 前一次失败 execution 的 path 必须已撤销，活跃请求必须已取消；新 execution 不复用陈旧连接或陈旧 path。
6. 只有 workflow invocation 自身被取消、超时或结束时才停止 server。单次 node execution 失败、可恢复错误或一次 attempt 失败都不能停止 server。

运行时必须增加确定性测试，模拟 initial execution 失败、resume/retry execution 启动，并验证它连接到同一个 server 端口、使用同一个 run-scoped token、获得新的有效 path，且共享 cooldown 状态没有被重置。

## 8. Gateway 覆盖范围（D02 confirmed）

所有 v2 managed Codex 请求强制经过 shared loopback gateway，取消“单模型/同 key 直接连接 provider”的旁路。

已确认原因：

- 单模型、双模型、主/子 Agent、不同 provider 和 OpenCode 使用一致的重试与 pacing 语义；
- Host 始终保留上游 API key，CLI 只拿到 run-scoped loopback token；
- 避免测试只覆盖 gateway 路径，却在 hosted 直连路径上保留相同的 429 问题。

`CODEX_GATEWAY_ENABLED` 之类的旁路开关不在本次范围内；v2 managed Codex 不存在直连分支。

## 9. Codex reducer 失败归类（D06 confirmed）

[Codex reducer](../../base-action/src/backends/codex/execution.ts) 区分顶层流错误与 turn 终态。

- 顶层 `error` 设置待确认的流错误，之后仍接收 item。若最终收到带有效 usage 的 `turn.completed`，产生一次 `CODEX_STREAM_ERROR_RECOVERED` 警告，继续正常结果校验。
- `turn.failed` 或存在未恢复流错误时到达 EOF，按 backend failure 处理。失败后重复的 `error` 或 `turn.failed` 不重复报告。
- 成功终态后出现任何事件，或失败终态后出现非失败事件，均为协议错误。无效 usage 和已有的协议错误不能通过后续事件恢复。
- 以上均发生在当前 CLI turn。它不创建 [Host 修正 turn](workflow/resume-prompts.md)，也不消耗 Result MCP 恢复预算。

Codex 侧保持稳定的 `BACKEND_ERROR` 归类；HTTP 状态的真实来源是 gateway diagnostics，其中记录最终 `429`/`5xx` 和 retry outcome。本次实现不通过正则解析原始错误 message，不新增基于文本猜测的 `RATE_LIMITED` 错误码。未来只有出现可信的结构化状态字段时才重新评估更细的错误码。

## 10. 诊断与脱敏

### 10.1 为什么保留 node path 诊断标签

Node 级诊断不是限速或重试正确性的必要条件，但在并行 workflow 中有明确用途：

- 定位哪个 node 发起了导致共享 `429` cooldown 的请求；
- 判断另一个 node 是真正收到上游失败，还是仅因共享 cooldown/队列等待；
- 分析哪个 node 的长期 SSE/permit 占用影响了其他 node；
- 区分 node 自身失败、sibling fail-fast 取消和 workflow timeout；
- 保持 gateway request 记录与现有 per-node `stageId`、`summary.md` 和 diagnostics artifact 的对应关系。

Node path 标签只提供操作级归因，不是不可伪造的审计身份。当前同一 run 内所有 node 拥有相同模型权限；如果未来需要不可伪造的 node 身份，再引入 per-node capability。

### 10.2 Per-attempt 记录

扩展现有 gateway diagnostic record，记录有界字段：

- 已有字段：role、provider、model、host、method、path、status；
- 新增字段：node/attempt context、attempt/maxAttempts、queue wait、cooldown wait、backoff delay、retryable、final outcome；
- outcome 取值限定为有界枚举，例如 `success`、`retry`、`exhausted`、`cancelled`、`rejected`、`queue_full`、`queue_timeout`；
- 节点身份沿用当前 per-node diagnostic session 的 `stageId`/`agentName`，由 inbound node path 解析得到。

### 10.3 Run summary

Workflow 诊断增加一次有界汇总：

- 总请求逻辑数、实际上游尝试数、重试数、429 数、5xx/网络数；
- queued、throttled、queue full、queue timeout、cancelled 数；
- 峰值并发、峰值队列深度、最长排队时间；
- 每个 bucket 只记录非敏感 route identity。

### 10.4 禁止记录

任何诊断层都不得记录：

- API key、Authorization header、gateway loopback token；
- OpenCode session header 或其他凭据型 header；
- prompt、请求体、响应体、SSE 内容；
- 上游错误响应体；
- 原始网络异常对象中可能携带的请求头或 body。

## 11. 测试与验收

### 11.1 确定性单元测试

- 一个 shared server 能同时注册多个 node inbound path，所有请求共享同一 bucket；
- 不同 inbound node path 不会拆分成独立 bucket；
- token bucket、burst、最小启动间隔和并发上限的边界；
- FIFO 顺序、重试重新入队、队列满和排队超时；
- 不同 upstream bucket 互不阻塞；
- permit 在成功、失败、取消、流结束和 cleanup 时恰好释放一次；
- 等待队列、backoff、cooldown 和 fetch 各阶段 abort 后不泄漏 timer/waiter/permit；
- `429` 共享 cooldown 阻止同 bucket 其他 node 请求，但不阻塞其他 bucket；
- `Retry-After` 秒数、HTTP date、非法值、过去时间和超大值；
- `429` 后成功、瞬态 `5xx` 后成功、响应前网络失败后成功；
- `400/401/403/404`、redirect 和本地校验失败不重试；
- 重试耗尽、总 wait budget 和 workflow deadline；
- `2xx` 后不重试，SSE/body 只交付一次；
- 成功流式透传无整段缓冲；
- execution cleanup 只撤销对应 path 并取消其请求，不停止 shared server 或其他 node；
- initial execution 失败后的 resume execution 重新连接同一 server/port/token，获得新 path，并保留共享 limiter/cooldown 状态；
- retry attempt 以新 attemptIndex 注册新 path，但仍连接同一 shared server 并继承 bucket 状态；
- 单次 execution 失败不会停止 shared server；只有 invocation cancel/fail-fast/timeout 才关闭 server；
- 诊断字段有界，且不存在 API key、请求体、响应体和上游错误体泄漏。

### 11.2 Reducer 测试

- `error` 后允许交错的 item 和流错误，有效完成时只发一次恢复警告；
- 存在未恢复错误时到达 EOF 仍失败；
- `error` 后跟 `turn.failed` 最终为 `BACKEND_ERROR`，不是 `PROTOCOL_ERROR`；
- 重复 failure terminal 只产生一次 failure diagnostic；
- failure 后的 `item.*` 或 `turn.completed` 仍为协议错误；
- 正常 `turn.completed` 后出现事件仍为协议错误；
- 空流、非法事件和已有协议错误行为不回归。

### 11.3 集成与运行时验收

- 多个并行 Agent node 在同一 invocation 内共享一个 server、一个 token 和一组 bucket 限速状态；
- initial execution 失败后，resume turn 或 retry attempt 能重新连接到同一 server/port/token，且旧 path 已失效；
- 一个 node 的 `429` 能使同 bucket 其他 node 暂停；
- 请求取消、sibling fail-fast、workflow timeout 和 node cleanup 都能及时解除排队；
- 成功响应保持现有流式行为；
- 本地 WSL/Linux fake E2E 覆盖重试和取消；
- full Bun tests、typecheck、format、workflow hardening 和相关 Linux checks 通过。

Hosted acceptance 需要单独记录实际 run URL 和诊断证据，不能由本地 fake 测试推断。

## 12. 决策状态

用户已确认 D01-D06 全部采用方案 A。

| ID  | 决策            | 已确认方案 A                                                                                                        | 状态      |
| --- | --------------- | ------------------------------------------------------------------------------------------------------------------- | --------- |
| D01 | 共享方式        | 一次 invocation 一个 loopback HTTP 服务、一个端口、一个 token；所有 node 共享；node execution path 仅用于诊断和清理 | confirmed |
| D02 | 覆盖范围        | 所有 v2 managed Codex 请求强制走 shared gateway，取消单路由直连旁路                                                 | confirmed |
| D03 | Bucket identity | `provider + normalized upstream origin + path`；同 provider 不同模型共享，inbound node path 不参与                  | confirmed |
| D04 | 配置权威        | 首版为 Host-owned policy 常量，可测试注入，不新增 Action inputs/repo vars                                           | confirmed |
| D05 | 初始策略        | 采用 §6.3 的已确认初值                                                                                              | confirmed |
| D06 | 失败归类        | Codex reducer 输出 `BACKEND_ERROR`；gateway diagnostics 保留准确 `429`/`5xx`，不解析原始错误文本                    | confirmed |

### 未采用方案

- D02 B/C：保留直连旁路或按 flow 白名单会产生不一致的 retry/pacing 行为，因此未采用。
- D03 B/C：按 model 拆分会减弱 provider/账号级 429 保护；只按 provider 拆可能阻塞无关 endpoint，因此未采用。
- D04 B/C：完整 repository variables 或 preset 变量会在首版扩大公共配置面；等 hosted 数据出现后再另行设计。
- D05 B/C：过于保守会明显拖慢并行 flow，过于激进会提高再次触发 429 的风险；采用 balanced 初值。
- D06 B/C：当前没有已证实可信的结构化状态字段；文本启发式不可靠，因此未采用。

### Superseded

- Per-node gateway/token + shared outbound coordinator：D01 已由“单个 run-scoped HTTP 服务、一个端口、一个 token”取代。原方案把每个 node 的 loopback server 当成隔离边界，但在当前单 Action job 进程中，各 node 共享相同 run-level 模型权限；独立 server/token 没有产生有意义的权限隔离，反而增加了端口和状态协调复杂度。

## 13. 实现范围

以下为已确认实现边界：

- 将 `src/codex/responses-gateway.ts` 拆为 run-scoped shared server 与每次 Codex execution 的注册上下文；
- 在 shared server 内实现 bucket limiter、permit、retry、cooldown、stream permit wrap 和诊断回调；
- 修改 `src/managed-agent.ts`：移除单路由直连旁路，每次 Codex CLI execution 向 shared server 注册 execution path、route、诊断和取消句柄；cleanup 只撤销 execution，不停止 server；
- 修改 `src/flows/workflow-production-runtime.ts`：每次 Action invocation 创建、注入并关闭一个 shared server，使 resume/retry execution 能继续连接同一端口和 token；
- 修改 `base-action/src/backends/codex/execution.ts`：failure terminal reducer 修复；
- 扩展 diagnostics schema/session 和相关文档；
- 增加 shared server、bucket、multiple-node 和 reducer 测试。

## 14. 延后事项

- 跨 runner/job/run 的全局限速与共享 429 状态；
- 通过外部网关服务实现分布式配额；
- 根据 hosted 观测数据新增受约束的公开 pacing/retry 配置；
- 对更多 HTTP 状态码细分 retry policy；
- 供应商响应中可信的结构化 rate-limit 分类；
- 不可伪造的 per-node capability；仅在出现 per-node 模型权限差异或安全审计需求时设计。
