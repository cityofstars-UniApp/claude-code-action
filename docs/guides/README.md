# Guides

- Choose how to run an Issue fix, reusable task, or local worktree. [Usage](usage.md)
- Set GitHub variables and secrets and trace how the workflow passes them to the CLI. [Configuration](configuration.md)
- Check which operations each workflow supports. [Capabilities and limitations](capabilities-and-limitations.md)
- Set up authentication or troubleshoot a run. [Setup](../setup.md) · [FAQ](../faq.md)
- Find direct Claude Action settings and links to examples on `main`. [Claude compatibility reference](#claude-compatibility-reference)

## Claude compatibility reference

For this fork's `@agent` workflows, start with the [repository usage guide](usage.md#repository-workflows) and [configuration checklist](configuration.md#what-to-configure). Selecting Claude for a PR uses the [managed Messages gateway](../base-action/backend/claude.md#managed-claude-messages-gateway), not the direct Action settings below.

### Direct Action calls

A direct [root Action](../actions/root-action.md) call defaults to Claude and uses `@claude` unless `trigger_phrase` is set. Supplying `prompt` selects agent mode. This compatibility path accepts Claude-specific settings, MCP configuration, and CLI arguments through `claude_args` and can expose `structured_output` when supported. GitHub operations use the current job's built-in token.

### Permission mode

On the compatibility path, the Action defaults to `auto` when applicable. It reviews tool calls not covered by explicit rules; it is not a sandbox or a guarantee that a command will run. For a direct call, choose a mode explicitly with `claude_args` and grant only the needed tools. Do not copy direct-call overrides into the managed PR workflow: managed Claude requires `auto` and rejects a detected fallback. See [Security](../security.md#auto-mode-is-a-review-not-a-boundary).

### CI tools

On the Claude compatibility path, `actions: read` lets the built-in job token read workflow runs and job logs through the CI tools. This does not apply to the bundled read-only PR workflow, which passes PR context to the CLI without GitHub credentials or the compatibility CI tools.

### Upstream-style examples on main

The same repository's `main` branch retains the upstream-style guides. Use them as reference, not as instructions for configuring this fork's workflows:

- [Usage and structured output](https://github.com/cityofstars-UniApp/claude-code-action/blob/main/docs/usage.md) and [advanced configuration](https://github.com/cityofstars-UniApp/claude-code-action/blob/main/docs/configuration.md)
- [Cloud providers](https://github.com/cityofstars-UniApp/claude-code-action/blob/main/docs/cloud-providers.md)
- [Custom automations](https://github.com/cityofstars-UniApp/claude-code-action/blob/main/docs/custom-automations.md) and [solutions](https://github.com/cityofstars-UniApp/claude-code-action/blob/main/docs/solutions.md)
- [Experimental features](https://github.com/cityofstars-UniApp/claude-code-action/blob/main/docs/experimental.md) and [v0.x migration](https://github.com/cityofstars-UniApp/claude-code-action/blob/main/docs/migration-guide.md)
