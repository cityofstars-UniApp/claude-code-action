# Runner diagnostics

Managed Issue, PR, review, and reusable runs create a diagnostic directory under the runner temp path. Command output and the host log are bounded, while `full` mode can additionally retain a larger native stream. The root Action exposes the directory through the `diagnostic_dir` output; a workflow must upload or otherwise preserve that directory before the job ends.

Diagnostics are best-effort: a diagnostic storage or write failure never changes the Agent outcome. Diagnostics are written by the host, not by the model process. Exact role credentials, known credential formats, and Authorization values are redacted from every persisted artifact. Diagnostics never make the GitHub token part of the model environment.

## Modes

`diagnostic_mode` selects the capture depth. The default is `summary`; `full` adds backend-native records for protocol-level troubleshooting.

<!-- BEGIN GENERATED: diagnostic-modes -->

| Mode      | Behavior                                                                                    | Native record retention                 |
| --------- | ------------------------------------------------------------------------------------------- | --------------------------------------- |
| `summary` | Default. Records normalized command records and bounded stdout/stderr tails.                | Not retained.                           |
| `full`    | Records the summary data and also writes backend-native JSONL for protocol-level diagnosis. | `native.jsonl` is created and retained. |

<!-- END GENERATED: diagnostic-modes -->

## Artifacts

The directory always contains the summary and normalized command records. Native records are conditional. Normalized event and result files are copied only when the execution path provides their absolute paths.

<!-- BEGIN GENERATED: diagnostic-artifacts -->

| Artifact           | Produced                                       | Contents                                                                                                    |
| ------------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `host.log`         | Always                                         | Bounded host lifecycle messages and diagnostic-session notes.                                               |
| `commands.jsonl`   | Always                                         | Normalized command records and bounded output tails.                                                        |
| `gateway.jsonl`    | When a loopback model gateway is used          | Bounded model, role, provider, upstream host, status, and route fields without request or response content. |
| `delegation.json`  | Codex managed runs                             | Bounded native spawn-call, child-completion, and fixed probe-marker evidence.                               |
| `publication.json` | When host publication fails                    | Redacted publication status, phase, error code, and bounded error message.                                  |
| `summary.md`       | Always                                         | Human-readable status, model route, CLI version, error phase, and recent test commands.                     |
| `events.jsonl`     | When the run provides a normalized events file | Credential-redacted copy of the normalized event stream.                                                    |
| `result.json`      | When the run provides a normalized result file | Credential-redacted copy of the normalized result manifest.                                                 |
| `native.jsonl`     | Only when diagnostic mode is `full`            | Credential-redacted backend-native records observed by the host.                                            |

<!-- END GENERATED: diagnostic-artifacts -->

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

## Gateway and delegation evidence

Loopback gateway requests are recorded as bounded structured metadata. Codex runs also write normalized native delegation evidence so the host can prove that a main request and a native child request reached their configured upstream routes. Request bodies, prompts, headers, keys, and responses are never written to these records.

<!-- BEGIN GENERATED: diagnostic-gateway-fields -->

| Field      | Meaning                                          |
| ---------- | ------------------------------------------------ |
| `seq`      | Host-owned monotonic gateway request sequence.   |
| `backend`  | `codex` or `claude`.                             |
| `role`     | Configured role: `main` or `subagent`.           |
| `provider` | Catalog provider selected for the route.         |
| `model`    | Provider model ID selected for the route.        |
| `host`     | Upstream hostname; never a URL with credentials. |
| `method`   | HTTP method, currently `POST`.                   |
| `path`     | Gateway API path.                                |
| `status`   | Upstream HTTP status.                            |
| `ok`       | Whether the status is 2xx.                       |

<!-- END GENERATED: diagnostic-gateway-fields -->

## Limits and redaction

The limits below bound artifact growth. They do not replace workflow artifact retention settings, and the caller remains responsible for choosing a suitable upload destination and retention period.

<!-- BEGIN GENERATED: diagnostic-limits -->

| Limit                     | Value                                 | Behavior                                                                                                                       |
| ------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Per-stream tail           | `16 KiB (16,384 bytes)`               | Each command retains at most this many stdout bytes and this many stderr bytes; truncation keeps the tail on a UTF-8 boundary. |
| Serialized command budget | `5 MiB (5,242,880 bytes)`             | Older command records are dropped when retained JSON would exceed the budget.                                                  |
| Command records           | `1,000`                               | At most this many command records are retained per run.                                                                        |
| Host log                  | `1 MiB (1,048,576 bytes)`             | Older `host.log` content is removed when the log exceeds the cap.                                                              |
| Gateway request records   | `100`                                 | At most this many gateway observations are retained.                                                                           |
| Gateway request budget    | `256 KiB (262,144 bytes)`             | Gateway observations stop before exceeding the serialized byte budget.                                                         |
| Redaction                 | Exact secrets plus credential formats | Every persisted artifact receives exact-secret, Authorization, and known credential-format redaction before write.             |

<!-- END GENERATED: diagnostic-limits -->

## Root Action mapping

The following table is generated from the actual `action.yml` contract. Workflow pages should map repository variables and secrets to these names rather than repeating a separate hand-maintained contract.

<!-- BEGIN GENERATED: diagnostic-action-mapping -->

| Direction | Name              | Default   | Runtime metadata                                | Description                                                                                                         |
| --------- | ----------------- | --------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Input     | `diagnostic_mode` | `summary` | Workflow value mapped to the root Action input. | Managed diagnostic capture: 'summary' for commands and bounded output tails, or 'full' to also retain native JSONL. |
| Output    | `diagnostic_dir`  | -         | `${{ steps.run.outputs.diagnostic_dir }}`       | Directory containing bounded, redacted runner diagnostics for managed execution                                     |

<!-- END GENERATED: diagnostic-action-mapping -->
