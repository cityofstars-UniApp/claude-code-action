# Security

## Managed-only boundary

All Agent entry points use the root Action's managed runner. The model process receives a fixed CLI, an isolated workspace, a minimal environment, and only the selected role credential or a per-run loopback gateway token. The job's built-in `GITHUB_TOKEN` is used by the host for GitHub operations and is not passed to the model process.

## Access control

- Agent jobs are restricted to GitHub actor ID `147187107` (`Cityofstarso-O`). The triggering actor must also match the initial owner actor, so another collaborator cannot rerun an owner-started workflow. The job-level gate is evaluated before runner allocation.
- Other users, other collaborators, bots, and GitHub Apps stop before checkout, secret access, CLI installation, diagnostics publication, or model execution.
- An owner-triggered comment on a fork PR may start the read-only `fork-check` preflight on `ubuntu-latest`. It has only `pull-requests: read`, never checks out code, and cannot access model credentials. Sensitive Agent jobs stop after fork detection.
- The root Action independently checks the actor ID and triggering-actor consistency as its first step, before Bun installation, Bubblewrap setup, dependency installation, or model credential exposure.
- The root Action also rechecks event, actor, fork, subscription, and repository permission state before running a backend.
- `allowed_non_write_users` is rejected with the built-in job token.
- `allowed_bots` is not part of the managed public interface.
- This public repository keeps pull requests enabled but uses `collaborators_only` PR creation. `Cityofstarso-O` is currently the only collaborator. Public repositories can still be forked, and GitHub can record a matching workflow event, but the owner-only job gate prevents sensitive work or publication.

## Credentials

Model credentials are repository secrets:

- `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`
- `CLAUDE_MAIN_API_KEY`, `CLAUDE_SUBAGENT_API_KEY`
- `CODEBUDDY_API_KEY`

A direct route gives the CLI only the selected provider key. A gateway route keeps upstream keys in the host and gives the CLI a per-run loopback token. Gateway logs retain only model, role, provider, host, path, status, and success metadata; prompts, headers, keys, request bodies, and response bodies are excluded.

## Execution isolation

- Agent jobs run on `ubuntu-24.04-firewall` with `.github/egress-firewall.yaml` in `mode: enforce`.
- Managed execution requires Linux x64, Bubblewrap, and the fixed CLI package pin.
- Issue tasks run in a writable snapshot; PR review and reusable prompt tasks run in read-only workspaces.
- The host owns timeout, cancellation, process-tree termination, cleanup, and normalized artifacts.
- Custom MCP configuration, output schemas, session resume, custom working directories, and arbitrary CLI arguments are not accepted by the managed interface.

## PR publication

Managed PR analysis never checks out the PR branch. The host captures the diff and metadata, gives the model an empty read-only workspace, validates the returned findings against the captured diff, and rechecks the PR head before publication. The model cannot approve, request changes, merge, commit, or push. Stale or invalid results are not published.

## Diagnostics

Diagnostics are bounded and redacted. The default `summary` mode records commands and output tails. `full` additionally retains credential-filtered native JSONL. Secrets, GitHub tokens, and Authorization headers are replaced before persistence. Artifact retention is seven days in repository workflows.
