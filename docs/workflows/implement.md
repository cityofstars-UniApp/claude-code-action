# Issue Implementation

[Workflow YAML](../../.github/workflows/implement.yml) · [Compiled flow and Agent prompts](prompt-assembly/implement.md) · [Trigger map](../design/flows/README.md)

The repository owner can comment `@agent implement plan=<comment_id> [<request>]` on an open Issue to publish a task branch. Set `AGENT_ISSUE_IMPLEMENTATION_POLICY` to `issue-branch@1` or `issue-draft-pr@1` to enable it.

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

| Job         | Runner                  | Needs       | Declared permissions                     | Condition / reusable call                                                                                                                                                                                                                               |
| ----------- | ----------------------- | ----------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize` | `ubuntu-latest`         | —           | `contents`: `read`<br>`issues`: `read`   | if: `github.event_name == 'issue_comment' && github.event.action == 'created' && github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.issue.pull_request == null && contains(github.event.comment.body, '@agent')` |
| `implement` | `ubuntu-24.04-firewall` | `authorize` | `contents`: `write`<br>`issues`: `write` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.authorize.outputs.run == 'true'`                                                                                                                                |

**Action calls**

| Job / step                                                      | Action reference                                                   | Declared condition                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `authorize` / `authorize`<br>Authorize the Issue implementation | `$/.github/actions/flow-preflight`                                 | —                                                      |
| `implement` / Step 1                                            | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `implement` / `codex`<br>Run managed codex                      | `$/`                                                               | `steps.select.outputs.backend == 'codex'`              |
| `implement` / `codebuddy`<br>Run managed codebuddy              | `$/`                                                               | `steps.select.outputs.backend == 'codebuddy'`          |
| `implement` / Upload agent diagnostics                          | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

The read-only authorization job freezes the approved plan, trigger, and base commit. The write job checks them again, runs the selected backend in a writable isolated Git checkout, and publishes the sealed commits. The Host creates a task branch and updates one tracking comment. A clean checkout at the frozen base produces `publication_status=no-change`.

The implementation node may run one configured correction turn in its existing session and worktree. The Host seals and checks the checkout before finalizing the structured result, and checks it again after a correction. Pending changes must be committed or removed by the agent before publication.

The frozen Bun dependency policy is enabled for Codex in `cityofstars-UniApp/claude-code-action`. Reusable workflow callers in other repositories and CodeBuddy use the standard checkout. Before the first Codex implementation turn in this repository, the Host runs `bun install --frozen-lockfile --ignore-scripts`. The policy requires a root `package.json` and a version 1 text `bun.lock` for a single package with npm registry dependencies. The installer uses a separate sandbox and private cache. Its broker can fetch only the tarballs named in the lockfile from `registry.npmjs.org`. Installation has a ten-minute cap and shares the workflow’s deadline and cancellation signal. A missing or unsupported lockfile, install error, or cleanup error stops the run before Codex starts.

The offline shell can run `bun test`, `bun run typecheck`, and `bun run format:check` against the read-only installation. Git excludes the prepared root `node_modules` tree and Host commit validation rejects attempts to publish it. The installer cache is cleaned outside the worktree. The install applies to the frozen base, so changes requiring new packages cannot be verified by this workflow. `dependency-preparation.json` records the lockfile digest, outcome, timing, and install cleanup status.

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
