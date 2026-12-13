# Design Document Template

Use only the sections the design actually needs. Do not create empty sections.

```md
# <Topic> Design

> Status: discussion | confirmed | implementation in progress | implemented
>
> Related decisions: <links>
>
> Implementation backlog: <link>

## 1. Goal

<The concrete problem and outcome.>

## 2. Scope and non-goals

In scope:

- ...

Out of scope:

- ...

## 3. Current behavior

<What exists today. Clearly separate current implementation from target design.>

## 4. Terminology and authority

<Canonical names and which document/state is authoritative.>

## 5. Contracts

<Inputs, outputs, schemas, state machines, IDs, units, limits.>

## 6. Execution / lifecycle

<Ordered state transitions, ownership, cleanup, retry/resume/cancel.>

## 7. Security and failure boundaries

<Capabilities, credentials, fail-closed rules, prohibited data.>

## 8. Tests and acceptance

Deterministic tests:

- ...

Hosted/runtime acceptance:

- ...

## 9. Confirmed decisions

- [x] ...

## 10. Deferred / superseded

Deferred:

- ...

Superseded:

- old option -> why replaced
```

## Canonical index

For multi-topic work, keep `docs/design/README.md` as the entry point:

```md
# <Program> Design

> Status: D01-D12 confirmed

## Canonical documents

| Topic | Document |
| ----- | -------- |
| ...   | ...      |

## Final decisions

<Short summary of final public names, limits, rollout and non-goals.>
```

The index should summarize decisions, not duplicate whole contracts.

## Implementation backlog template

Each PR entry should include:

````md
### PR N · <name>

Goal:

- ...

Scope:

```text
paths...
```
````

Acceptance:

- ...

Dependencies: PR X.

Parallelizable: yes/no.

```

Backlog rules:

- one independently reviewable concern per PR;
- dependencies explicit;
- no PR claims hosted acceptance before evidence exists;
- final cutover is separate from reusable primitive implementation;
- pin uplift comes after the reviewable implementation SHA exists.
```
