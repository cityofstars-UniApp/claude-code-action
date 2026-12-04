# Setup Guide

This fork can run Claude, Codex, or CodeBuddy through repository workflows. Start with the [documentation index](./README.md), choose a path in [Usage](guides/usage.md#repository-workflows), and map repository variables and secrets in [Configuration](guides/configuration.md#repository-variables). GitHub-hosted acceptance for managed Codex and CodeBuddy is still pending; do not treat a local workflow check as evidence that a hosted run has passed.

## Hosted workflow setup

The fork's workflows run on `ubuntu-24.04-firewall`, a GitHub-hosted runner that applies the calling repository's egress policy. Keep the repository's `.github/egress-firewall.yaml` at `mode: enforce` and add only the exact hosts the selected provider needs. For managed Codex, the standard route uses `api.openai.com`; gateway mode uses the upstream hosts from [Managed Codex Responses gateway](base-action/backend/codex.md#managed-codex-responses-gateway). Managed CodeBuddy uses `www.codebuddy.ai`. Other package and GitHub hosts are listed in the checked-in [firewall configuration](../.github/egress-firewall.yaml).

Choose the workflow and credentials together:

| Workflow path                                         | Repository variables                                                                                                                                                                 | Secrets                                                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary Issue comment with Codex or CodeBuddy        | `AGENT_BACKEND` (empty means codex) and optional `CODEX_MODEL` or `CODEBUDDY_MODEL`                                                                                                  | `CODEX_API_KEY` for standard Codex or `CODEBUDDY_API_KEY` for CodeBuddy                                                                |
| Claude Issue and PR paths, including automatic review | `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, and optionally `ANTHROPIC_SERVICE_ACCOUNT_ID`. Set `AGENT_BACKEND=claude` to select Claude for ordinary Issue comments. | None for model authentication with workload identity federation                                                                        |
| Reusable prompt task                                  | The variables mapped by [examples/agent-run.yml](../examples/agent-run.yml), including `AGENT_INSTALL_POLICY` and `AGENT_TIMEOUT_SECONDS` for managed runs                           | `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` for Claude, `CODEX_API_KEY` for standard Codex, or `CODEBUDDY_API_KEY` for CodeBuddy. |
| Codex gateway                                         | `CODEX_GATEWAY_ENABLED=true` for Issue comments or `codex_gateway_enabled: true` as a boolean input to a gateway-capable reusable revision                                           | `CODEX_MAIN_API_KEY` and `CODEX_SUBAGENT_API_KEY`                                                                                      |

Set variables under **Settings → Secrets and variables → Actions → Variables** and secrets under the corresponding **Secrets** tab. The reusable caller maps values explicitly; see [Reusable workflow inputs](workflows/agent-run.md#inputs). Keep provider keys out of repository variables and workflow logs.

The root Action uses the job's built-in `GITHUB_TOKEN` automatically. Set access in the job's `permissions:` block; do not pass a GitHub credential. A separate `id-token: write` grant is needed for Claude API federation, not for GitHub operations. See [Security](./security.md#backend-paths-and-trust-boundaries).

## Manual Setup (Direct Claude API)

**Requirements**: You must be a repository admin to complete these steps.

1. Add model authentication to your repository secrets ([Learn how to use secrets in GitHub Actions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/using-secrets-in-github-actions)):
   - Either `ANTHROPIC_API_KEY` for API key authentication
   - Or `CLAUDE_CODE_OAUTH_TOKEN` for OAuth token authentication (Pro and Max users can generate this by running `claude setup-token` locally)
2. Copy the workflow file from [`examples/claude.yml`](../examples/claude.yml) into your repository's `.github/workflows/`

> Don't want to store a static API key at all? See [Workload Identity Federation](#workload-identity-federation) below.

## Workload Identity Federation

Workload Identity Federation (WIF) lets the action authenticate to the Claude API by exchanging the workflow's GitHub Actions OIDC token for a short-lived Anthropic access token — no `ANTHROPIC_API_KEY` secret to create, store, or rotate.

### One-time setup in the Claude Console

You need admin access to your Anthropic organization (Console → **Settings → Workload identity**):

1. **Register an issuer** for GitHub Actions with issuer URL `https://token.actions.githubusercontent.com` (JWKS source: `discovery`).
2. **Create a service account** (Settings → Service accounts) and add it to the workspace it should act in. Note the `svac_...` ID.
3. **Create a federation rule** targeting that service account, matched to your repository's OIDC claims (for example a subject prefix of `repo:your-org/your-repo:`). Note the `fdrl_...` rule ID.

See the [Workload Identity Federation documentation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation) for full details.

### Workflow configuration

```yaml
jobs:
  claude-response:
    runs-on: ubuntu-24.04-firewall
    permissions:
      contents: write
      pull-requests: write
      issues: write
      id-token: write # required: used to fetch the GitHub OIDC token
    steps:
      - uses: cityofstars-UniApp/claude-code-action@codex
        with:
          anthropic_federation_rule_id: fdrl_xxxxxxxxxxxx
          anthropic_organization_id: 00000000-0000-0000-0000-000000000000
          anthropic_service_account_id: svac_xxxxxxxxxxxx
          # Optional when the federation rule targets a single workspace:
          anthropic_workspace_id: wrkspc_xxxxxxxxxxxx
```

These values are identifiers, not credentials, so they can live directly in the workflow file (or in repository variables).

Notes:

- The workflow must grant `id-token: write` permission so the action can fetch a GitHub OIDC token. This OIDC token authenticates to Claude, not GitHub.
- Do not set `anthropic_api_key` or `claude_code_oauth_token` alongside the federation inputs — a static credential takes precedence and federation will not be used.
- The GitHub OIDC token is requested with audience `https://api.anthropic.com` by default, so set the federation rule's expected audience to that value (or leave the rule's audience unmatched). Use `anthropic_oidc_audience` only if your rule expects a different audience.
- Inline comment classification (`classify_inline_comments`) currently requires `anthropic_api_key`; with federation it is skipped and unconfirmed inline comments are posted directly.

