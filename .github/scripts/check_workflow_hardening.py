#!/usr/bin/env python3
"""Audit Agent workflows and the enforce-mode egress policy.

Follow local composite actions and reusable workflows to the jobs that run the
Agent. Read pinned workflows and their local actions at the exact revision
from local Git objects. Missing or unreadable objects fail the check.
"""

import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
from typing import NamedTuple

FIREWALL_RUNNER = "ubuntu-24.04-firewall"
WORKFLOW_DIR = pathlib.Path(".github/workflows")
EXAMPLE_DIR = pathlib.Path("examples")
POLICY_PATH = pathlib.Path(".github/egress-firewall.yaml")
BACKEND_INPUT = "agent_backend"
FORK_REPOSITORY = "cityofstars-uniapp/claude-code-action"
UPSTREAM_ACTIONS = (
    "anthropics/claude-code-action",
    "anthropics/claude-code-action/base-action",
    "anthropics/claude-code-base-action",
)
FORK_ACTIONS = (
    FORK_REPOSITORY,
    f"{FORK_REPOSITORY}/base-action",
)
WORKFLOW_BACKENDS = ("codex", "codebuddy")
HELP = 'See docs/security.md.'
# A reusable workflow may only be pinned to one exact commit. A branch or tag can
# move, so the content this offline check reads would not be the content that runs.
GIT_COMMIT = re.compile(r"^[0-9a-f]{40}$")
WORKFLOW_SUFFIXES = (".yml", ".yaml")
# Bun parses YAML in this check's fallback from standard input, so the workflow
# file never has to be copied, sent anywhere or parsed by a tool that needs a
# network connection.
BUN_YAML_TO_JSON = """
const fs = require("fs");
const text = fs.readFileSync(0, "utf8");
const value = Bun.YAML.parse(text);
process.stdout.write(JSON.stringify(value === undefined ? null : value));
"""
# Key: "<workflow file name>:<job id>". Value: why that job is exempt from the table's rule.
EXEMPT_FROM_FIREWALL_RUNNER: dict[str, str] = {}
# A parsed local action, keyed by its revision and resolved directory: the same
# directory can differ between the working tree and a pinned commit. Action
# files do not change during one run, so parsing each one once avoids repeated
# YAML work.
_LOCAL_ACTIONS: dict[tuple[str, pathlib.Path], dict | None] = {}


class Source(NamedTuple):
    """A workflow file to audit: a working-tree file, or a blob at a pinned commit."""

    path: pathlib.Path
    revision: str | None
    label: str

    @property
    def key(self) -> tuple[str, str]:
        return (self.revision or "", self.path.as_posix())


class Invocation(NamedTuple):
    """One real Agent call: the step whose arguments run, its inherited env and a label."""

    step: dict
    inherited_env: dict
    label: str


def stop(message: str):
    sys.exit(f"::error::{message}")


def find_bun() -> str | None:
    """The Bun executable on PATH, which can parse YAML without PyYAML or yq."""
    for name in ("bun", "bun.exe"):
        executable = shutil.which(name)
        if executable:
            return executable
    return None


BUN_UNAVAILABLE = object()


