# Configuration

GitHub repository variables and secrets supply values to a workflow. The workflow selects a backend and passes named inputs to the root Action. The Action validates them against its checked-in model catalog and constructs the CLI invocation.

## Repository access and pull requests

Agent execution is restricted to `Cityofstarso-O`, GitHub actor ID `147187107`. Every Agent job checks this ID and requires the triggering actor to match the initial owner actor before runner allocation. The root Action repeats both checks before installing Bun or Bubblewrap. Other users, collaborators, bots, GitHub Apps, fork pull requests, and reruns initiated by another actor do not reach model credentials or publication.

Keep pull requests enabled for the Issue and PR Agent paths, but use **Settings > General > Features > Pull requests > Collaborators only** so external users cannot propose pull requests to this public repository. This repository currently uses `pull_request_creation_policy: collaborators_only`; `Cityofstarso-O` is its only collaborator. A public repository can still be forked, and GitHub can create a skipped workflow-run record for a matching external event. That run record does not allocate an Agent runner when the owner gate fails.

## Model selection

Codex and Claude use two role values, `<BACKEND>_MAIN_MODEL` and `<BACKEND>_SUBAGENT_MODEL`. A value is a strict `provider/model` reference from [`src/providers/model-catalog.json`](../../src/providers/model-catalog.json). The catalog owns provider endpoints, wire protocols, model IDs, and Codex model metadata. A provider or model that is not in the catalog fails before a model request is made.

The current catalog contains:

| Provider/model                 | Codex Responses | Claude Messages |
| ------------------------------ | --------------- | --------------- |
| `allin-ai/gpt-6.2-sol`         | Yes             | No              |
| `opencode/deepseek-v4.1-flash` | Yes             | Yes             |

There is no Allin Claude main model entry yet because its exact model ID has not been verified. Claude custom runs therefore fail until a reviewed catalog entry is added.

Role resolution is deterministic:

- Both model roles are required. Missing either main or subagent is an error.
- Equal references select one model without a gateway.
- Different models on the same provider use the provider directly when the roles have the same effective key and the provider does not require a per-request session header. A missing role key reuses the other role's key.
- Different models on the same provider use the loopback gateway when both role keys are present and different.
- Different providers always use the loopback gateway and require both role keys.

There is no gateway enable/disable variable. The host derives the route from the model pair and credentials. OpenCode requires a session header, so its routes always use a gateway, including a single-model run.

## What to configure

For the declarative `comment` and `pr-review` flows, set `AGENT_BACKEND`, the selected backend's model roles, `AGENT_TIMEOUT_SECONDS`, `AGENT_DIAGNOSTIC_MODE`, and optionally `AGENT_MAX_PARALLEL_NODES` when overriding their defaults. The event-routed reusable workflow uses the same backend and role settings.

| Backend               | Repository variables                                                                         | Repository secrets                               |
| --------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Codex, single model   | Set both model roles to the same value, for example `opencode/deepseek-v4.1-flash`           | `CODEX_MAIN_API_KEY`                             |
| Codex, two providers  | `CODEX_MAIN_MODEL=allin-ai/gpt-6.2-sol`, `CODEX_SUBAGENT_MODEL=opencode/deepseek-v4.1-flash` | `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`   |
| Claude, single model  | Set both Claude model roles to the same Messages-capable catalog model                       | `CLAUDE_MAIN_API_KEY`                            |
| Claude, two providers | Two Messages-capable catalog models from different providers                                 | `CLAUDE_MAIN_API_KEY`, `CLAUDE_SUBAGENT_API_KEY` |
| CodeBuddy, native     | `AGENT_BACKEND=codebuddy`; optionally `CODEBUDDY_MODEL`                                      | `CODEBUDDY_API_KEY`                              |

Same-provider dual-model runs can use either one shared role key or two separate role keys. Different role keys select the gateway. Different providers always need both keys. If both roles use the exact same model reference, the two supplied role keys must match because the gateway cannot distinguish main and subagent requests by model alone.

Set these in **Settings > Secrets and variables > Actions**. The built-in GitHub job token requires no repository secret. All Agent entry points use the managed role model credentials listed below.

## Declarative flows

Ordinary mentions select `comment`, which materializes a read-only head snapshot and publishes a validated reply. PR review selects `pr-review`, which materializes a read-only head and diff snapshot and publishes one `COMMENT` review. Explicit, authorized Issue commands select `implement` or `implement-pr`. `AGENT_MAX_PARALLEL_NODES` defaults to `1`. Values `2..8` allow dependency-ready nodes to overlap. Flow YAML owns scope, prompts, agents, skills, outputs, transforms, and publication. See the [generated flow declarations](../../config/README.md).

