# Roll out managed Agent workflows

Use these commands from the action repository checkout to install, configure and update Agent callers in repositories you own or organizations where you are an owner. The workflows retain the repository owner actor gate (`147187107`) and require the same actor on reruns.

Authenticate with `gh auth login`. For draft PR creation, a classic credential needs `repo` (or `public_repo` for public targets), `workflow` and organization membership access (`read:org`) when targeting an organization. A fine-grained credential needs access to the selected repositories with Contents, Workflows and Pull requests write permissions, plus access to read organization membership. GitHub enforces fine-grained permissions when requests are made. Dry runs require read access to the target repositories and shared workflow revision.

## 1. Provision caller workflows

Keep an active default branch and a workflow named `CI All` at `.github/workflows/ci-all.yml`. Enable `pull_request` opening runs and put the zero-permission `mark-pr-opened` job directly inside `CI All`. Copy the job from the [opening-marker example](../../examples/ci-opening-marker.yml). Automatic review listens for `CI All` completion and verifies the opening run and PR head. Manual `@agent review-pr` listens for new PR conversation comments.

The managed jobs use `ubuntu-24.04-firewall`. The caller repository needs `.github/egress-firewall.yaml` in enforce mode with exact hostnames. Provision includes the [canonical policy](../../.github/egress-firewall.yaml) if the file is missing. Check that an existing policy permits the hosts your selected backend needs. Provision reports its validation result and leaves the file untouched.

```bash
bun run agents:provision --repo OWNER/REPO --flows comment,pr-review
bun run agents:provision --org ORG --repos repo-a,repo-b --flows comment,pr-review --create-pr
bun run agents:provision --org ORG --interactive --no-open
```

Both rollout commands default to a dry run and show a diff for each changed file. Use `--create-pr` to create one branch and draft PR per repository with changes. Review the diff before merging. Provision can replace an existing canonical caller at the same path. If migrating from a combined caller, remove its old jobs separately to avoid duplicate runs.

| Flow           | Caller under `.github/workflows/`                                       |
| -------------- | ----------------------------------------------------------------------- |
| `comment`      | [`agent-comment.yml`](../../examples/flows/agent-comment.yml)           |
| `pr-review`    | [`agent-pr-review.yml`](../../examples/flows/agent-pr-review.yml)       |
| `implement`    | [`agent-implement.yml`](../../examples/flows/agent-implement.yml)       |
| `implement-pr` | [`agent-implement-pr.yml`](../../examples/flows/agent-implement-pr.yml) |

## 2. Configure variables and model secrets

From the action repository checkout, run `bun run vars:configure --repo OWNER/REPO` to set repository variables. For shared organization variables, use `bun run vars:configure --org ORG --repos repo-a,repo-b`. Set model keys through GitHub repository settings or `gh secret set SECRET_NAME --repo OWNER/REPO`. Follow the [configuration checklist](configuration.md#what-to-configure) for backend, model, timeout and diagnostic settings.

The `vars:configure --interactive` browser form selects repositories and accepts model secrets within the organization that owns the current GitHub checkout. From this checkout it supports `cityofstars-UniApp`. To use it for another organization, change to a checkout owned by that organization and run `bun /path/to/claude-code-action/scripts/configure-github-variables.ts --interactive`.

The split review caller supplies the CI identity itself. The configuration tool still offers the two optional CI identity variables for existing combined callers.

Set `AGENT_ISSUE_IMPLEMENTATION_POLICY` to `issue-branch@1` for branch publication or `issue-draft-pr@1` for draft PR and branch publication. An empty value disables writes. Enable **Allow GitHub Actions to create and approve pull requests** in the target repository's Actions settings for `implement-pr`.

## 3. Sync pins to a reviewed commit

```bash
bun run agents:sync --repo OWNER/REPO --flows pr-review --sha "$REVIEWED_SHA"
bun run agents:sync --org ORG --interactive --sha "$REVIEWED_SHA" --create-pr
```

Set `REVIEWED_SHA` to the full 40-character SHA from the action repository. When `--sha` is omitted, both commands query GitHub for the live `codex` head of `cityofstars-UniApp/claude-code-action`. Pass `--sha` explicitly to use a particular reviewed commit from your checkout. A full SHA fixes the workflow and its same-revision Action and helpers to the code you reviewed. Branches and tags can move, and GitHub Actions gives `@latest` no special meaning.

Sync updates the pins in existing selected caller files. If the new revision requires caller edits, sync reports the incompatible contract and skips the repository. Review any required caller edits or regenerate the caller with provision. See the [shared workflow contract](../workflows/shared-agent-flows.md) for inputs, secrets and outputs.
