# Standalone base Action

[Action metadata](../../base-action/action.yml) · [Complete package input and output reference](../../base-action/README.md#inputs)

Call with `uses: cityofstars-UniApp/claude-code-action/base-action@<reviewed-commit>` or use `./base-action` after checking out the Action sources. Supply a trusted directory and prompt. The composite itself receives no Issue or PR routing contract.

## Inputs and runtime mapping

| Input group                                                                                  | Defaults and behavior                                                                                                                                                                |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prompt` or `prompt_file`                                                                    | Both default to empty. Supply task text or a path to a prompt file. Mapped to `INPUT_PROMPT` and `INPUT_PROMPT_FILE`.                                                                |
| `settings`, `claude_args`, plugins, and provider inputs                                      | Optional Claude compatibility configuration. The composite maps them to `INPUT_*` environment variables. Provider authentication is supplied by the caller.                          |
| `path_to_claude_code_executable`, `path_to_bun_executable`                                   | Empty uses the corresponding installer in the legacy Action.                                                                                                                         |
| `agent_backend`, `install_policy`, `agent_args`, `execution_format`, `capture_native_output` | Default to `claude`, `auto`, `[]`, `auto`, and `false`. Other backend-neutral settings default to empty. The composite maps these to `INPUT_*` for contract preflight and execution. |

The default selects the legacy Claude path. Selecting the backend-neutral contract reaches preflight and is refused without a trusted host. The standalone YAML has no managed Codex/CodeBuddy or gateway switch. See the [shared contract](../base-action/README.md#execution-contract).

## Outputs and side effects

The legacy Action reports `conclusion`, `execution_file`, and, when present, `structured_output` and `session_id`. The metadata also exposes `backend`, `run_status`, `result_file`, `events_file`, and `native_execution_file` for the normalized contract. File outputs name files on the job runner.

The legacy path can install Claude and plugins and execute tools in the working directory. The caller decides checkout, GitHub permissions, and follow-up steps. [Package trust model](../../base-action/README.md#trust-model)
