#!/usr/bin/env python3
"""Fail closed on legacy Action paths and unpinned workflow dependencies."""

from __future__ import annotations

import json
import pathlib
import re
import shutil
import subprocess
import sys

ROOT = pathlib.Path.cwd()
WORKFLOWS = ROOT / ".github" / "workflows"
FIREWALL = ROOT / ".github" / "egress-firewall.yaml"
FIREWALL_RUNNER = "ubuntu-24.04-firewall"
SHA = re.compile(r"@[0-9a-f]{40}$")
LEGACY_INPUTS = {
    "_".join(("anthropic", "api", "key")),
    "_".join(("claude", "code", "oauth", "token")),
    "settings",
    "claude_args",
    "plugins",
    "plugin_marketplaces",
    "use_bedrock",
    "use_vertex",
    "use_foundry",
    "output_schema_file",
    "agent_config",
    "working_directory",
    "resume_session",
    "execution_format",
    "capture_native_output",
    "managed_cli",
}
LEGACY_SECRETS = {
    "_".join(("ANTHROPIC", "API", "KEY")),
    "_".join(("CLAUDE", "CODE", "OAUTH", "TOKEN")),
}


def bun() -> str:
    executable = shutil.which("bun")
    if not executable:
        sys.exit("::error::Bun is required for workflow hardening")
    return executable


def parse_yaml(path: pathlib.Path):
    source = path.read_text(encoding="utf-8")
    script = (
        "const fs=require('fs');"
        "process.stdout.write(JSON.stringify(Bun.YAML.parse(fs.readFileSync(0,'utf8'))));"
    )
    result = subprocess.run(
        [bun(), "-e", script],
        input=source,
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        sys.exit(f"::error::{path}: YAML parse failed")
    return json.loads(result.stdout or "null")


def walk(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from walk(child)
    elif isinstance(value, list):
        for child in value:
            yield from walk(child)


def fail(errors: list[str]) -> None:
    for error in errors:
        print(f"::error::{error}")
    if errors:
        raise SystemExit(1)


def main() -> None:
    errors: list[str] = []
    if not FIREWALL.is_file() or not re.search(
        r"(?m)^\s*mode:\s*[\"']?enforce[\"']?\s*$", FIREWALL.read_text(encoding="utf-8")
    ):
        errors.append(".github/egress-firewall.yaml must set mode: enforce")

    for path in sorted(WORKFLOWS.glob("*.yml")) + sorted(WORKFLOWS.glob("*.yaml")):
        source = path.read_text(encoding="utf-8")
        if "./base-action" in source:
            errors.append(f"{path}: standalone ./base-action is forbidden")
        for secret in LEGACY_SECRETS:
            if f"secrets.{secret}" in source:
                errors.append(f"{path}: legacy secret {secret} is forbidden")
        try:
            workflow = parse_yaml(path)
        except SystemExit as error:
            errors.append(str(error))
            continue
        for node in walk(workflow):
            uses = node.get("uses")
            if isinstance(uses, str):
                if uses.startswith("./"):
                    if uses != "./" and not uses.startswith("./.github/workflows/"):
                        errors.append(f"{path}: local Action {uses} is not the root Action or a local reusable workflow")
                elif not SHA.search(uses):
                    errors.append(f"{path}: external Action {uses} is not SHA-pinned")
            with_values = node.get("with")
            if isinstance(with_values, dict):
                for name in LEGACY_INPUTS.intersection(with_values):
                    errors.append(f"{path}: legacy input {name} is forbidden")
            env_values = node.get("env")
            if isinstance(env_values, dict):
                for name in LEGACY_INPUTS.intersection(env_values):
                    errors.append(f"{path}: legacy env {name} is forbidden")

        jobs = workflow.get("jobs", {}) if isinstance(workflow, dict) else {}
        for job_id, job in jobs.items():
            if not isinstance(job, dict):
                continue
            steps = job.get("steps", [])
            calls_agent = any(
                isinstance(step, dict)
                and (
                    step.get("uses") == "./"
                    or "agent_backend" in (step.get("with") or {})
                )
                for step in steps
            )
            if calls_agent and job.get("runs-on") != FIREWALL_RUNNER:
                errors.append(f"{path}: job {job_id} must use {FIREWALL_RUNNER}")

    action = parse_yaml(ROOT / "action.yml")
    inputs = action.get("inputs", {}) if isinstance(action, dict) else {}
    for name in LEGACY_INPUTS.intersection(inputs):
        errors.append(f"action.yml: legacy input {name} is forbidden")
    fail(errors)
    print("workflow hardening passed")


if __name__ == "__main__":
    main()
