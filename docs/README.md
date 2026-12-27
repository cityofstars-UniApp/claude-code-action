# Documentation

New sessions and contributors start at [AGENTS.md](../AGENTS.md). The pages below are the deeper reference for the managed-only execution path.

## Find a flow or Agent node

Start with the [flow and prompt index](workflows/prompt-assembly/README.md). Each generated page shows the compiled graph, Agent roles and tools, mounted evidence, item formats, and initial and recovery instructions. For event routing and write authorization, use the [trigger map](design/flows/README.md). For job permissions and caller inputs, use the [GitHub workflow reference](workflows/README.md).

For a missing result, follow [prompt assembly](design/agent-prompt-assembly.md) → [Result MCP validation](design/workflow/result-mcp.md) → [same-attempt recovery](design/workflow/resume-prompts.md) → [diagnostic evidence](base-action/diagnostics.md#reading-full-sessions). Full sessions may contain sensitive data.

## Run the Action

| Task                                                                      | Guide                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Ask about an Issue, run a reusable task, review a PR, or use a worktree   | [Usage](guides/usage.md)                                               |
| Prepare Bun, Python, worktrees, and local checks                          | [Development environment](guides/development-environment.md)           |
| Run all four flow graphs locally under Linux Bubblewrap                   | [Local Fake backend WSL E2E](guides/local-fake-e2e-wsl.md)             |
| Set credentials and prepare the hosted runner                             | [Setup](setup.md)                                                      |
| Map GitHub variables to workflow inputs, Action inputs, and CLI arguments | [Configuration](guides/configuration.md)                               |
| Check supported operations and their limits                               | [Capabilities and limitations](guides/capabilities-and-limitations.md) |
| Troubleshoot a run                                                        | [FAQ](faq.md)                                                          |

## Maintain the Action

- Review [flow configuration and Agent resources](../config/README.md) for active YAML, prompts, and skills.
- Look up the [Action interfaces](actions/README.md) for public inputs, outputs, and runtime mappings.
- See the [shared execution library](base-action/README.md) and [backend index](base-action/backend/README.md) for managed CLI details.
- Follow the workflow, root Action, managed CLI, and shared runtime paths in the [multi-backend architecture](architecture.md).
- Review the current workflow compiler, scheduler, Result MCP, transforms, publisher, Fake backend, and diagnostics design in the [design index](design/README.md).
- Check trust boundaries, credential handling, and publication rules in [Security](security.md).

See the [guide index](guides/README.md) for operator tasks and the [configuration guide](guides/configuration.md) for managed credentials.

## Verification status

Automatic review now runs once for the PR's initial head after its opening `CI All` succeeds. An owner can request a review of the current same-repository head with `@agent review-pr`. See [the review workflow](workflows/pr-review.md). Historical CI-gated automatic review acceptance is recorded in [Hosted acceptance: Issue #16 CI-gated automatic PR review](guides/hosted-acceptance-issue-16.md). It covers the hosted successful, failed, stale-head, and duplicate-event paths, manual review and ordinary PR mention behavior, diagnostics, redaction, and seven-day artifact retention.

The [historical Issue #101 acceptance record](guides/hosted-acceptance-issue-101.md) covers Codex-hosted comments and reviews, publication and diagnostics checks, and CodeBuddy hosted explicit review and WSL execution. Its automatic-review samples predate the opening-marker requirement.

Deterministic local and Linux verification covers flow schema and compilation, resource rendering, CLI argument construction, read-only scope and mount plans, Result MCP draft/update/resume behavior, workflow selection, generated documentation, and Bubblewrap multi-mount behavior. Historical hosted component evidence remains useful for backend and gateway context, but it predates the current declarative flows:

- Codex native delegation run [47477878398](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47477878398) and Claude connectivity run [47478208161](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47478208161) exercised backend and gateway components.
- Legacy Codex PR review, mention, and stale-head runs [47480795948](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47480795948), [47480908818](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47480908818), and [47481098111](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47481098111) exercised the pre-flow diff publication path.
- Legacy repository-context review runs [47556508455](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47556508455) through [47558395083](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47558395083) exercised the internal repository-context mode for Codex, Claude, and CodeBuddy.

Local Linux verification also covers the v2 `pr-review` Router, independent specialists, Context-backed Judge, compiler, publisher, and diagnostics with deterministic fixtures. Local fixtures and skipped jobs are not hosted acceptance.

Managed structured output, custom settings, and user-configurable MCP support are not implemented yet; they are tracked in Issue #10. The fixed internal workspace tools server, where used by Codex or legacy repository mode, is not part of that public interface. See the [model catalog](../src/providers/model-catalog.json) for accepted routing pairs.

The [shared workflow contract](workflows/shared-agent-flows.md) covers all four flows. The [Agent rollout guide](guides/agent-rollout.md) covers provisioning and syncing the four callers.
