# Documentation

## Run the Action

| Task                                                                      | Guide                                                           |
| ------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Run an Issue fix, reusable task, PR review, or local worktree             | [Usage](usage.md)                                               |
| Set credentials and prepare the hosted runner                             | [Setup](setup.md)                                               |
| Map GitHub variables to workflow inputs, Action inputs, and CLI arguments | [Configuration](configuration.md)                               |
| Check supported operations and their limits                               | [Capabilities and limitations](capabilities-and-limitations.md) |
| Troubleshoot a run                                                        | [FAQ](faq.md)                                                   |

## Maintain the Action

- Browse the [workflow reference](workflows/README.md) for triggers, permissions, and execution steps.
- Look up the [Action interfaces](actions/README.md) for public inputs, outputs, and runtime mappings.
- See the [shared execution library](base-action/README.md) and [backend index](base-action/backend/README.md) for SDK and CLI details.
- Follow the workflow, root Action, managed CLI, and SDK paths in the [multi-backend architecture](architecture.md).
- Check trust boundaries, credential handling, and publication rules in [Security](security.md).
- Check the standalone SDK contract in the [base-action README](../base-action/README.md).

## Claude compatibility guides

- [Cloud providers](cloud-providers.md)
- [Custom automations](custom-automations.md) and [solutions](solutions.md)
- [Execution modes and experimental features](experimental.md)
- [Migration from v0.x to v1.0](migration-guide.md)

## Verification status

Windows local verification covered the managed CLI fixtures, loopback gateway with substitute upstreams, and workflow selection and hardening checks. Local Codex CLI `0.173.0` loaded the versioned two-model catalog.

GitHub-hosted acceptance is pending for managed Codex and CodeBuddy. It covers CLI installation, real provider authentication, isolation and cancellation, and managed Issue delivery. Gateway acceptance also covers real delegation from the Allin AI main model to the OpenCode Go subagent. The checked-in [caller example](../examples/agent-run.yml) pins the earlier workflow revision whose inputs it uses.