def parse_with_bun(text: str, label: str):
    """Parse YAML text through Bun's YAML parser, as JSON.

    BUN_UNAVAILABLE means no Bun executable could be started. A document that
    parses to YAML null still returns None, which is the document's actual value.
    """
    bun = find_bun()
    if bun is None:
        return BUN_UNAVAILABLE
    try:
        result = subprocess.run(
            [bun, "-e", BUN_YAML_TO_JSON],
            input=text,
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
    except FileNotFoundError:
        return BUN_UNAVAILABLE
    except subprocess.CalledProcessError:
        stop(f"Cannot read {label}: Bun could not parse it. Check that the file is valid YAML.")
    try:
        return json.loads(result.stdout)
    except ValueError:
        stop(f"Cannot read {label}: Bun returned output that is not JSON.")


def parse_yaml_text(text: str, label: str):
    """Parse YAML text with PyYAML, or with yq, or with Bun if neither is available.

    The Bun fallback reads only the text it is given; it has no network access.
    """
    try:
        import yaml
    except ImportError:
        try:
            result = subprocess.run(
                ["yq", "-o=json", "."],
                input=text,
                check=True,
                capture_output=True,
                text=True,
            )
        except FileNotFoundError:
            parsed = parse_with_bun(text, label)
            if parsed is BUN_UNAVAILABLE:
                stop(
                    f"Cannot read {label}: Python has no 'yaml' module, no 'yq' command and no "
                    "'bun' command was found. Add a step that runs 'pip install pyyaml', "
                    "or make Bun available on PATH, before this check."
                )
            return parsed
        except subprocess.CalledProcessError:
            stop(f"Cannot read {label}: 'yq' could not parse it. Check that the file is valid YAML.")
        return json.loads(result.stdout)
    try:
        return yaml.safe_load(text)
    except yaml.YAMLError as error:
        stop(f"Cannot read {label}: it is not valid YAML ({error}).")


def load_yaml(path: pathlib.Path):
    """Parse one local YAML file, used for workflows, actions and the policy."""
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        stop(f"Cannot read {path}: {error}.")
    return parse_yaml_text(text, str(path))


def read_git_blob(revision: str, relative: str) -> tuple[str | None, str | None]:
    """The text of relative at revision from this repository's local Git objects, or why not.

    Reads local objects only: it never fetches and never reads the working tree,
    so a pinned revision cannot be replaced by a different checked-out file.
    """
    git = shutil.which("git")
    if git is None:
        return None, "no 'git' command was found, so the pinned commit cannot be read"
    # A partial clone would otherwise fetch a missing object from its promisor
    # remote. This check stays offline, so a lazy fetch is refused and the
    # missing object fails closed.
    environment = {**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_TERMINAL_PROMPT": "0"}
    try:
        result = subprocess.run(
            [git, "show", f"{revision}:{relative}"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=environment,
        )
    except FileNotFoundError:
        return None, "no 'git' command was found, so the pinned commit cannot be read"
    if result.returncode != 0:
        return None, (
            f"the pinned commit {revision} has no {relative} in this repository's local Git "
            "objects. Fetch that commit before this check; the working tree is never used as a "
            "stand-in for a pinned revision"
        )
    return result.stdout, None


def working_tree_source(path: pathlib.Path) -> Source:
    """The source for a file this check reads from the working tree."""
    return Source(path.resolve(), None, workflow_label(path))


def blob_source(relative: str, revision: str) -> Source:
    """The source for a file this check reads from the local Git object at revision."""
    return Source(pathlib.Path(relative), revision, f"{relative}@{revision}")


def load_source(source: Source):
    """The parsed workflow a source names, and why it cannot be read, if it cannot."""
    if source.revision is None:
        return load_yaml(source.path), None
    text, problem = read_git_blob(source.revision, source.path.as_posix())
    if problem is not None:
        return None, problem
    return parse_yaml_text(text, source.label), None


def mapping(value) -> dict:
    """The value when it is a mapping, so malformed YAML is skipped instead of crashing."""
    return value if isinstance(value, dict) else {}


def action_path(uses: str) -> str:
    """The repository/path part of a 'uses' value, without its '@ref'."""
    return uses.split("@", 1)[0].strip().rstrip("/").lower()


def is_unsupported_upstream_action(uses: str) -> bool:
    return action_path(uses) in UPSTREAM_ACTIONS


def is_fork_action(uses: str) -> bool:
    return action_path(uses) in FORK_ACTIONS


def contains_marker(node) -> bool:
    """Whether any key or string under node contains BACKEND_INPUT, ignoring case."""
    if isinstance(node, dict):
        return any(contains_marker(k) or contains_marker(v) for k, v in node.items())
    if isinstance(node, list):
        return any(contains_marker(item) for item in node)
    return isinstance(node, str) and BACKEND_INPUT in node.lower()


def local_action_dir(uses: str) -> tuple[pathlib.Path | None, str | None]:
    """The resolved directory of a local action reference, or why it cannot be used.

    (None, None) means uses is not a local reference. A path outside the
    repository is a problem, so a local action cannot point this offline check at
    a file it may not read.
    """
    if not uses.startswith(("./", "$/")):
        return None, None
    root = pathlib.Path.cwd().resolve()
    if uses.startswith("$/") and "@" in uses:
        return None, f"self-repository action '{uses}' must use the running commit"
    try:
        action_dir = (root / uses[2:]).resolve()
        action_dir.relative_to(root)
    except (OSError, ValueError):
        return None, (
            f"uses local action '{uses}', whose path leaves the repository. Keep local actions "
            "inside the repository so this check can read them"
        )
    return action_dir, None


def load_local_action(action_dir: pathlib.Path, revision: str | None) -> dict | None:
    """The parsed action file in action_dir, or None when it has none.

    When revision is set the action file is read from that commit in this
    repository's local Git objects, the same commit as the workflow that uses
    it, so a pinned call is never audited against the working tree. A missing
    action file, in either case, returns None and the caller fails closed.
    """
    cache_key = (revision or "", action_dir)
    if cache_key in _LOCAL_ACTIONS:
        return _LOCAL_ACTIONS[cache_key]
    action = None
    root = pathlib.Path.cwd().resolve()
    try:
        relative_dir = action_dir.relative_to(root).as_posix()
    except ValueError:
        _LOCAL_ACTIONS[cache_key] = None
        return None
    prefix = "" if relative_dir == "." else f"{relative_dir}/"
    for name in ("action.yml", "action.yaml"):
        if revision is None:
            action_file = action_dir / name
            if not action_file.is_file():
                continue
            loaded = load_yaml(action_file)
        else:
            relative = f"{prefix}{name}"
            text, problem = read_git_blob(revision, relative)
            if problem is not None:
                continue
            loaded = parse_yaml_text(text, f"{relative}@{revision}")
        action = loaded if isinstance(loaded, dict) else {}
        break
    _LOCAL_ACTIONS[cache_key] = action
    return action


def steps_of(job: dict) -> list[dict]:
    return [step for step in job.get("steps") or [] if isinstance(step, dict)]


def step_display(step: dict, index: int) -> str:
    """How a step is named in a message: its 'name' when it has one, else its position."""
    return f"step '{step['name']}'" if "name" in step else f"step {index}"


def analyze_step(
    step: dict,
    inherited_env: dict,
    stack: frozenset[pathlib.Path],
    label: str,
    revision: str | None,
) -> tuple[list[Invocation], list[tuple[str, str]], bool]:
    """The real Agent calls one job step makes, and what cannot be audited.

    A local composite action is followed into its `runs.steps`, so an Agent
    action hidden behind a wrapper is checked at the step that runs it. The
    returned boolean records whether the step's actions mention the backend
    marker, even when no Agent action runs directly. revision is the commit a
    pinned workflow was read from, so its local actions are read from that same
    commit; a working-tree workflow passes None.
    """
    uses = str(step.get("uses", ""))
    if is_unsupported_upstream_action(uses):
        problem = f"uses unsupported upstream Anthropic Action '{action_path(uses)}'"
        return [], [(label, problem)], False
    if is_fork_action(uses):
        return [Invocation(step, mapping(inherited_env), label)], [], False
    action_dir, problem = local_action_dir(uses)
    if problem:
        return [], [(label, problem)], False
    if action_dir is None:
        return [], [], False
    if action_dir in stack:
        return (
            [],
            [
                (
                    label,
                    f"local action '{uses}' reaches itself through local actions. Break the "
                    "cycle so this check can audit a finite set of steps",
                )
            ],
            False,
        )
    action = load_local_action(action_dir, revision)
    location = (
        "in the working tree"
        if revision is None
        else f"at the pinned revision {revision}"
    )
    if action is None:
        return (
            [],
            [
                (
                    label,
                    f"uses local action '{uses}', but no action.yml or action.yaml exists "
                    f"{location}, so this check cannot audit what it runs. Add the action "
                    "file so it can be reviewed",
                )
            ],
            False,
        )
    runs = mapping(action.get("runs"))
    using = str(runs.get("using", "")).strip().lower()
    if not using:
        # An empty or non-mapping action file, and a mapping with no 'runs.using',
        # would otherwise be skipped, so a step could hide what it runs.
        return (
            [],
            [
                (
                    label,
                    f"uses local action '{uses}', but its action file {location} has no "
                    "'runs.using', so this check cannot audit what it runs. Add "
                    "'runs: using: composite' with its steps so it can be reviewed",
                )
            ],
            False,
        )
    mentions = contains_marker(action)
    invocations = []
    problems = []
    if using == "composite":
        inner_env = {**mapping(inherited_env), **mapping(step.get("env"))}
        for index, inner_step in enumerate(steps_of(runs), start=1):
            inner_label = f"{label}, {step_display(inner_step, index)} of local action '{uses}'"
            inner_invocations, inner_problems, inner_mentions = analyze_step(
                inner_step, inner_env, stack | {action_dir}, inner_label, revision
            )
            invocations.extend(inner_invocations)
            problems.extend(inner_problems)
            mentions = mentions or inner_mentions
    if invocations or problems:
        return invocations, problems, mentions
    if BACKEND_INPUT in mapping(action.get("inputs")):
        return [Invocation(step, mapping(inherited_env), label)], [], mentions
    return [], [], mentions


def analyze_job(
    job: dict, inherited_env: dict, revision: str | None
) -> tuple[list[Invocation], list[tuple[str, str]], bool]:
    """The real Agent calls a job makes, what cannot be audited, and whether it mentions the marker.

    revision is the commit a pinned workflow was read from, so its local actions
    are read from the same commit; a working-tree workflow passes None.
    """
    invocations = []
    problems = []
    mentions = contains_marker(job)
    for index, step in enumerate(steps_of(job), start=1):
        step_invocations, step_problems, step_mentions = analyze_step(
            step, inherited_env, frozenset(), step_display(step, index), revision
        )
        invocations.extend(step_invocations)
        problems.extend(step_problems)
        mentions = mentions or step_mentions
    return invocations, problems, mentions


def check_job(
    file_name: str,
    job_id: str,
    where: str,
    job: dict,
    invocations: list[Invocation],
    problems: list[tuple[str, str]],
) -> list[str]:
    key = f"{file_name}:{job_id}"
    errors = []
    runs_on = job.get("runs-on")
    if isinstance(runs_on, list) and len(runs_on) == 1:
        runs_on = runs_on[0]
    if key in EXEMPT_FROM_FIREWALL_RUNNER:
        print(
            f"The egress-firewall runner is not required for job '{job_id}' in {file_name}. "
            f"Reason: {EXEMPT_FROM_FIREWALL_RUNNER[key]}."
        )
    elif runs_on != FIREWALL_RUNNER:
        if "runs-on" not in job:
            has = "no 'runs-on'"
        elif isinstance(job["runs-on"], str):
            has = f"'runs-on: {job['runs-on']}'"
        else:
            has = "a 'runs-on' list or group"
        errors.append(
            f"{where} runs Agent, so it must have 'runs-on: {FIREWALL_RUNNER}'. "
            f"It has {has}. {HELP}"
        )
    for label, problem in problems:
        errors.append(f"{where}, {label}: {problem}. {HELP}")
    for invocation in invocations:
        inputs = mapping(invocation.step.get("with"))
        backends = [value for name, value in inputs.items() if str(name).lower() == BACKEND_INPUT]
        label = f"{where}, {invocation.label}"
        if len(backends) != 1 or backends[0] not in WORKFLOW_BACKENDS:
            errors.append(
                f"{label}: set one literal 'agent_backend' to codex or codebuddy. {HELP}"
            )
            continue

        backend = backends[0]
        other = "codebuddy" if backend == "codex" else "codex"
        env = {**invocation.inherited_env, **mapping(invocation.step.get("env"))}
        for section, values in (("with", inputs), ("env", env)):
            for name in values:
                normalized = str(name).lower()
                if section == "env":
                    normalized = normalized.removeprefix("input_")
                belongs_to_other = normalized.startswith(f"{other}_")
                if other == "codebuddy" and normalized == "model":
                    belongs_to_other = section == "with" or str(name).upper() == "INPUT_MODEL"
                if belongs_to_other:
                    errors.append(
                        f"{label}: '{section}.{name}' configures {other} "
                        f"and must not be passed to {backend}. {HELP}"
                    )
    return errors


def workflow_label(path: pathlib.Path) -> str:
    """A repository-relative label for a workflow file, for error messages."""
    try:
        return path.resolve().relative_to(pathlib.Path.cwd().resolve()).as_posix()
    except (OSError, ValueError):
        return str(path)


def resolve_reusable_workflow(
    uses: str, revision: str | None
) -> tuple[Source | None, str | None]:
    """The source a job-level reusable workflow call means, or why it cannot be read.

    A local call is read at the same revision as its caller, so a pinned call
    chain is audited at the commits it names rather than the working tree. The
    fork's reference is read from this repository's local Git objects at the
    exact 40-character commit it pins; a branch, tag or missing object fails
    closed. Any other remote reference is unknown, so it fails closed too.
    """
    reference = uses.strip()
    path_part, separator, ref = reference.rpartition("@")
    if not separator:
        path_part, ref = reference, None
    root = pathlib.Path.cwd().resolve()
    workflow_root = (root / WORKFLOW_DIR).resolve()
    if path_part.startswith(("./", "$/")):
        if ref is not None:
            return None, f"calls local workflow '{reference}' with a ref instead of the running commit"
        relative = path_part[2:]
        target = (root / relative).resolve()
        try:
            target.relative_to(workflow_root)
        except (OSError, ValueError):
            return None, (
                f"calls reusable workflow '{reference}', whose path leaves .github/workflows. "
                "Keep the called workflow inside .github/workflows"
            )
        if target.suffix.lower() not in WORKFLOW_SUFFIXES:
            return None, (
                f"calls reusable workflow '{reference}', which is not a .yml or .yaml file. "
                "Point it at a workflow file inside .github/workflows"
            )
        if revision is None:
            if not target.is_file():
                return None, (
                    f"calls reusable workflow '{reference}', but that file is missing from "
                    ".github/workflows, so its jobs cannot be audited"
                )
            return working_tree_source(target), None
        return blob_source(target.relative_to(root).as_posix(), revision), None
    lowered = path_part.lower()
    prefix = f"{FORK_REPOSITORY}/"
    if not lowered.startswith(prefix):
        return None, (
            f"calls reusable workflow '{reference}', which this offline check cannot read. "
            "Call ./.github/workflows/<file> or the fork's "
            "cityofstars-UniApp/claude-code-action/.github/workflows/<file>@<commit> so the "
            "jobs that actually run can be audited"
        )
    relative = path_part[len(prefix) :]
    target = (root / relative).resolve()
    try:
        target.relative_to(workflow_root)
    except (OSError, ValueError):
        return None, (
            f"calls reusable workflow '{reference}', whose path leaves .github/workflows. "
            "Keep the called workflow inside .github/workflows"
        )
    if target.suffix.lower() not in WORKFLOW_SUFFIXES:
        return None, (
            f"calls reusable workflow '{reference}', which is not a .yml or .yaml file. "
            "Point it at a workflow file inside .github/workflows"
        )
    if ref is None:
        return None, (
            f"calls reusable workflow '{reference}', which does not pin a commit. Add "
            "'@<40-character commit SHA>' so the exact workflow revision can be audited"
        )
    pinned = ref.strip().lower()
    if not GIT_COMMIT.match(pinned):
        return None, (
            f"calls reusable workflow '{reference}', whose ref '{ref}' is not a 40-character "
            "commit SHA. Pin the exact commit; a branch or tag can move between runs, so this "
            "check cannot audit it"
        )
    return blob_source(target.relative_to(root).as_posix(), pinned), None


def check_reusable_caller(where: str, job: dict) -> list[str]:
    """A reusable-workflow job must not choose a runner: the called jobs do."""
    if "runs-on" not in job:
        return []
    return [
        f"{where} calls a reusable workflow, so it must not set 'runs-on'. "
        f"The called workflow's own jobs choose their runner; remove 'runs-on' from this job. {HELP}"
    ]


def check_dispatch_backends(where: str, workflow: dict) -> list[str]:
    # PyYAML's YAML 1.1 loader parses the unquoted workflow key 'on' as True.
    triggers = mapping(workflow.get("on", workflow.get(True)))
    dispatch = mapping(triggers.get("workflow_dispatch"))
    inputs = mapping(dispatch.get("inputs"))
    errors = []
    for name in ("agent_backend", "backend"):
        if name not in inputs:
            continue
        declaration = mapping(inputs[name])
        options = declaration.get("options")
        if (
            declaration.get("type") != "choice"
            or not isinstance(options, list)
            or not options
            or any(option not in WORKFLOW_BACKENDS for option in options)
            or ("default" in declaration and declaration["default"] not in options)
        ):
            errors.append(
                f"{where}: workflow_dispatch input '{name}' must offer literal codex "
                f"or codebuddy choices with a default from those choices. {HELP}"
            )
    return errors


def check_workflow(
    source: Source,
    workflow,
    stack: list[tuple[str, str]],
    visited: set[tuple[str, str]],
    checked: set[tuple[tuple[str, str], str]],
    errors: list[str],
) -> None:
    """Check the jobs that run, recursively following reusable-workflow calls."""
    if source.key in stack:
        errors.append(
            f"{source.label} is reachable from itself through reusable workflows. "
            "Break the cycle so this check can audit a finite set of jobs."
        )
        return
    if source.key in visited:
        return
    visited.add(source.key)
    next_stack = [*stack, source.key]
    workflow_mapping = mapping(workflow)
    errors.extend(check_dispatch_backends(source.label, workflow_mapping))
    workflow_env = mapping(workflow_mapping.get("env"))
    jobs = mapping(workflow_mapping.get("jobs"))
    for job_id, job in jobs.items():
        if not isinstance(job, dict):
            continue
        job_name = str(job_id)
        where = f"{source.label}: job '{job_name}'"
        if "uses" in job:
            errors.extend(check_reusable_caller(where, job))
            target, problem = resolve_reusable_workflow(str(job.get("uses", "")), source.revision)
            if problem:
                errors.append(f"{where} {problem}. {HELP}")
                continue
            if target.key in next_stack:
                errors.append(
                    f"{where} calls {target.label}, which is already being checked. "
                    "Break the reusable-workflow cycle so this check can finish."
                )
                continue
            if target.key in visited:
                continue
            child, load_problem = load_source(target)
            if load_problem is not None:
                errors.append(
                    f"{where} calls {target.label}, which cannot be read: {load_problem}. {HELP}"
                )
                continue
            if not isinstance(child, dict):
                errors.append(
                    f"{target.label} is empty or not a workflow mapping, so the jobs "
                    f"called by {where} cannot be audited."
                )
                continue
            check_workflow(target, child, next_stack, visited, checked, errors)
            continue
        inherited_env = {**workflow_env, **mapping(job.get("env"))}
        invocations, problems, mentions = analyze_job(job, inherited_env, source.revision)
        if not (mentions or invocations or problems):
            continue
        check_key = (source.key, job_name)
        if check_key in checked:
            continue
        checked.add(check_key)
        errors.extend(
            check_job(
                source.path.name,
                job_name,
                where,
                job,
                invocations,
                problems,
            )
        )


def check_policy() -> list[str]:
    if not POLICY_PATH.is_file():
        return [
            f"{POLICY_PATH.as_posix()} is missing. Jobs on the egress-firewall runner need it "
            f"to limit outbound network access. {HELP}"
        ]
    policy = load_yaml(POLICY_PATH)
    if not isinstance(policy, dict):
        return [
            f"{POLICY_PATH} is empty or is not a set of 'name: value' lines. It needs 'mode: enforce' "
            f"and an 'allow:' list of hosts. {HELP}"
        ]
    errors = []
    if "mode" not in policy:
        errors.append(f"{POLICY_PATH}: 'mode' is missing. Add 'mode: enforce'. {HELP}")
    elif policy["mode"] != "enforce":
        errors.append(
            f"{POLICY_PATH}: 'mode' is '{policy['mode']}'. It must be 'enforce'. {HELP}"
        )
    allow = policy.get("allow")
    if not isinstance(allow, list) or not allow:
        errors.append(
            f"{POLICY_PATH}: the 'allow' list is missing or empty. List under 'allow:' "
            f"each host the jobs need. {HELP}"
        )
    else:
        for host in allow:
            if "*" in str(host):
                errors.append(
                    f"{POLICY_PATH}: the 'allow' entry '{host}' contains '*'. "
                    f"Name each host in full. {HELP}"
                )
    return errors


def main() -> int:
    if not WORKFLOW_DIR.is_dir():
        stop(f"{WORKFLOW_DIR} not found. Run this check from the repository root.")
    errors: list[str] = []
    checked: set[tuple[tuple[str, str], str]] = set()
    visited: set[tuple[str, str]] = set()
    sources = {
        path
        for directory in (WORKFLOW_DIR, EXAMPLE_DIR, EXAMPLE_DIR / "flows")
        for suffix in WORKFLOW_SUFFIXES
        for path in directory.glob(f"*{suffix}")
    }
    for path in sorted(sources):
        try:
            source = working_tree_source(path)
        except OSError:
            errors.append(
                f"{workflow_label(path)} cannot be resolved, so its jobs cannot be audited."
            )
            continue
        workflow = load_yaml(source.path)
        if not isinstance(workflow, dict):
            errors.append(
                f"{source.label} is empty or not a workflow mapping, so its jobs cannot be audited."
            )
            continue
        check_workflow(source, workflow, [], visited, checked, errors)
    if checked:
        errors.extend(check_policy())
    for error in errors:
        print(f"::error::{error}")
    if errors:
        return 1
    if not checked:
        print("OK: no workflow job runs Agent, so there was nothing to check.")
    else:
        print(f"OK: checked {len(checked)} job(s) that run Agent and found no problems.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