## Security Best Practices

**⚠️ IMPORTANT: Never commit API keys directly to your repository! Always use GitHub Actions secrets.**

To securely use your Anthropic API key:

1. Add your API key as a repository secret:

   - Go to your repository's Settings
   - Navigate to "Secrets and variables" → "Actions"
   - Click "New repository secret"
   - Name it `ANTHROPIC_API_KEY`
   - Paste your API key as the value

2. Reference the secret in your workflow:
   ```yaml
   anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
   ```

**Never do this:**

```yaml
# ❌ WRONG - Exposes your API key
anthropic_api_key: "sk-ant-..."
```

**Always do this:**

```yaml
# ✅ CORRECT - Uses GitHub secrets
anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

This applies to all sensitive values including API keys, access tokens, and credentials.
We also recommend that you always use short-lived tokens when possible

## Setting Up Claude Credentials

1. Go to your repository's Settings
2. Click on "Secrets and variables" → "Actions"
3. Click "New repository secret"
4. For authentication, choose one:
   - API Key: Name: `ANTHROPIC_API_KEY`, Value: Your Anthropic API key (starting with `sk-ant-`)
   - OAuth Token: Name: `CLAUDE_CODE_OAUTH_TOKEN`, Value: Your Claude Code OAuth token (Pro and Max users can generate this by running `claude setup-token` locally)
5. Click "Add secret"

### Best Practices for Authentication

1. ✅ Always use `${{ secrets.ANTHROPIC_API_KEY }}` or `${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}` in workflows
2. ✅ Never commit API keys or tokens to version control
3. ✅ Regularly rotate your API keys and tokens
4. ✅ Use environment secrets for organization-wide access
5. ❌ Never share API keys or tokens in pull requests or issues
6. ❌ Avoid logging workflow variables that might contain keys
