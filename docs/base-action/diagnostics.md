# Runner diagnostics

Managed Issue, PR, review, and reusable runs create a diagnostic directory under the runner temp path. Command output and the host log are bounded, while `full` mode can additionally retain the complete observed session. The root Action exposes the directory through the `diagnostic_dir` output; a workflow must upload or otherwise preserve that directory before the job ends.

Diagnostics are best-effort: a diagnostic storage or write failure never changes the Agent outcome. Diagnostics are written by the host, not by the model process. The default `summary` mode filters known credentials and bounds output. In `full`, only Host GitHub credentials and their authentication forms are masked. The Host never passes its GitHub token to the model.

## Artifact layers

Current declarative runs keep five different kinds of state separate. A path appearing in a design diagram or a log line is not automatically part of the uploaded GitHub Actions artifact.

1. **Result MCP transport.** Each Agent attempt owns a live Unix socket at `<runRoot>/stages/<nodeId>/attempt-<n>/ipc/result.sock`. The sandbox sees only `/agent/ipc/result.sock`. Sockets stay on the runner.
2. **ResultDraft.** The host keeps the validated ResultDraft in process memory so it can accept updates and survive at most one verified session resume. No persistent `draft.json` is written.
3. **Host Context.** For v2 `pr-review`, the Host materializes only declared named outputs into one immutable Context tree under `<runRoot>/context`, with `manifest.json` and bounded result files, then mounts the declared files read-only under `/agent/context`. The Judge returns `review-judge-report@1`; the report compiler emits the canonical `pr-review-report@1` output for publication. The Host exports bounded output evidence separately. A full transcript can also contain what the Agent read.
4. **Managed CLI temporary run products.** The runner may create `<stageTemp>/agent-runs/<run-id>/` with `events.jsonl`, `result.json`, `effective-config.json`, and backend-private paths while a managed CLI is running. Stage disposal removes this temporary tree. The Host collects selected records according to the diagnostic mode before disposal.
5. **Uploaded diagnostics.** The shared workflows upload `${{ runner.temp }}/agent-diagnostics`. Open `agent-workflow-diagnostics-<id>/` and start with `workflow.json`, `stages.json` and `summary.md`. The node index leads to `nodes/<nodeId>/diagnostics/attempt-N/` for each recorded attempt.

The artifact names, current seven-day workflow retention, and publication behavior are unchanged. In particular, archived diagnostics do not prove that full `context/stage-results` or `context/candidates` were uploaded.

For `implement` and `implement-pr`, look in `nodes/implement/diagnostics/attempt-N/` for the initial turn's `commands.jsonl`. If Host correction runs, look in the same attempt's `resume/` directory for its `commands.jsonl`. Both files retain the normalized command, working directory when reported by the backend, exit code, status, and bounded stdout/stderr tails. They are available in either diagnostic mode, including when finalization fails.

### Investigating an incomplete result

1. Find the node and attempt in `stages.json`. Compare its [compiled flow and prompt reference](../workflows/prompt-assembly/README.md) with the attempt-level `result-mcp.jsonl`. A prompt event records the bound contractId, promptVersion, revision and active counts at assembly time.
2. Follow successful writes, replacements and withdrawals. A receipt covers one operation. Use the [whole-draft rules](../design/workflow/result-mcp.md) and finalize outcome to check completeness. An accepted finding can still leave a Specialist without its summary.
3. Check whether the [configured correction](../design/workflow/resume-prompts.md) ran. A resume stays in the same attempt. A recovered Codex stream error stays in the same turn. A gateway HTTP retry stays within one model request.

Control-plane events are bounded. A prompt event cannot establish what the CLI received. Use the full session only when authorized to see its contents.

### Reading full sessions

Treat full diagnostics as sensitive. Anyone who can download the artifact can read prompts, model output, emitted reasoning, repository content, tool arguments and results, Result MCP requests, responses, validation errors and final values. Raw CLI errors and other credentials echoed by tools can appear verbatim. The existing workflows upload these files for seven days. Use `summary` when that exposure is inappropriate.

