# Security

## Managed-only boundary

All Agent entry points use the root Action's managed runner. The model process receives a fixed CLI, an isolated workspace, a minimal environment, and only the selected role credential or a per-run loopback gateway token. The job's built-in `GITHUB_TOKEN` is used by the host for GitHub operations and is not passed to the model process.

## Access control

- Agent jobs are restricted to GitHub actor ID `147187107` (`Cityofstarso-O`). The triggering actor must also match the initial owner actor, so another collaborator cannot rerun an owner-started workflow. The job-level gate is evaluated before runner allocation.
- Other users, other collaborators, bots, and GitHub Apps stop before checkout, secret access, CLI installation, diagnostics publication, or model execution.
- An owner-triggered comment on a fork PR may start the read-only `fork-check` preflight on `ubuntu-latest`. It has only `pull-requests: read`, never checks out code, and cannot access model credentials. Sensitive Agent jobs stop after fork detection.
- The ordinary Issue-comment `issue-comment` job has only `contents: read` and `issues: write`. Checkout and the read-only head snapshot use the former; publishing the host-validated Issue reply uses the latter. It has no repository or pull-request write access and no Actions-data access.
- The Issue implementation workflows require a read-only authorization job, an explicit plan comment, and a versioned opt-in policy. The draft PR job alone receives `pull-requests: write` and `actions: read` to recover a saved PR description.
- The root Action independently checks the actor ID and triggering-actor consistency as its first step, before Bun installation, Bubblewrap setup, dependency installation, or model credential exposure.
- The root Action also rechecks event, actor, fork, subscription, and repository permission state before running a backend.
- `allowed_non_write_users` is rejected with the built-in job token.
- `allowed_bots` is not part of the managed public interface.
- This public repository keeps pull requests enabled but uses `collaborators_only` PR creation. `Cityofstarso-O` is currently the only collaborator. Public repositories can still be forked, and GitHub can record a matching workflow event, but the owner-only job gate prevents sensitive work or publication.

## Credentials

Model credentials are repository secrets:

- `CODEX_MAIN_API_KEY`, `CODEX_SUBAGENT_API_KEY`
- `CODEBUDDY_API_KEY`

Full diagnostics are sensitive. The existing seven-day artifact upload includes actual prompts, Agent output, reasoning emitted by the backend, repository and tool content, Result MCP data and raw CLI errors. Only Host GitHub credentials and their authentication forms are masked. Other secrets echoed in the session can be visible to artifact readers. Keep the default `summary` mode unless this exposure is acceptable.

The host retains upstream Codex keys and passes a run-scoped loopback token to the managed CLI. Every execution uses a distinct path for diagnostics and cleanup. The bearer token authorizes the run. Gateway diagnostics record routing, timing, status, and outcome metadata and exclude prompts, headers, credentials, and request or response content.

## Execution isolation