Leave `AGENT_ISSUE_IMPLEMENTATION_POLICY` empty to disable Issue write flows. Use `issue-branch@1` for branch delivery or `issue-draft-pr@1` for branch and draft PR delivery. The Action defaults the base to the repository's default branch when `base_branch` is empty.

The result MCP stays in the host process and shares one in-memory draft across the initial CLI run and at most one resume turn. Scope, tools, mounts, output validation, freshness checks, and publication remain host-fixed.

`AGENT_PR_REVIEW_CONTEXT` is obsolete and is not read by active workflows. `managed_pr` and `managed_pr_context` have been removed and now fail explicitly; scope and publication behavior come only from the selected YAML under `config/flows/`.

PR review workflows must provide a stable repository/PR/trigger/head publication key in job-level `concurrency.group` with `cancel-in-progress: false` and pass the identical value through `publication_concurrency_key`. Missing or mismatched host markers fail closed before a review write.

### Set variables with the helper

Run `bun run vars:configure` from the repository root after authenticating GitHub CLI with `gh auth login`. The helper discovers repository variables referenced by `.github/workflows`, shows their purpose and current values, and writes the values you confirm with `gh variable set`.

- Press Enter to keep an existing value, accept a displayed suggestion, or skip a variable without a suggestion.
- Enter `:skip` to leave a variable unchanged or `:empty` to set an empty value.
- Use `--only AGENT_BACKEND,CODEX_MAIN_MODEL,CODEX_SUBAGENT_MODEL` to configure a subset.
- Use `--dry-run` to inspect prompts and selected values without changing GitHub.
- Use `--org <organization> --repos repo-a,repo-b` for organization variables limited to selected repositories, or use `--visibility all|private` explicitly.
- Use `bun run vars:configure -- -i` to configure organization variables in a local browser form. Interactive mode is limited to the organization that owns the current repository, lets you choose target repositories, and writes repository-level variables to each selected repository. The server binds only to `127.0.0.1`.
- The browser form reads current values from the current repository, uses `src/providers/model-catalog.json` as the reviewed model list, and optionally imports model names from `~/.codex/cc-switch-model-catalog.json` as local-only suggestions. It includes write-only API-key fields under model selectors; blank key fields leave existing secrets unchanged.
- Use `--repos repo-a,repo-b` to pre-select repositories; all organization repositories are offered in the browser. Add `--no-open` when browser auto-launch is not wanted, or combine the browser form with `--dry-run`.
- The terminal prompt mode handles non-secret variables only. Interactive mode can set variables and the selected backend model secrets for every chosen repository.

## Repository variables

The bundled workflows read repository variables directly. The checked-in reusable caller maps its variables into `workflow_call` inputs. Regenerate the reference below with `bun run docs:generate` and check freshness with `bun run docs:check`.

`AGENT_BACKEND` selects the backend and defaults to `codex`. For the reusable workflow, an explicit `agent_backend` input wins, then the calling repository's `AGENT_BACKEND`, then `codex`. The event-routed workflow is active; checked-in callers pin the final reusable workflow object, whose internal Action steps remain on the separately reviewed runtime commit. Upgrade caller pins before relying on input names introduced by a newer workflow revision.

<!-- BEGIN GENERATED: github-variables -->