Start at `nodes/<nodeId>/diagnostics/attempt-N/turns.json`. Read each turn's `files` in order relative to its `dir`. The initial turn uses `.`, the first correction uses `resume/`, and a retry gets another attempt directory. Each `session.jsonl` record includes an attempt-wide sequence, turn index and kind, source, timestamp and data. The Host splits before a record would take a part above 5 MiB. A single larger record stays intact. Transcript parts and full native and normalized session files are outside the summary byte budget. Check the incomplete flag and artifact summary for storage failures.

Each turn's `native.jsonl` preserves the CLI protocol. Normalized events and results retain their own fields. The session includes only observed records. Gateway HTTP bodies and installation stderr are outside the capture scope. The attempt-level `result-mcp.jsonl` remains a bounded audit log.

## Modes

`diagnostic_mode` selects the capture depth. The default is `summary`; `full` adds the observed conversation and backend-native records.

<!-- BEGIN GENERATED: diagnostic-modes -->

| Mode      | Behavior                                                                                       | Native record retention                 |
| --------- | ---------------------------------------------------------------------------------------------- | --------------------------------------- |
| `summary` | Default. Records normalized command records and bounded stdout/stderr tails.                   | Not retained.                           |
| `full`    | Retains full Agent transcripts, including prompts, tool content, reasoning and raw CLI errors. | `native.jsonl` is created and retained. |

<!-- END GENERATED: diagnostic-modes -->

## Artifacts

This catalog covers runner files and the [workflow artifact](../design/workflow/diagnostics.md). “Always” refers to runner capture. The workflow exports available records per attempt, so a skipped node or early failure can have no command or session files.

<!-- BEGIN GENERATED: diagnostic-artifacts -->

