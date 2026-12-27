# Review prompts

These prompts define the Mode B routing, specialist, and Judge stages.

## Orchestration prompts

| Stage  | Prompt                 | Purpose                                                                                      |
| ------ | ---------------------- | -------------------------------------------------------------------------------------------- |
| Router | [router.md](router.md) | Select every specialist whose routing condition is met, plus context mode and coarse budget. |
| Judge  | [judge.md](judge.md)   | Validate, deduplicate, merge, rank, or reject specialist candidates without adding findings. |

## Diff-first protocol

Every Specialist starts from the supplied diff and changed-file index, then reads only the minimum repository evidence needed to answer a concrete review question. Specialists must not scan the repository first and then return to the diff.

The Router is also bounded: it plans from metadata and risk signals without performing review or inspecting full repository contents. The Judge only verifies existing candidates and must reject a candidate as `unverifiable` rather than exploring the repository for new issues.

## Specialist prompts

These prompts define the seven Mode B review specialists:

| Role          | Prompt                                      | Primary question                                                       |
| ------------- | ------------------------------------------- | ---------------------------------------------------------------------- |
| Correctness   | [correctness.md](review-correctness.md)     | Can this change produce wrong behavior or a regression?                |
| Compatibility | [compatibility.md](review-compatibility.md) | Can this break existing callers, contracts, schemas, or configuration? |
| Tests         | [tests.md](review-tests.md)                 | Would the tests catch a regression in the changed behavior?            |
| Security      | [security.md](review-security.md)           | Can untrusted input cross a trust boundary or expose protected data?   |
| Performance   | [performance.md](review-performance.md)     | Is there a concrete, explainable performance regression?               |
| Documentation | [documentation.md](review-documentation.md) | Do the docs now contradict the implementation?                         |
| Duplication   | [duplication.md](review-duplication.md)     | Does the change duplicate an implementation that should be reused?     |

## Shared result handling

The Host supplies the Result MCP instructions for each node. Specialists submit a summary and separate findings. The Host aggregates accepted items for the Normalizer. See the [submission and recovery design](../../../docs/design/agent-prompt-assembly.md) for examples. Keep wire instructions out of role files.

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