| GitHub variable                  | Workflow file                                                                                                                                                                                                                                                                                                                 | Job / step · field                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Use   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `AGENT_BACKEND`                  | 1, 2: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>3, 4: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>5: [`.github/workflows/agent-run.yml`](../../.github/workflows/agent-run.yml)<br>6, 7: [`examples/agent-run.yml`](../../examples/agent-run.yml) | 1. `claude / select · env.AGENT_BACKEND`<br>2. `pr-mention / select · env.AGENT_BACKEND`<br>3. `review-ci-success / select · env.AGENT_BACKEND`<br>4. `review-command / select · env.AGENT_BACKEND`<br>5. `agent-run / select · env.REPOSITORY_DEFAULT_BACKEND`<br>6. `agent · with.agent_backend`<br>7. `agent · with.repository_default_backend`                                                                                                                                                                                                                                                                                                                                                                                            | Value |
| `AGENT_DIAGNOSTIC_MODE`          | 1, 2, 3, 4, 5, 6: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>7, 8, 9, 10, 11, 12: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>13: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                         | 1. `claude / claude · with.diagnostic_mode`<br>2. `claude / codex · with.diagnostic_mode`<br>3. `claude / codebuddy · with.diagnostic_mode`<br>4. `pr-mention / claude · with.diagnostic_mode`<br>5. `pr-mention / codex · with.diagnostic_mode`<br>6. `pr-mention / codebuddy · with.diagnostic_mode`<br>7. `review-ci-success / claude · with.diagnostic_mode`<br>8. `review-ci-success / codex · with.diagnostic_mode`<br>9. `review-ci-success / codebuddy · with.diagnostic_mode`<br>10. `review-command / claude · with.diagnostic_mode`<br>11. `review-command / codex · with.diagnostic_mode`<br>12. `review-command / codebuddy · with.diagnostic_mode`<br>13. `agent · with.diagnostic_mode`                                        | Value |
| `AGENT_MAX_PARALLEL_NODES`       | 1, 2, 3, 4, 5, 6: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>7, 8, 9, 10, 11, 12: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>13: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                         | 1. `claude / claude · with.max_parallel_nodes`<br>2. `claude / codex · with.max_parallel_nodes`<br>3. `claude / codebuddy · with.max_parallel_nodes`<br>4. `pr-mention / claude · with.max_parallel_nodes`<br>5. `pr-mention / codex · with.max_parallel_nodes`<br>6. `pr-mention / codebuddy · with.max_parallel_nodes`<br>7. `review-ci-success / claude · with.max_parallel_nodes`<br>8. `review-ci-success / codex · with.max_parallel_nodes`<br>9. `review-ci-success / codebuddy · with.max_parallel_nodes`<br>10. `review-command / claude · with.max_parallel_nodes`<br>11. `review-command / codex · with.max_parallel_nodes`<br>12. `review-command / codebuddy · with.max_parallel_nodes`<br>13. `agent · with.max_parallel_nodes` | Value |
| `AGENT_TIMEOUT_SECONDS`          | 1, 2, 3, 4, 5, 6: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>7, 8, 9, 10, 11, 12: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>13: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                         | 1. `claude / claude · with.timeout_seconds`<br>2. `claude / codex · with.timeout_seconds`<br>3. `claude / codebuddy · with.timeout_seconds`<br>4. `pr-mention / claude · with.timeout_seconds`<br>5. `pr-mention / codex · with.timeout_seconds`<br>6. `pr-mention / codebuddy · with.timeout_seconds`<br>7. `review-ci-success / claude · with.timeout_seconds`<br>8. `review-ci-success / codex · with.timeout_seconds`<br>9. `review-ci-success / codebuddy · with.timeout_seconds`<br>10. `review-command / claude · with.timeout_seconds`<br>11. `review-command / codex · with.timeout_seconds`<br>12. `review-command / codebuddy · with.timeout_seconds`<br>13. `agent · with.timeout_seconds`                                        | Value |
| `CLAUDE_MAIN_MODEL`              | 1, 2: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>3, 4: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>5: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                                                     | 1. `claude / claude · with.claude_main_model`<br>2. `pr-mention / claude · with.claude_main_model`<br>3. `review-ci-success / claude · with.claude_main_model`<br>4. `review-command / claude · with.claude_main_model`<br>5. `agent · with.claude_main_model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Value |
| `CLAUDE_SUBAGENT_MODEL`          | 1, 2: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>3, 4: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>5: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                                                     | 1. `claude / claude · with.claude_subagent_model`<br>2. `pr-mention / claude · with.claude_subagent_model`<br>3. `review-ci-success / claude · with.claude_subagent_model`<br>4. `review-command / claude · with.claude_subagent_model`<br>5. `agent · with.claude_subagent_model`                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Value |
| `CODEBUDDY_INTERNET_ENVIRONMENT` | 1, 2: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>3, 4: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>5: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                                                     | 1. `claude / codebuddy · with.codebuddy_internet_environment`<br>2. `pr-mention / codebuddy · with.codebuddy_internet_environment`<br>3. `review-ci-success / codebuddy · with.codebuddy_internet_environment`<br>4. `review-command / codebuddy · with.codebuddy_internet_environment`<br>5. `agent · with.codebuddy_internet_environment`                                                                                                                                                                                                                                                                                                                                                                                                   | Value |
| `CODEBUDDY_MODEL`                | 1, 2: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>3, 4: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>5: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                                                     | 1. `claude / codebuddy · with.model`<br>2. `pr-mention / codebuddy · with.model`<br>3. `review-ci-success / codebuddy · with.model`<br>4. `review-command / codebuddy · with.model`<br>5. `agent · with.codebuddy_model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Value |
| `CODEX_MAIN_MODEL`               | 1, 2: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>3, 4: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>5: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                                                     | 1. `claude / codex · with.codex_main_model`<br>2. `pr-mention / codex · with.codex_main_model`<br>3. `review-ci-success / codex · with.codex_main_model`<br>4. `review-command / codex · with.codex_main_model`<br>5. `agent · with.codex_main_model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Value |
| `CODEX_SUBAGENT_MODEL`           | 1, 2: [`.github/workflows/claude.yml`](../../.github/workflows/claude.yml)<br>3, 4: [`.github/workflows/pr-review-multi.yml`](../../.github/workflows/pr-review-multi.yml)<br>5: [`examples/agent-run.yml`](../../examples/agent-run.yml)                                                                                     | 1. `claude / codex · with.codex_subagent_model`<br>2. `pr-mention / codex · with.codex_subagent_model`<br>3. `review-ci-success / codex · with.codex_subagent_model`<br>4. `review-command / codex · with.codex_subagent_model`<br>5. `agent · with.codex_subagent_model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Value |

