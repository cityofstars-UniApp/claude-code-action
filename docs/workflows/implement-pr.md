# Issue Implementation Draft PR

[Workflow YAML](../../.github/workflows/implement-pr.yml) · [Compiled flow and Agent prompts](prompt-assembly/implement-pr.md) · [Trigger map](../design/flows/README.md)

The repository owner can comment `@agent implement-pr plan=<comment_id> [<request>]` on an open Issue to publish a task branch and draft PR. Set `AGENT_ISSUE_IMPLEMENTATION_POLICY` to `issue-draft-pr@1` and enable **Allow GitHub Actions to create and approve pull requests** in repository settings before hosted use.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters                    |
| --------------- | -------------- | -------------------------- |
| `workflow_call` | —              | Reusable workflow contract |
| `issue_comment` | `created`      | All/default activity       |

<!-- END GENERATED: workflow-triggers -->

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** None (explicit)

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job         | Runner                  | Needs       | Declared permissions                                                                      | Condition / reusable call                                                                                                                                                                                                                               |
| ----------- | ----------------------- | ----------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize` | `ubuntu-latest`         | —           | `contents`: `read`<br>`issues`: `read`                                                    | if: `github.event_name == 'issue_comment' && github.event.action == 'created' && github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.issue.pull_request == null && contains(github.event.comment.body, '@agent')` |
| `implement` | `ubuntu-24.04-firewall` | `authorize` | `contents`: `write`<br>`issues`: `write`<br>`pull-requests`: `write`<br>`actions`: `read` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.authorize.outputs.run == 'true'`                                                                                                                                |

**Action calls**

| Job / step                                                               | Action reference                                                   | Declared condition                                     |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `authorize` / `authorize`<br>Authorize the Issue implementation          | `$/.github/actions/flow-preflight`                                 | —                                                      |
| `implement` / Step 1                                                     | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `implement` / `artifact-session`<br>Prepare the Host PR artifact session | `$/.github/actions/implementation-artifact-session`                | —                                                      |
| `implement` / `codex`<br>Run managed codex                               | `$/`                                                               | `steps.select.outputs.backend == 'codex'`              |
| `implement` / `codebuddy`<br>Run managed codebuddy                       | `$/`                                                               | `steps.select.outputs.backend == 'codebuddy'`          |
| `implement` / Upload agent diagnostics                                   | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

The Host saves the validated PR title and body in a GitHub Actions artifact before publishing the branch. The tracking comment stores the artifact reference and digest. If PR creation fails, the Host retains the branch. A same-trigger retry uses the matching remote commit and the saved description while the artifact remains available.

The shared implementation node prepares the frozen base’s locked Bun dependencies before starting Codex in repositories where the policy is enabled. See the [dependency policy](implement.md) for repository selection, offline checks, and failure behavior.

See [the caller setup](shared-agent-flows.md) for cross-repository use.

<!-- BEGIN GENERATED: workflow-call-contract -->

Generated from `on.workflow_call`.

### Inputs

| Input                            | Type     | Required | Default | Description                                                  |
| -------------------------------- | -------- | -------- | ------- | ------------------------------------------------------------ |
| `agent_backend`                  | `string` | No       | —       | Managed backend, codex or codebuddy.                         |
| `diagnostic_mode`                | `string` | No       | —       | Summary or full diagnostics.                                 |
| `timeout_seconds`                | `string` | No       | —       | Managed run timeout in seconds.                              |
| `max_parallel_nodes`             | `string` | No       | —       | Maximum parallel managed nodes.                              |
| `codex_main_model`               | `string` | No       | —       | Codex main provider/model reference.                         |
| `codex_subagent_model`           | `string` | No       | —       | Codex subagent provider/model reference.                     |
| `codebuddy_model`                | `string` | No       | —       | Native CodeBuddy model.                                      |
| `codebuddy_internet_environment` | `string` | No       | —       | CodeBuddy network environment.                               |
| `write_policy`                   | `string` | No       | —       | Repository Issue implementation policy, disabled when empty. |

### Secrets

| Secret                   | Required | Description |
| ------------------------ | -------- | ----------- |
| `CODEX_MAIN_API_KEY`     | No       | —           |
| `CODEX_SUBAGENT_API_KEY` | No       | —           |
| `CODEBUDDY_API_KEY`      | No       | —           |

### Outputs

| Output        | Description                                                                    | Value                                       |
| ------------- | ------------------------------------------------------------------------------ | ------------------------------------------- |
| `backend`     | Managed backend reported by the Action, or empty when the Action reports none. | `${{ jobs.implement.outputs.backend }}`     |
| `conclusion`  | Host conclusion, or empty when the Action reports none.                        | `${{ jobs.implement.outputs.conclusion }}`  |
| `run_status`  | Normalized run status reported by the Action, or empty when unavailable.       | `${{ jobs.implement.outputs.run_status }}`  |
| `session_id`  | Provider session ID, or empty when the backend reports none.                   | `${{ jobs.implement.outputs.session_id }}`  |
| `branch_name` | Published implementation branch, or empty when the Host reports no branch.     | `${{ jobs.implement.outputs.branch_name }}` |

<!-- END GENERATED: workflow-call-contract -->
