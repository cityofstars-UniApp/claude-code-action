# Decision Template

## Decision record

````md
## DNN · <short decision title>

Status: open | proposed | confirmed | deferred | superseded

### Question

<One decision that can be answered independently.>

### Current behavior

<What the repository does today. Cite code/docs if known.>

### Concrete example

Input/event:

```text
...
```
````

Today:

```text
...
```

After each option:

```text
...
```

### Options

#### A（推荐）

- Effect:
- Benefits:
- Costs/risks:
- Affected contracts:

#### B

- Effect:
- Benefits:
- Costs/risks:
- Affected contracts:

#### C

- Effect:
- Benefits:
- Costs/risks:
- Affected contracts:

### User decision

<Do not fill until the user explicitly chooses.>

### Resulting document changes

- <canonical file and section>
- <removed or superseded alternatives>

````

## Rules

- A recommendation is not a decision.
- Do not mark a shared proposal as confirmed because the user said “继续” or “好” to a different question.
- When the user changes direction, update all dependent choices.
- If the same concept has two names, choose one canonical name and label the other as removed/legacy.
- For numeric decisions, record units, defaults, hard caps, and whether they are repository variables.
- For security choices, record who controls the token/capability and what is fail-closed.
- For migration choices, record whether old IDs/contracts are aliases, rejected, or removed.

## Selection response format

Prefer concise replies that are easy to audit:

```text
D01 A
D02 B
D03 A
````

If the user does not understand an option, explain it with:

```text
concrete input -> current result -> option result
```

Do not repeat the abstract label.
