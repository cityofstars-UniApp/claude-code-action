# Review prompts

These prompts define the Mode B routing, specialist, and Judge stages.

## Orchestration prompts

| Stage  | Prompt                 | Purpose                                                                                      |
| ------ | ---------------------- | -------------------------------------------------------------------------------------------- |
| Router | [router.md](router.md) | Select the smallest useful specialist set, context mode, and coarse budget.                  |
| Judge  | [judge.md](judge.md)   | Validate, deduplicate, merge, rank, or reject specialist candidates without adding findings. |

## Diff-first protocol

Every Specialist starts from the supplied diff and changed-file index, then reads only the minimum repository evidence needed to answer a concrete review question. Specialists must not scan the repository first and then return to the diff.

The Router is also bounded: it plans from metadata and risk signals without performing review or inspecting full repository contents. The Judge only verifies existing candidates and must reject a candidate as `unverifiable` rather than exploring the repository for new issues.

## Specialist prompts

These prompts define the seven Mode B review specialists:

| Role          | Prompt                               | Primary question                                                       |
| ------------- | ------------------------------------ | ---------------------------------------------------------------------- |
| Correctness   | [correctness.md](correctness.md)     | Can this change produce wrong behavior or a regression?                |
| Compatibility | [compatibility.md](compatibility.md) | Can this break existing callers, contracts, schemas, or configuration? |
| Tests         | [tests.md](tests.md)                 | Would the tests catch a regression in the changed behavior?            |
| Security      | [security.md](security.md)           | Can untrusted input cross a trust boundary or expose protected data?   |
| Performance   | [performance.md](performance.md)     | Is there a concrete, explainable performance regression?               |
| Documentation | [documentation.md](documentation.md) | Do the docs now contradict the implementation?                         |
| Duplication   | [duplication.md](duplication.md)     | Does the change duplicate an implementation that should be reused?     |

## Shared output contract

Every specialist returns JSON only:

```json
{
  "role": "correctness",
  "summary": "Short role-level summary",
  "findings": [
    {
      "path": "src/example.ts",
      "line": 42,
      "lineEnd": 42,
      "severity": "critical",
      "category": "correctness",
      "title": "Imperative title under 80 characters",
      "body": "Concrete problem, impact, triggering scenario, and evidence.",
      "evidence": ["src/example.ts:42", "src/caller.ts:17"],
      "confidence": 0.86
    }
  ]
}
```

Rules:

- Review only issues introduced by the pull request.
- Findings must use paths from the reviewed diff and valid right-side lines.
- `body` must name a concrete failure scenario, not a speculative concern.
- `evidence` contains paths and line references, not large code excerpts.
- Return an empty `findings` array when no issue qualifies.
- Do not publish comments, mutate the repository, or generate a fix branch.

## Sources and licensing

These files are project-specific adaptations, not verbatim upstream copies.

- [OpenAI Codex review rubric](https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/review/rubric.md) - Apache-2.0. Used for finding quality, severity, evidence, restraint, Judge acceptance criteria, and output structure.
- [Anthropic Code Review plugin](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-review) - Apache-2.0. Used for diff-first bug discovery, parallel independent review, cross-file tracing, confidence scoring, skip conditions, and false-positive filtering.
- [GitHub Copilot code review](https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/code-review) - Official product documentation. Used as a reference for adaptive review effort and risk-based routing.
- [Anthropic security review](https://github.com/anthropics/claude-code-security-review) - MIT. Used for exploitability-focused security review and false-positive filtering.
- [Anthropic code simplifier](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-simplifier) - Apache-2.0. Used for duplication and reuse review.
- [Superpowers code reviewer](https://github.com/obra/superpowers/tree/main/skills/requesting-code-review) - MIT. Used for behavior-focused test review and severity calibration.
- [Claude Code system prompt snapshots](https://github.com/Piebald-AI/claude-code-system-prompts) - MIT repository containing extracted Claude Code prompts. Used as a reference for correctness angles and efficiency checks; these files are paraphrased rather than copied verbatim.

The local mirror under `C:\Projects\Harness` was used as a research source. Prompts were rewritten and narrowed for this repository's Mode B contract.
