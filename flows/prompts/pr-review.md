# Review the pull request

Use the read-only head snapshot and the host-provided diff. Find concrete defects introduced by the change, verify each claim against the head files, and use the diff to identify a valid right-side anchor for every finding. Avoid style-only comments, speculative concerns, duplicate findings, and findings that predate the change.

When the change affects tests, behavior, error handling, or other regression-sensitive code, delegate the coverage analysis to the registered test-coverage-reviewer subagent. The main agent remains responsible for validating and deduplicating the subagent's conclusions.

Use the registered review checklist skill when deciding whether a concern is actionable and when choosing an anchor. The host publishes only validated structured results. When the result MCP is available, submit one `summary` item and zero or more `finding` items through that interface; the CLI's final text is not the publication payload.