- External repositories use the [pinned caller template](workflows/shared-agent-flows.md). The caller grants permissions and passes settings for each flow. The shared workflow resolves its Action and helpers at its own revision. The Host reads the caller's committed firewall policy using its own runtime configuration.
- Agent jobs run on `ubuntu-24.04-firewall` with `.github/egress-firewall.yaml` in `mode: enforce`.
- Managed execution requires Linux x64, Bubblewrap, and the fixed CLI package pin.
- Automatic PR review accepts a successful completion from the designated PR CI (default `CI All`) for the initial opening only. GitHub's run-scoped job record must prove that the owner opened that PR at the tested head. The resolver uses read-only Actions access to check the marker and verifies the workflow name and path, owner, open same-repository PR, and live head SHA. The designated CI and its zero-permission marker job are trusted repository code for direct and reusable calls. Completions without the marker and failed, cancelled, ambiguous, fork, closed, or stale-head completions stop before model execution.
- Current declarative `comment` and `pr-review` flows use read-only workspaces: `comment` mounts head only, while `pr-review` mounts head and diff. Executable project configuration is removed from the snapshots, while trusted project memory files remain readable and are loaded normally by the selected backend.
- The Issue implementation Agent gets an isolated writable Git checkout at the frozen base. Codex uses `workspace-write` with shell network access disabled, and the Host grants the checkout's `.git` as an additional writable root for staging and committing on both launch and resume. Bubblewrap enforces the Host's mounts, including read-only Context and Result MCP IPC. The Host imports commit objects into separate Git storage and validates them using Host-owned Git configuration before publication.
- Project memory is trusted for the current deployment model: this repository is solo-maintained, managed Agent jobs are owner-triggered, and fork PRs are blocked before sensitive execution. Memory gives agents fast project context; executable configuration remains untrusted and isolated. Revisit this trust decision before enabling untrusted multi-contributor execution.
- The host owns timeout, cancellation, process-tree termination, cleanup, and normalized artifacts.
- The internal workspace tools server is used by current Codex flows and by the legacy repository-context mode for all backends. It is host-owned and fixed. A host-owned launcher starts the MCP server as a new process with a minimal replacement environment instead of forwarding the backend CLI's environment. Both Bun stages use `--no-env-file` and host-owned `--config`/`--tsconfig-override` files so workspace configuration cannot run preload code. Repository Git fetch also receives only runtime, proxy, CA, and per-run authorization variables instead of the complete host environment. The server exposes only logical `Read`, `Glob`, and `Grep` tools over absolute paths confined to `/agent/workspace`, `/agent/base`, and `/agent/review`; it receives no GitHub or model credentials and rejects path, symlink, binary, and budget violations. Codex `Grep` invokes the validated `codex-path/rg` binary bundled with the pinned Codex package, using constructed argv without a shell or system PATH lookup. User glob filters cannot re-include `.git` or `.agent-ipc`; `head_limit: 0` disables user pagination only, while host caps still bound the response.
- User-provided MCP configuration, output schemas, session resume, custom working directories, and arbitrary CLI arguments are not accepted by the managed interface. The workspace tools server is not a user-configurable MCP surface and remains separate from the result MCP. A current flow may use its own verified session for at most one Result MCP resume turn; this is host-controlled and distinct from user-provided resume configuration.
- Managed result publication is selected from a closed output/publisher registration, not from `flowId`. The compiled plan contains only serializable IDs, strict capabilities, and descriptor metadata; runtime re-reads the registration, rejects capability widening or descriptor mismatch, verifies the finalized contract ID, and requires the host-owned Result MCP before starting the model.

## PR publication

Current declarative PR analysis never checks out a writable branch. The `comment` flow exposes only a read-only head snapshot. The `pr-review` flow captures a read-only head and diff, runs the v2 multi-node graph, and publishes only a validated `COMMENT` review. `managed_pr` and `managed_pr_context` have been removed, so no caller-controlled legacy context selector can alter the routed scope.

PR review publication requires a Host-owned cross-process contract: the reviewed workflow must set job-level `concurrency.group` from repository, PR, trigger event, trigger identity, and the opened-PR head (or comment identity) with `cancel-in-progress: false`, and pass the same derived value as `publication_concurrency_key`. The publisher compares that host marker with the live review identity and fails closed when the key is absent, invalid, or mismatched. The Action cannot introspect GitHub's concurrency configuration; the reviewed workflow plus this marker are the explicit trust boundary.

Current declarative flows provide read-only snapshots and disable shell, writes, apply-patch, network-capable tools, web search, tests, builds, installs, and Git mutations unless a flow explicitly declares the corresponding capability. The CLI transport remains limited to the shared loopback gateway for Codex or the configured model endpoint for CodeBuddy by the egress policy. Current Codex flows use the fixed workspace MCP and required Result MCP; current CodeBuddy flows use native `Glob`/`Read`/`Grep` plus the required Result MCP and do not configure the workspace MCP. Workspace MCP `Read` accepts UTF-8 text only and exposes `file_path`, `offset`, `limit`, and `allow_large`; PDF, image, and notebook support is tracked by Issue #71. Current flows keep Codex `features.shell_tool` and `features.unified_exec` false. A flow that declares `write` uses the independent native `apply_patch` tool and does not thereby gain shell access. Tool calls are bounded and counted; snapshot, diff, read, search, and file-size budget violations fail closed.

Legacy final-text paths validate JSON through the shared Result contract; managed flows validate typed Result MCP items while the draft is open and again at finalization. Repository-relative paths and, where applicable, right-side anchors are checked against the captured diff, then the repository, base, head, and open state are rechecked before publication. The model cannot approve, request changes, merge, commit, or push. Stale, invalid, cancelled, or timed-out results are not published.

## Diagnostics

Diagnostics are bounded and redacted. The default `summary` mode records commands and output tails. `full` additionally retains credential-filtered native JSONL. The legacy repository-context mode writes a separate `repository-context.json` with SHAs, snapshot and diff sizes, tool names and counters, truncation, and errors; repository contents and diff bodies are excluded. Secrets, GitHub tokens, and Authorization headers are replaced before persistence. Artifact retention is seven days in repository workflows.
