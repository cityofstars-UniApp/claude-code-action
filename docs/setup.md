# Setup Guide

This fork can run Claude, Codex, or CodeBuddy through repository workflows. Start with the [documentation index](./README.md), choose a path in [Usage](guides/usage.md#repository-workflows), and map repository variables and secrets in [Configuration](guides/configuration.md#what-to-configure). Hosted Issue, Codex delegation, Claude connectivity, and Codex PR review/mention acceptance have passed; other managed paths remain pending.

## Hosted workflow setup

The fork's workflows run on `ubuntu-24.04-firewall`, a GitHub-hosted runner that applies the calling repository's egress policy. Keep `.github/egress-firewall.yaml` at `mode: enforce` and add only the exact hosts the selected providers need. The current catalog uses `allincode.top`, `opencode.ai`, the CodeBuddy host, and GitHub/package hosts listed in the checked-in [firewall configuration](../.github/egress-firewall.yaml).

Set `AGENT_BACKEND`. An empty value means `codex`. Codex and Claude model roles use strict `provider/model` references from [`src/providers/model-catalog.json`](../src/providers/model-catalog.json). Both main and subagent role values are required. The host derives single-model, direct dual-model, or gateway routing from the model pair and role keys. A provider that requires a session header, such as OpenCode, always uses the loopback gateway.

| Workflow path                                      | Repository variables                                                                                                  | Secrets                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Ordinary Issue, PR mention, or automatic PR review | `AGENT_BACKEND`, plus the selected backend's main/subagent model roles                                                | The matching main/subagent role keys, or `CODEBUDDY_API_KEY` |
| Codex single model                                 | `CODEX_MAIN_MODEL=allin-ai/gpt-6.2-sol`; leave `CODEX_SUBAGENT_MODEL` empty                                           | `CODEX_MAIN_API_KEY`                                         |
| Codex two-provider run                             | `CODEX_MAIN_MODEL=allin-ai/gpt-6.2-sol`, `CODEX_SUBAGENT_MODEL=opencode/deepseek-v4.1-flash`                          | `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`               |
| Claude single model                                | `AGENT_BACKEND=claude` and a Messages-capable catalog model                                                           | The corresponding Claude role key                            |
| Reusable prompt task                               | Variables mapped by [examples/agent-run.yml](../examples/agent-run.yml), including the selected backend's model roles | The role keys mapped by the caller                           |
| CodeBuddy                                          | `AGENT_BACKEND=codebuddy`, optionally `CODEBUDDY_MODEL`                                                               | `CODEBUDDY_API_KEY`                                          |

No Claude main model is registered because the Allin model ID is not verified. The current Messages-capable catalog entry is `opencode/deepseek-v4.1-flash`. Add a reviewed catalog entry before configuring an Allin Claude main model.

The reusable caller maps values explicitly. See [Reusable workflow inputs](workflows/agent-run.md#workflow-call-contract). Keep provider keys out of repository variables and workflow logs.

The root Action uses the job's built-in `GITHUB_TOKEN` automatically. Set access in the job's `permissions:` block; do not pass a GitHub credential. Model credentials are separate from GitHub permissions. See [Security](./security.md#backend-paths-and-trust-boundaries).

## Manual Setup (Direct Claude API)

**Requirements**: You must be a repository admin to complete these steps.

1. Add model authentication to repository secrets:
   - `ANTHROPIC_API_KEY` for API-key authentication
   - or `CLAUDE_CODE_OAUTH_TOKEN` for OAuth-token authentication
2. Copy the workflow file from [`examples/claude.yml`](../examples/claude.yml) into your repository's `.github/workflows/`.

The manual direct-Claude path is separate from the managed role-model workflows. The bundled `claude.yml` and `claude-review.yml` use managed backends and the model catalog.

## Security Best Practices

**IMPORTANT: Never commit API keys directly to a repository. Always use GitHub Actions secrets.**

This applies to `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`, `CLAUDE_MAIN_API_KEY`, `CLAUDE_SUBAGENT_API_KEY`, and `CODEBUDDY_API_KEY`.

```yaml
# Correct: reference a repository secret.
anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

```yaml
# Wrong: the credential is exposed in the repository.
anthropic_api_key: "sk-ant-..."
```

Rotate keys regularly, avoid logging environment variables, and use organization or environment secrets only with a deliberate access policy.
