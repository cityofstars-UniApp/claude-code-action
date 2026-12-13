# PR review design history

> Historical index. These records describe designs and acceptance runs that predate the current declarative runtime. Current behavior is owned by the repository code and tests, with the design rationale in [../../design/README.md](../../design/README.md).

## Chronology

1. [Issue #43 flow overview](issue-43-flow-overview.md) describes the pre-v2 flow configuration and managed execution model.
2. [Issue #43 execution configuration](issue-43-execution-config.md) records the backend-driver, native-subagent, Result MCP, and publication design.
3. [v1 multi-reviewer architecture](v1-multi-reviewer-architecture.md) records the imperative Router → Specialist → Normalizer → Judge pipeline that preceded the declarative graph.
4. [Issue #6 hosted acceptance](hosted-acceptance-issue-6.md) records backend and earlier single-stage flow evidence.
5. [Multi-reviewer hosted acceptance](hosted-acceptance-pr-review-multi.md) records the former `pr-review-multi` implementation and runs.

## Current design

- [Current design index](../../design/README.md)
- [Current declarative workflow overview](../../design/overview.md)

Historical run URLs remain useful as audit records, but they are not acceptance evidence for the current `comment` or `pr-review` flows.
