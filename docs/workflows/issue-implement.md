# Issue Implementation

[Workflow YAML](../../.github/workflows/issue-implement.yml)

The repository owner can comment `@agent implement plan=<comment_id> [<request>]` on an open Issue to publish a task branch. Set `AGENT_ISSUE_IMPLEMENTATION_POLICY` to `issue-branch@1` or `issue-draft-pr@1` to enable it.

## Trigger and filters

<!-- BEGIN GENERATED: workflow-triggers -->

| Event           | Activity types | Filters              |
| --------------- | -------------- | -------------------- |
| `issue_comment` | `created`      | All/default activity |

<!-- END GENERATED: workflow-triggers -->

## Runner and jobs

<!-- BEGIN GENERATED: workflow-jobs -->

**Workflow-level permissions:** None (explicit)

The job table records declarations in the YAML. `Not declared` leaves GitHub's inheritance or repository defaults in effect.

| Job         | Runner                  | Needs       | Declared permissions                     | Condition / reusable call                                                                                                                                                   |
| ----------- | ----------------------- | ----------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize` | `ubuntu-latest`         | —           | `contents`: `read`<br>`issues`: `read`   | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.issue.pull_request == null && contains(github.event.comment.body, '@agent')` |
| `implement` | `ubuntu-24.04-firewall` | `authorize` | `contents`: `write`<br>`issues`: `write` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.authorize.outputs.run == 'true'`                                                    |

**Action calls**

| Job / step                             | Action reference                                                   | Declared condition                                     |
| -------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `authorize` / Step 1                   | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `authorize` / Step 2                   | `oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6`       | —                                                      |
| `implement` / Step 1                   | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `implement` / Run managed codex        | `./`                                                               | `steps.select.outputs.backend == 'codex'`              |
| `implement` / Run managed claude       | `./`                                                               | `steps.select.outputs.backend == 'claude'`             |
| `implement` / Run managed codebuddy    | `./`                                                               | `steps.select.outputs.backend == 'codebuddy'`          |
| `implement` / Upload agent diagnostics | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

The read-only authorization job freezes the approved plan, trigger, and base commit. The write job checks them again, runs the selected backend in a writable isolated Git checkout, and publishes the sealed commits. The Host creates a task branch and updates one tracking comment. A clean checkout at the frozen base produces `publication_status=no-change`.

The implementation node may run one configured correction turn in its existing session and worktree. The Host seals and checks the checkout before finalizing the structured result, and checks it again after a correction. Pending changes must be committed or removed by the agent before publication.
