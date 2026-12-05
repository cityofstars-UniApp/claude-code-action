# Documentation

New sessions and contributors start at [AGENTS.md](../AGENTS.md). The pages below are the deeper reference for the managed-only execution path.

## Run the Action

| Task                                                                      | Guide                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Run an Issue fix, reusable task, PR review, or local worktree             | [Usage](guides/usage.md)                                               |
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

Windows local verification covers model-catalog validation, route selection, managed CLI fixtures, loopback gateway substitutes, repository snapshot/tool-policy fixtures, workflow selection, generated documentation, and workflow hardening.

Hosted acceptance has passed on `ubuntu-24.04-firewall` for these paths:

- Codex native delegation run [47477878398](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47477878398): 3 main/Allin requests and 1 subagent/OpenCode request were 2xx; `spawn_agent=1` and one child completed.
- Claude connectivity run [47478208161](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47478208161): CLI `2.1.332`, OpenCode Messages gateway 2xx, `auto` mode, and `SMOKE_OK`.
- Codex automatic review run [47480795948](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47480795948): `github-actions[bot]` published one COMMENT review with an inline finding at the opening head.
- Codex PR mention run [47480908818](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47480908818): `github-actions[bot]` published one conversation reply with one host-generated head marker; encoded model content could not forge an additional marker.
- Stale-head run [47481098111](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47481098111): publication was rejected after the PR head moved, no review was created, and `publication.json` recorded `status: stale` with phase `publish`.
- Codex repository-context cross-file run [47534651097](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47534651097): the review found both an external caller compatibility break and a Git-invalid branch name; diagnostics recorded bounded reads and searches with no truncation.
- Codex repository-context small-PR run [47534963358](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47534963358): the review produced no finding and used two reads and one search.
- Claude repository-context cross-file run [47544721082](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47544721082): the review published the external-caller and invalid-branch-name findings after 9 reads, 2 searches, 8 files, and 13,506 bytes read.
- Claude repository-context docs-only run [47544961515](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47544961515): the review produced no code finding after 7 reads, 6 searches, 6 files, and 7,723 bytes read with no truncation.
- CodeBuddy repository-context cross-file run [47543460505](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47543460505): the review published the cross-file and invalid-branch-name findings after 10 reads, 5 searches, 10 files, and 25,705 bytes read with no tool errors.
- CodeBuddy repository-context docs-only run [47544425968](https://github.com/cityofstars-UniApp/claude-code-action/actions/runs/47544425968): the review produced no code finding after 5 reads, 9 searches, 4 files, and 4,269 bytes read with no truncation.

Claude PR mention publication, reusable prompt tasks, and changed-file task-branch delivery remain pending and are tracked in Issue #6. Repository-context automatic review is verified for Codex, Claude, and CodeBuddy. Local fixtures and skipped jobs are not hosted acceptance.

Managed structured output, custom settings, and user-configurable MCP support are not implemented yet; they are tracked in Issue #10. The fixed internal repository-context server is not part of that public interface. The catalog contains `allin-ai/gpt-6.2-sol` for Responses and `opencode/deepseek-v4.1-flash` for Responses and Messages. No Allin Claude Messages model is registered because its exact ID is unverified.

The [caller example](../examples/agent-run.yml) pins the reviewed reusable workflow revision whose contract it uses. Upgrade it separately after the workflow and Action revisions have passed local checks.
