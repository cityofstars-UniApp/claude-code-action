# Guides

- Provision, configure and update Agent workflow callers in owner-controlled repositories. [Agent rollout](agent-rollout.md)
- Choose how to run a read-only Issue/PR reply, reusable task, or local worktree. [Usage](usage.md)
- Set GitHub variables and secrets and trace how the workflow passes them to the managed CLI. [Configuration](configuration.md)
- Review CI-gated automatic review acceptance and hosted diagnostics. [Hosted acceptance: Issue #16](hosted-acceptance-issue-16.md)
- Review the historical Issue #101 hosted evidence, diagnostics, and backend boundaries. Its automatic-review samples predate the opening-marker requirement. [Hosted acceptance: Issue #101](hosted-acceptance-issue-101.md)
- Review the historical pre-v2 hosted records. [Hosted acceptance: multi-reviewer PR review](../history/2026-12-06-pr-review/hosted-acceptance-pr-review-multi.md)
- Check which operations each workflow supports. [Capabilities and limitations](capabilities-and-limitations.md)
- Configure the local toolchain and platform boundaries. [Development environment](development-environment.md)
- Run the production comment/review graphs against deterministic model and GitHub boundaries under Linux Bubblewrap. [Local Fake backend WSL E2E](local-fake-e2e-wsl.md)
- Set up authentication or troubleshoot a run. [Setup](../setup.md) 路 [FAQ](../faq.md)

## Managed backend model

All repository Agent entry points use managed Codex or CodeBuddy. There is no direct provider Action path. Codex uses role model pairs and one loopback gateway per workflow invocation; CodeBuddy remains native and single-model. See the [backend index](../base-action/backend/README.md).
