# Issue Implementation Draft PR

[Workflow YAML](../../.github/workflows/issue-implement-pr.yml)

The repository owner can comment `@agent implement-pr plan=<comment_id> [<request>]` on an open Issue to publish a task branch and draft PR. Set `AGENT_ISSUE_IMPLEMENTATION_POLICY` to `issue-draft-pr@1` and enable **Allow GitHub Actions to create and approve pull requests** in repository settings before hosted use.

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

| Job         | Runner                  | Needs       | Declared permissions                                                                      | Condition / reusable call                                                                                                                                                   |
| ----------- | ----------------------- | ----------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize` | `ubuntu-latest`         | —           | `contents`: `read`<br>`issues`: `read`                                                    | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && github.event.issue.pull_request == null && contains(github.event.comment.body, '@agent')` |
| `implement` | `ubuntu-24.04-firewall` | `authorize` | `contents`: `write`<br>`issues`: `write`<br>`pull-requests`: `write`<br>`actions`: `read` | if: `github.actor_id == '147187107' && github.triggering_actor == github.actor && needs.authorize.outputs.run == 'true'`                                                    |

**Action calls**

| Job / step                                                               | Action reference                                                   | Declared condition                                     |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `authorize` / Step 1                                                     | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `authorize` / Step 2                                                     | `oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6`       | —                                                      |
| `implement` / Step 1                                                     | `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`        | —                                                      |
| `implement` / `artifact-session`<br>Prepare the Host PR artifact session | `./.github/actions/implementation-artifact-session`                | —                                                      |
| `implement` / Run managed codex                                          | `./`                                                               | `steps.select.outputs.backend == 'codex'`              |
| `implement` / Run managed claude                                         | `./`                                                               | `steps.select.outputs.backend == 'claude'`             |
| `implement` / Run managed codebuddy                                      | `./`                                                               | `steps.select.outputs.backend == 'codebuddy'`          |
| `implement` / Upload agent diagnostics                                   | `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` | `${{ always() && steps.select.outcome == 'success' }}` |

<!-- END GENERATED: workflow-jobs -->

The Host saves the validated PR title and body in a GitHub Actions artifact before publishing the branch. The tracking comment stores the artifact reference and digest. If PR creation fails, the Host retains the branch. A same-trigger retry uses the matching remote commit and the saved description while the artifact remains available.
