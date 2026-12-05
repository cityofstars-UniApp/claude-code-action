# Security

## Managed-only boundary

All Agent entry points use the root Action's managed runner. The model process receives a fixed CLI, an isolated workspace, a minimal environment, and only the selected role credential or a per-run loopback gateway token. The job's built-in `GITHUB_TOKEN` is used by the host for GitHub operations and is not passed to the model process.

## Access control

- Agent jobs require a human actor with repository write access.
- Fork pull requests are refused before checkout or model execution.
- The root Action rechecks event, actor, fork, and permission state before running a backend.
- `allowed_non_write_users` is rejected with the built-in job token.
- `allowed_bots` is not part of the managed public interface.
- Public-repository hardening remains tracked separately; until it lands, do not expose Agent workflows to untrusted commenters.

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
