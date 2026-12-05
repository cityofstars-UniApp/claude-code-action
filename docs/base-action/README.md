# Shared execution library

The [root Action](../actions/root-action.md) imports this library directly. The [standalone base Action](../actions/base-action.md) has its own composite YAML and distribution root. See the [backend index](backend/README.md) for provider-specific configuration.

## Execution contract

| Path                                 | Execution and support                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude compatibility                 | Uses the existing Claude SDK integration and legacy output contract.                                                                                                                                                                                                                                                                                      |
| Managed Claude, Codex, and CodeBuddy | The root Action's host supplies a fixed CLI, isolated environment, and workspace, then the shared runner normalizes the JSON stream and lifecycle. Managed Claude uses the Messages gateway. Hosted acceptance has passed for CodeBuddy/Codex Issue runs, Codex native subagent delegation, Claude connectivity, and Codex PR review/mention publication. |
| Backend-neutral SDK candidate        | Production entry points lack the required trusted SDK host context. Registry entries are candidates and reject execution before a model request. Offline fixtures exercise the contract with a test host.                                                                                                                                                 |

The managed host owns the deadline, cancellation, process cleanup, and credentials. A managed Issue task gets a writable snapshot and may publish a task branch through the host. An explicit managed prompt gets a read-only snapshot. A managed PR task gets a read-only, empty workspace and PR context from the host, which alone can publish the response.

On Linux, managed execution requires `/usr/bin/bwrap` and unprivileged user namespaces. The root Action installs Bubblewrap when absent and, on Ubuntu 24.04+, disables the AppArmor user-namespace restriction for the ephemeral hosted runner so the sandbox probe can create its isolated PID, mount, and network environment. If the probe still fails, the run stops before a model request.

## SDK resolution

Each distribution declares all three SDK pins in its own manifest and lockfile. The registry resolves the selected SDK in `<distribution root>/node_modules/<package>` and validates the version and the resolved entry's containment. The package root is selected by the Action entry point. The closed SDK candidate requires a host-internal, version-matched executable and exposes no path override. The managed host installs its own CLI separately. [Registry](../../base-action/src/backends/registry.ts) · [Package version and layout reference](../../base-action/README.md#version-pins-and-runtime-layout)

## Reports

The shared contract normalizes backend events and terminal states. `result_file` describes the outcome, and `events_file` holds the normalized event stream. The compatible Claude path also offers its legacy execution array. Keep runner-local report paths within the job or upload them explicitly when a later job needs the files. Reusable workflow outputs carry scalar values. [Package output reference](../../base-action/README.md#outputs)
