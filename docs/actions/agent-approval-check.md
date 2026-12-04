# Agent Approval Check

[Action metadata](../../agent-approval-check/action.yml) · [Caller template](../../examples/agent-approval-check.yml)

The example subscribes to PR lifecycle events and new PR conversation comments. Call the Action as a step under `uses: cityofstars-UniApp/claude-code-action/agent-approval-check@<reviewed-commit>` with a token that can read contents and write PR comments and commit statuses.

## Inputs and runtime mapping

| Input                                          | Default and behavior                                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `github_token`                                 | Job token, mapped to `GH_TOKEN`.                                                                                      |
| `required_approvals`                           | `2` distinct eligible humans, mapped to `REQUIRED_APPROVALS`.                                                         |
| `agent_emails`, `agent_logins`                 | `noreply@anthropic.com` and `claude[bot],claude-code[bot]`. Comma-separated identities used to detect agent activity. |
| `excluded_approvers`                           | Empty. Additional logins whose approvals are ignored.                                                                 |
| `protected_bases`                              | Empty selects the default branch. PRs into other bases receive no status from the check.                              |
| `exempt_head_branches`, `exempt_path_prefixes` | Empty. Optional exemptions.                                                                                           |
| `config_file`                                  | Empty. An agent-identities YAML file can override inline inputs as described in the package setup.                    |
| `docs_url`                                     | Package documentation URL displayed in the PR comment footer.                                                         |

The composite prepares Python and runs the checker against the workflow event. It declares no step outputs. It reports an `agent-approval-check` commit status and, for agent activity, a sticky comment. A qualifying human review or a matching `/approve <head-sha>` comment can count toward the threshold. Configure that status as a required check to gate merging. [Package instructions](../../agent-approval-check/README.md#setup)
