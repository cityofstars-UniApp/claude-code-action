# Consistency Checklist

Run this only after all design decisions are confirmed or explicitly deferred.

## 1. Decision completeness

- Every decision has one status: confirmed, deferred, superseded.
- No `[ ]` remains in a claimed-confirmed decision log.
- No file still says “discussion draft” as current behavior.
- User choices are reflected in every dependent document.
- Assistant recommendations were not recorded as user choices without confirmation.

## 2. Terminology and authority

- One canonical name exists for each flow, contract, node type and file.
- Removed IDs are searchable only in removal/migration notes.
- Every design states whether it describes current behavior or target behavior.
- Exactly one state authority exists; derived indexes are labeled as derived.
- Current behavior and target behavior are not mixed in the same section.

## 3. Contracts and limits

Search for stale values and verify they match the confirmed decision:

- timeouts and defaults;
- byte/item/candidate/node limits;
- schema versions;
- output paths;
- context/artifact paths;
- retry/resume counts;
- public flow IDs;
- token/permission boundaries.

For every numeric value, confirm units and whether it is a variable, default or hard cap.

## 4. Links and navigation

- Canonical index links to every current topic document.
- Historical-only files are clearly labeled.
- No link points to a removed document.
- New design files are reachable from the index.
- The implementation backlog links back to the design index.

## 5. Validation

Use the target repository's documented commands. Common checks:

```text
formatter / prettier
markdown generation or docs check
JSON Schema compile / drift tests
link check
git diff --check
```

Do not claim runtime or hosted acceptance from documentation-only changes.

## 6. Final report

Report:

- files created/updated;
- decisions normalized;
- stale terms removed;
- checks actually run;
- files not committed or worktree status if relevant;
- remaining implementation work;
- deferred capabilities.

Keep the report factual. Do not say “implemented” when only design documents changed.
