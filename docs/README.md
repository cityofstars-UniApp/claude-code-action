# Documentation

New sessions and contributors start at [AGENTS.md](../AGENTS.md). The pages below are the deeper reference for the managed-only execution path.

## Run the Action

| Task                                                                      | Guide                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Ask about an Issue, run a reusable task, review a PR, or use a worktree   | [Usage](guides/usage.md)                                               |
| Prepare Bun, Python, worktrees, and local checks                          | [Development environment](guides/development-environment.md)           |
| Set credentials and prepare the hosted runner                             | [Setup](setup.md)                                                      |
| Map GitHub variables to workflow inputs, Action inputs, and CLI arguments | [Configuration](guides/configuration.md)                               |
| Check supported operations and their limits                               | [Capabilities and limitations](guides/capabilities-and-limitations.md) |
| Troubleshoot a run                                                        | [FAQ](faq.md)                                                          |

## Maintain the Action

- Browse the [workflow reference](workflows/README.md) for triggers, permissions, and execution steps.
- Look up the [Action interfaces](actions/README.md) for public inputs, outputs, and runtime mappings.
- See the [shared execution library](base-action/README.md) and [backend index](base-action/backend/README.md) for managed CLI details.
- Follow the workflow, root Action, managed CLI, and shared runtime paths in the [multi-backend architecture](architecture.md).
- Check trust boundaries, credential handling, and publication rules in [Security](security.md).
- Check the [managed execution contract](base-action/README.md).

See the [guide index](guides/README.md) for operator tasks and the [configuration guide](guides/configuration.md) for managed credentials.

## Verification status

Deterministic local and Linux verification covers flow schema and compilation, resource rendering, CLI argument construction, read-only scope and mount plans, Result MCP draft/update/resume behavior, workflow selection, generated documentation, and Bubblewrap multi-mount behavior.

Hosted component evidence exists for older managed paths, but it is not end-to-end acceptance of the current declarative flows:

- Codex native delegation run [47477878398](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47477878398) and Claude connectivity run [47478208161](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47478208161) exercised backend and gateway components.
- Legacy Codex PR review, mention, and stale-head runs [47480795948](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47480795948), [47480908818](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47480908818), and [47481098111](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47481098111) exercised the pre-flow diff publication path.
- Legacy repository-context review runs [47556508455](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47556508455) through [47558395083](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47558395083) exercised the internal repository-context mode for Codex, Claude, and CodeBuddy.

Local Linux verification includes a real CodeBuddy run of the `pr-review-multi` Router, independent specialists, Context-backed Judge, and fake publisher. Hosted acceptance for the current declarative `comment` and `pr-review` flows, Result MCP submit/update/resume, read-only scope and mount isolation, Issue/PR/review-thread replies, PR review publication, and final freshness checks is tracked in the [Issue #6 acceptance matrix](guides/hosted-acceptance-issue-6.md). That matrix does not include `pr-review-multi`; multi-review hosted acceptance and workflow activation remain pending. Legacy task-branch publication is not a current Issue-flow requirement and is not in the declarative-flow acceptance scope. Local fixtures and skipped jobs are not hosted acceptance.

Managed structured output, custom settings, and user-configurable MCP support are not implemented yet; they are tracked in Issue #10. The fixed internal workspace tools server, where used by Codex or legacy repository mode, is not part of that public interface. The catalog contains `allin-ai/gpt-6.2-sol` for Responses and `opencode/deepseek-v4.1-flash` for Responses and Messages. No Allin Claude Messages model is registered because its exact ID is unverified.

The [caller example](../examples/agent-run.yml) pins the reviewed reusable workflow revision whose contract it uses. Upgrade it separately after the workflow and Action revisions have passed local checks.