<!-- END GENERATED: github-variables -->

## Repository secrets

Set secrets under **Settings > Secrets and variables > Actions > Secrets**. The reusable workflow maps role secrets explicitly under the calling job's `secrets:` block.

| GitHub secret             | Action input              | Runtime use                                                                                     |
| ------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------- |
| `CODEX_MAIN_API_KEY`      | `codex_main_api_key`      | The selected Codex main model provider.                                                         |
| `CODEX_SUBAGENT_API_KEY`  | `codex_subagent_api_key`  | The selected Codex subagent provider. Empty reuses the main key when the provider is the same.  |
| `CLAUDE_MAIN_API_KEY`     | `claude_main_api_key`     | The selected Claude main model provider.                                                        |
| `CLAUDE_SUBAGENT_API_KEY` | `claude_subagent_api_key` | The selected Claude subagent provider. Empty reuses the main key when the provider is the same. |
| `CODEBUDDY_API_KEY`       | `codebuddy_api_key`       | Native CodeBuddy authentication.                                                                |

All managed roots use the built-in job `GITHUB_TOKEN`. The gateway host keeps provider keys and gives the CLI only the direct provider token or a per-run loopback token, depending on the selected route.

## Workflow and Action references

- [Issue and PR workflow settings](../workflows/claude.md#settings-and-action-calls)
- [Reusable workflow inputs](../workflows/agent-run.md#workflow-call-contract) and [credentials](../workflows/agent-run.md#credential-routing)
- [Root Action inputs and runtime mapping](../actions/root-action.md#inputs)
- [Backend CLI arguments and credentials](../base-action/backend/README.md)

## Configuration traces

### Trace an Issue single-model run

1. Set `AGENT_BACKEND=codex`, `CODEX_MAIN_MODEL=allin-ai/gpt-6.2-sol`, and secret `CODEX_MAIN_API_KEY`.
2. The Issue workflow selects the literal Codex step and passes `vars.CODEX_MAIN_MODEL` to Action input `codex_main_model`. [Issue workflow settings](../workflows/claude.md#settings-and-action-calls)
3. The host resolves both catalog values. If they are equal and their keys match, it selects single-model mode and passes the native model ID `gpt-6.2-sol` to `codex exec`. The CLI connects directly to Allin AI with `CODEX_GATEWAY_TOKEN` populated from the shared role key. [Codex arguments](../base-action/backend/codex.md#managed-cli-arguments)

### Trace a reusable two-provider gateway task

1. Set `CODEX_MAIN_MODEL=allin-ai/gpt-6.2-sol` and `CODEX_SUBAGENT_MODEL=opencode/deepseek-v4.1-flash`. Add both Codex role secrets and map them in the caller.
2. The reusable workflow passes both role references and the selected backend's secrets to its literal Codex Action step. [Reusable workflow inputs](../workflows/agent-run.md#workflow-call-contract)
3. Because the providers differ, the host starts the loopback Responses gateway. Codex receives the main native model, the local gateway URL, the generated catalog, and the OpenCode metadata as its default subagent model.
4. The gateway routes main-model requests with `CODEX_MAIN_API_KEY` to Allin AI and subagent requests with `CODEX_SUBAGENT_API_KEY` to OpenCode Go. [Gateway routes and overrides](../base-action/backend/codex.md#managed-codex-responses-gateway)

## Managed-only rule

All Agent workflows use the managed runner. Legacy direct-provider inputs are not part of the public interface.
