# Workflow Hardening (`workflow-hardening.yml`)

[Workflow YAML](../../.github/workflows/workflow-hardening.yml) | [Check script](../../.github/scripts/check_workflow_hardening.py) | [Egress allow list](../../.github/egress-firewall.yaml)

## Purpose

Reject workflow changes that weaken the security controls around jobs that invoke an agent backend.

## Trigger and filters

Runs on every pull request and on pushes to `main`. There are no path filters, so workflow, action, policy, or check-script changes are all reviewed.

## Runner and jobs

The single `workflow-hardening` job runs on `ubuntu-latest` with a five-minute timeout. It checks out a SHA-pinned repository and runs `python3 .github/scripts/check_workflow_hardening.py`.

## Permissions and authentication

The workflow grants only `contents: read`. It uses the default checkout token and declares no secrets or OIDC access.

## Process and result

The script follows local actions and reusable workflows, checks agent-calling jobs for the `ubuntu-24.04-firewall` runner and `--permission-mode auto`, and validates that the egress policy is present, non-empty, `mode: enforce`, and free of wildcard hosts. It also checks pinned reusable references, backend-specific inputs, and parser availability. Missing files, unsafe references, or unknown values fail closed. Any reported error makes the job exit nonzero.

## Governance

- **Source of truth:** the linked script and policy; this page is a short reference only.
- **Security boundary:** do not add an exemption or weaken a rule to make a workflow pass.
- **Change review:** update the script, policy, and affected workflows together, then verify the hardening job locally where possible.
