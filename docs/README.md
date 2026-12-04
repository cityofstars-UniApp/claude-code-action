# Documentation

## Run the Action

| Task                                                                      | Guide                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Run an Issue fix, reusable task, PR review, or local worktree             | [Usage](guides/usage.md)                                               |
| Set credentials and prepare the hosted runner                             | [Setup](setup.md)                                                      |
| Map GitHub variables to workflow inputs, Action inputs, and CLI arguments | [Configuration](guides/configuration.md)                               |
| Check supported operations and their limits                               | [Capabilities and limitations](guides/capabilities-and-limitations.md) |
| Troubleshoot a run                                                        | [FAQ](faq.md)                                                          |

## Maintain the Action

- Browse the [workflow reference](workflows/README.md) for triggers, permissions, and execution steps.
- Look up the [Action interfaces](actions/README.md) for public inputs, outputs, and runtime mappings.
- See the [shared execution library](base-action/README.md) and [backend index](base-action/backend/README.md) for SDK and CLI details.
- Follow the workflow, root Action, managed CLI, and SDK paths in the [multi-backend architecture](architecture.md).
- Check trust boundaries, credential handling, and publication rules in [Security](security.md).
- Check the standalone SDK contract in the [base-action README](../base-action/README.md).

See the [guide index](guides/README.md) for operator tasks and the [Claude compatibility reference](guides/README.md#claude-compatibility-reference) for direct Action calls and links to the examples on `main`.

## Verification status

Windows local verification covers model-catalog validation, route selection, managed CLI fixtures, loopback gateway substitutes, workflow selection, generated documentation, and workflow hardening.

CodeBuddy and Codex have passed a GitHub-hosted ordinary Issue `@agent hello` run on `ubuntu-24.04-firewall`. Those runs verified package installation, real model authentication, Bubblewrap isolation, the domestic CodeBuddy endpoint, CodeBuddy tool-control handling, diagnostics upload, cancellation/timeout handling, and the Codex loopback gateway route. Actual Codex main-to-subagent delegation was not exercised because `hello` did not request a subagent. Claude, PR/review publication, reusable prompt tasks, task-branch delivery with file changes, and real subagent delegation remain pending. The catalog contains `allin-ai/gpt-6.2-sol` for Responses and `opencode/deepseek-v4.1-flash` for Responses and Messages. No Allin Claude Messages model is registered because its exact ID is unverified.

The [caller example](../examples/agent-run.yml) pins the reviewed reusable workflow revision whose contract it uses. Upgrade it separately after the workflow and Action revisions have passed local checks.