| Artifact                  | Produced                                                  | Contents                                                                                                                                                         |
| ------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.json`              | Always in each Agent directory                            | Stable `agentName` and `stageId`, backend, status, run ID, route, and observed models for machine-readable Agent identification.                                 |
| `host.log`                | Always                                                    | Bounded host lifecycle messages and diagnostic-session notes.                                                                                                    |
| `commands.jsonl`          | Always                                                    | Normalized command records and bounded output tails.                                                                                                             |
| `gateway.jsonl`           | When a loopback model gateway is used                     | Bounded model, role, provider, upstream host, status, and route fields without request or response content.                                                      |
| `delegation.json`         | Codex managed runs                                        | Bounded native spawn-call, child-completion, and fixed probe-marker evidence.                                                                                    |
| `publication.json`        | When host publication fails                               | Redacted publication status, phase, error code, and bounded error message.                                                                                       |
| `repository-context.json` | When legacy internal repository review context is enabled | Bounded context mode, exact SHAs, snapshot and diff sizes, Read/Glob/Grep allowlist and counters, truncation, and tool errors; never repository or diff content. |
| `summary.md`              | Always                                                    | Human-readable Agent and stage names, status, model route, CLI version, error phase, and recent test commands.                                                   |
| `stages.json`             | At the root of each workflow diagnostics package          | Node status, attempts and paths to available evidence for this workflow run.                                                                                     |
| `result-mcp.jsonl`        | When the attempt provides Result MCP events               | Bounded audit of prompt assembly, draft operations and finalization.                                                                                             |
| `events.jsonl`            | When the run provides a normalized events file            | Normalized event stream with mode-specific filtering.                                                                                                            |
| `result.json`             | When the run provides a normalized result file            | Normalized result manifest with mode-specific filtering.                                                                                                         |
| `turns.json`              | Full workflow attempts                                    | Ordered turn directories, session identifiers, transcript parts and incomplete flags.                                                                            |
| `session.jsonl`           | Full workflow turns                                       | Ordered Host, CLI and Result MCP records, split at record boundaries.                                                                                            |
| `native.jsonl`            | Only when diagnostic mode is `full`                       | Observed backend records. Only Host GitHub credentials and their authentication forms are masked.                                                                |

<!-- END GENERATED: diagnostic-artifacts -->

## Legacy repository review context

The legacy internal repository-context mode writes `repository-context.json` after the run. It is retained for pre-flow compatibility and is not current declarative-flow acceptance evidence. It records exact base/head SHAs, aggregate diff size, snapshot size, allowed workspace tool names, Read/Glob/Grep usage, truncation, and rejected tool calls. It never records file contents, diff text, prompts, Authorization values, or credentials. The host attributes failures to the stage that rejected or lost the context, while the normalized runner outcome keeps the shared `preflight`, `install`, `configure`, `execute`, and `finalize` contract phases.

<!-- BEGIN GENERATED: repository-context-diagnostics -->

### Recorded fields

| Field             | Meaning                                                            |
| ----------------- | ------------------------------------------------------------------ |
| `contextMode`     | The enabled review context mode: `repository`.                     |
| `repository`      | Reviewed repository in `owner/name` form.                          |
| `headSha`         | Exact reviewed head commit captured by the host.                   |
| `baseSha`         | Exact pull request base commit captured by the host.               |
| `changedFiles`    | Changed files included in the aggregate diff.                      |
| `snapshotEntries` | Files counted across the head and base snapshots.                  |
| `snapshotBytes`   | Bytes counted across the head and base snapshots.                  |
| `diffBytes`       | Bytes in the complete aggregate base-to-head diff.                 |
| `allowedTools`    | Fixed workspace tool names exposed to the backend.                 |
| `listCalls`       | Workspace Glob calls observed by the host.                         |
| `readCalls`       | Workspace Read calls observed by the host.                         |
| `searchCalls`     | Workspace Grep calls observed by the host.                         |
| `filesRead`       | Successful file-read operations; repeated reads are counted again. |
| `bytesRead`       | Bytes returned by file-read operations.                            |
| `searchHits`      | Grep lines or entries returned within the budget.                  |
| `searchBytes`     | Bytes returned by Grep operations.                                 |
| `truncated`       | Whether any tool response hit a response or result cap.            |
| `errors`          | Rejected or failed workspace-tool calls.                           |

### Fixed budgets

| Budget                | Fixed value                                  | Behavior                                                                      |
| --------------------- | -------------------------------------------- | ----------------------------------------------------------------------------- |
| Changed files         | `5,000`                                      | Legacy repository mode fails instead of truncating a larger changed-file set. |
| Aggregate diff        | `20 MiB (20,971,520 bytes)`                  | The complete base-to-head diff fails the run when it exceeds this limit.      |
| Snapshot files        | `100,000`                                    | Head and base regular-file counts are combined.                               |
| Snapshot bytes        | `1 GiB (1,073,741,824 bytes)`                | Head and base file sizes are combined.                                        |
| Glob calls            | `100`                                        | Each response returns at most `250` files.                                    |
| Single Read output    | `64 KiB (65,536 bytes)`                      | Larger reads are rejected or bounded according to the tool contract.          |
| Total Read output     | `4 MiB (4,194,304 bytes)` across `100` calls | Further reads fail without partial success.                                   |
| Grep calls            | `50`                                         | Each response is capped at `32 KiB (32,768 bytes)` and `50` lines or entries. |
| Total Grep output     | `1 MiB (1,048,576 bytes)`                    | Further searches fail without partial success.                                |
| Default readable file | `8 MiB (8,388,608 bytes)`                    | Read rejects larger files unless allow_large is set.                          |
| allow_large maximum   | `24 MiB (25,165,824 bytes)`                  | The largest file the Read tool will open.                                     |
| Grep scan per request | `16 MiB (16,777,216 bytes)`                  | Grep stops within the fixed scan budget.                                      |

### Failure stages

Workspace-tools failures in repository mode are attributed to the host stage below. The normalized runner outcome still uses the shared contract phases.

| Host stage                   | Responsibility                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `snapshot`                   | Read PR metadata, every changed-file page, and the aggregate diff.                   |
| `repository-materialization` | Fetch exact commits and write the head, base, and review snapshots.                  |
| `workspace-mount`            | Prepare the fixed read-only workspace paths and working directory.                   |
| `workspace-staging`          | Write the fixed workspace MCP files after validating backend bundles.                |
| `tool-policy`                | Verify the backend and internal workspace server enforce the read-only tool surface. |
| `model-request`              | Start the model request only after context and policy checks pass.                   |
| `result-validation`          | Validate the strict JSON report, paths, and right-side diff lines.                   |
| `publish`                    | Recheck PR freshness and make at most one host-owned GitHub write.                   |

<!-- END GENERATED: repository-context-diagnostics -->

## Command records

Command extraction normalizes backend-specific command and tool-result events into a shared shape. Unpaired or incomplete commands remain visible with `completed: false` or an unknown exit code instead of being discarded.

<!-- BEGIN GENERATED: diagnostic-command-fields -->

| Field             | Meaning                                               |
| ----------------- | ----------------------------------------------------- |
| `backend`         | Backend that emitted the command record.              |
| `id`              | Backend tool or command identifier when present.      |
| `tool`            | Backend tool name when present.                       |
| `command`         | Command text reported by the backend.                 |
| `cwd`             | Working directory reported by the backend.            |
| `exitCode`        | Exit code, or `null` when it was not reported.        |
| `status`          | Normalized `success`, `failure`, or `unknown` status. |
| `completed`       | Whether a matching result record was observed.        |
| `stdoutTail`      | UTF-8-safe tail of stdout, bounded per command.       |
| `stderrTail`      | UTF-8-safe tail of stderr, bounded per command.       |
| `stdoutBytes`     | Captured stdout byte count.                           |
| `stderrBytes`     | Captured stderr byte count.                           |
| `stdoutTruncated` | Whether stdout exceeded the per-stream tail limit.    |
| `stderrTruncated` | Whether stderr exceeded the per-stream tail limit.    |

<!-- END GENERATED: diagnostic-command-fields -->

### Host-process failures

A failed managed host process, including npm installation, is recorded as a structured multi-line block in `host.log`. The public normalized error remains fixed and short. Host-process stderr text is never persisted: the record contains only bounded lifecycle metadata, observed byte count, and overflow state.

<!-- BEGIN GENERATED: diagnostic-host-process-fields -->

| Field            | Meaning                                                                              |
| ---------------- | ------------------------------------------------------------------------------------ |
| `phase`          | Host-managed phase, such as `install`, `package-validation`, or `bundle-validation`. |
| `operation`      | Fixed operation label without the full environment or credentials.                   |
| `exitCode`       | Child exit code, or `null` when unavailable.                                         |
| `signal`         | Terminating signal, or `null` when unavailable.                                      |
| `timedOut`       | Whether the host-terminated child exceeded its deadline.                             |
| `cancelled`      | Whether cancellation was recorded before cleanup.                                    |
| `stdioError`     | Whether the stderr stream reported an error.                                         |
| `closeTimedOut`  | Whether the child exited but its stdio close did not arrive during the grace period. |
| `stderrBytes`    | Total stderr bytes observed; text is never retained.                                 |
| `stderrOverflow` | Whether observed stderr exceeded the bounded capture limit.                          |

<!-- END GENERATED: diagnostic-host-process-fields -->

## Gateway and delegation evidence

Gateway attempt records in `gateway.jsonl` include the node attempt, turn, upstream attempt, queue and cooldown waits, backoff, HTTP status, and outcome. Codex workflow artifacts include one `gateway-summary.json` with invocation totals, peak concurrency, peak queue depth, longest queue wait, request buffer rejections, and a bounded list of upstream identities. Job stdout reports one workflow node start and terminal event per executed node, plus a single terminal event for each conditionally skipped node. The lines contain the node ID, type, status, attempt, elapsed attempt time when available, and the error code and phase for failures or cancellations. Codex runs also write normalized native delegation evidence so the host can prove that a main request and a native child request reached their configured upstream routes. Request bodies, prompts, headers, keys, and responses are never written to these records.

<!-- BEGIN GENERATED: diagnostic-gateway-fields -->

| Field                           | Meaning                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------------------- |
| `seq`                           | Host-owned monotonic sequence within a CLI execution.                                   |
| `backend`                       | `codex`.                                                                                |
| `role`                          | Configured role: `main` or `subagent`.                                                  |
| `provider`                      | Catalog provider selected for the route.                                                |
| `model`                         | Provider model ID selected for the route.                                               |
| `host`                          | Upstream hostname; never a URL with credentials.                                        |
| `method`                        | HTTP method, currently `POST`.                                                          |
| `path`                          | Responses API path.                                                                     |
| `status`                        | Upstream status or the gateway's local failure status.                                  |
| `ok`                            | Whether the attempt completed successfully.                                             |
| `stageId`, `agentName`          | Configured workflow node and Agent identities when available.                           |
| `attemptIndex`, `turnKind`      | Node attempt index and initial or resume turn.                                          |
| `attempt`, `maxAttempts`        | Upstream attempt number and configured limit.                                           |
| `queueWaitMs`, `cooldownWaitMs` | FIFO wait and the portion attributable to shared cooldown.                              |
| `backoffMs`                     | Retry delay in milliseconds.                                                            |
| `retryable`                     | Whether the upstream failure qualified for retry.                                       |
| `outcome`                       | Success, retry, exhaustion, cancellation, rejection, queue overload, or stream failure. |

<!-- END GENERATED: diagnostic-gateway-fields -->

## Limits and redaction

The limits below bound artifact growth. They do not replace workflow artifact retention settings, and the caller remains responsible for choosing a suitable upload destination and retention period.

<!-- BEGIN GENERATED: diagnostic-limits -->

| Limit                         | Value                     | Behavior                                                                                                                               |
| ----------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Per-stream tail               | `16 KiB (16,384 bytes)`   | Default command capture limit for each of stdout and stderr. Truncation keeps the tail on a UTF-8 boundary.                            |
| Full workflow command tail    | `64 KiB (65,536 bytes)`   | Default per-stream limit in the workflow artifact builder for full mode. Earlier capture limits still apply.                           |
| Host-process stderr retention | `None`                    | Host-process stderr text is never persisted. Only byte count, overflow state, exit metadata, and bounded lifecycle flags are recorded. |
| Host-process stderr threshold | `64 KiB (65,536 bytes)`   | Exceeding this threshold is reported as `stderrOverflow: true` without retaining any text.                                             |
| Serialized command budget     | `5 MiB (5,242,880 bytes)` | Older command records are dropped when retained JSON would exceed the budget.                                                          |
| Command records               | `1,000`                   | At most this many command records are retained per run.                                                                                |
| Host log                      | `1 MiB (1,048,576 bytes)` | Older `host.log` content is removed when the log exceeds the cap.                                                                      |
| Gateway request records       | `100`                     | At most this many gateway observations are retained.                                                                                   |
| Gateway request budget        | `256 KiB (262,144 bytes)` | Gateway observations stop before exceeding the serialized byte budget.                                                                 |
| Redaction                     | Mode-specific             | Summary filters secrets and credential formats. Full masks only Host GitHub credentials and their authentication forms.                |

<!-- END GENERATED: diagnostic-limits -->

## Root Action mapping

The following table is generated from the actual `action.yml` contract. Workflow pages should map repository variables and secrets to these names rather than repeating a separate hand-maintained contract.

<!-- BEGIN GENERATED: diagnostic-action-mapping -->

| Direction | Name              | Default   | Runtime metadata                                | Description                                                |
| --------- | ----------------- | --------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Input     | `diagnostic_mode` | `summary` | Workflow value mapped to the root Action input. | Managed diagnostic capture: summary or full.               |
| Output    | `diagnostic_dir`  | -         | `${{ steps.run.outputs.diagnostic_dir }}`       | Directory containing bounded, redacted runner diagnostics. |

<!-- END GENERATED: diagnostic-action-mapping -->
