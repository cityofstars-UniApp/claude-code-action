#!/usr/bin/env python3
"""Fail if a workflow job that calls Claude, or .github/egress-firewall.yaml, breaks a rule in CLAUDE.md,
"Security hardening for GitHub Actions". Run from the repository root. A job calls Claude when it runs the
Claude Code action, the fork's action, a local action that accepts Claude arguments, or when it or a local
action it uses mentions ANTHROPIC_FEDERATION_RULE_ID. A local composite action is followed into its
`runs.steps`, so a Claude action hidden behind a wrapper is checked where it really runs. A job that calls a
reusable workflow is followed into that workflow, so the jobs that actually run are checked instead of the
caller's job. The fork's reusable workflow is read from the exact commit it pins in this repository's local
Git objects; it is never read from the working tree, and a branch, tag or missing object fails closed. A local
action that a pinned workflow uses is read from that same commit, and a missing local action file, or one whose
'runs.using' cannot be read, fails closed instead of being skipped. A settings file that a pinned Claude step
names is read from that same commit too, so a historical step is audited against the settings it ran with
instead of the working tree.
"""

import json
import os
import pathlib
import re
import shlex
import shutil
import subprocess
import sys
from typing import NamedTuple

FIREWALL_RUNNER = "ubuntu-24.04-firewall"
WORKFLOW_DIR = pathlib.Path(".github/workflows")
POLICY_PATH = pathlib.Path(".github/egress-firewall.yaml")
SIGN_IN_MARKER = "anthropic_federation_rule_id"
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
# Inputs that configure Claude Code specifically. A literal codex/codebuddy step
# must not receive them, or the other backend would inherit Claude's arguments,
# settings or credentials.
CLAUDE_ONLY_INPUTS = frozenset(
    {
        "anthropic_api_key",
        "anthropic_federation_rule_id",
        "anthropic_oidc_audience",
        "anthropic_organization_id",
        "anthropic_service_account_id",
        "anthropic_workspace_id",
        "claude_args",
        "claude_code_oauth_token",
        "path_to_claude_code_executable",
        "plugin_marketplaces",
        "plugins",
        "settings",
        "use_bedrock",
        "use_foundry",
        "use_vertex",
    }
)
CLAUDE_ONLY_ENV_PREFIXES = ("ANTHROPIC_", "CLAUDE_")
CLAUDE_BACKENDS = ("claude", "cc")
OTHER_BACKENDS = ("codex", "codebuddy")
HELP = 'See CLAUDE.md, "Security hardening for GitHub Actions".'
# A reusable workflow may only be pinned to one exact commit. A branch or tag can
# move, so the content this offline check reads would not be the content that runs.
GIT_COMMIT = re.compile(r"^[0-9a-f]{40}$")
WORKFLOW_SUFFIXES = (".yml", ".yaml")
# A '${{ ... }}' expression is resolved at run time, so its value cannot be proven
# from the checked file.
EXPRESSION = re.compile(r"\$\{\{.*?\}\}", re.DOTALL)
# Bun parses YAML in this check's fallback from standard input, so the workflow
# file never has to be copied, sent anywhere or parsed by a tool that needs a
# network connection.
BUN_YAML_TO_JSON = """
const fs = require("fs");
const text = fs.readFileSync(0, "utf8");
const value = Bun.YAML.parse(text);
process.stdout.write(JSON.stringify(value === undefined ? null : value));
"""
# Claude Code runs auto mode only on claude-opus-4-6 and newer models. On an older model it
# falls back to its default permission mode, with no safety review.
AUTO_MODE_MIN_VERSION = (4, 6)
# The version in a model name: claude-opus-4-6, claude-sonnet-4-5-20250929, claude-3-5-sonnet-latest.
MODEL_VERSION = re.compile(
    r"claude-(?:(?:opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?"
    r"|(\d+)(?:-(\d{1,2}))?-(?:opus|sonnet|haiku))(?![\d.])"
)

# Key: "<workflow file name>:<job id>". Value: why that job is exempt from the table's rule.
EXEMPT_FROM_FIREWALL_RUNNER: dict[str, str] = {}
EXEMPT_FROM_AUTO_MODE: dict[str, str] = {}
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
    """One real Claude call: the step whose arguments run, its inherited env and a label."""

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


def is_upstream_claude_action(uses: str) -> bool:
    return action_path(uses) in UPSTREAM_ACTIONS


def is_fork_claude_action(uses: str) -> bool:
    return action_path(uses) in FORK_ACTIONS


def contains_marker(node) -> bool:
    """Whether any key or string under node contains SIGN_IN_MARKER, ignoring case."""
    if isinstance(node, dict):
        return any(contains_marker(k) or contains_marker(v) for k, v in node.items())
    if isinstance(node, list):
        return any(contains_marker(item) for item in node)
    return isinstance(node, str) and SIGN_IN_MARKER in node.lower()


def local_action_dir(uses: str) -> tuple[pathlib.Path | None, str | None]:
    """The resolved directory of a local action reference, or why it cannot be used.

    (None, None) means uses is not a local reference. A path outside the
    repository is a problem, so a local action cannot point this offline check at
    a file it may not read.
    """
    if not uses.startswith("./"):
        return None, None
    root = pathlib.Path.cwd().resolve()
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
    """The real Claude calls one job step makes, and what cannot be audited.

    A local composite action is followed into its `runs.steps`, so a Claude
    action hidden behind a wrapper is checked at the step that runs it. The
    returned boolean records whether the step's actions mention the sign-in
    marker, even when no Claude action runs directly. revision is the commit a
    pinned workflow was read from, so its local actions are read from that same
    commit; a working-tree workflow passes None.
    """
    uses = str(step.get("uses", ""))
    if is_upstream_claude_action(uses) or is_fork_claude_action(uses):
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
    if "claude_args" in mapping(action.get("inputs")):
        return [Invocation(step, mapping(inherited_env), label)], [], mentions
    return [], [], mentions


def analyze_job(
    job: dict, inherited_env: dict, revision: str | None
) -> tuple[list[Invocation], list[tuple[str, str]], bool]:
    """The real Claude calls a job makes, what cannot be audited, and whether it mentions the marker.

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


def step_backend(step: dict) -> tuple[str | None, str | None]:
    """The literal backend a Claude action step runs, or why it cannot be audited.

    A step without 'agent_backend' keeps the action's legacy Claude contract. A
    dynamic or unknown value is refused: treating it as exempt would let one
    step hide whichever arguments it passes to the selected backend.
    """
    inputs = mapping(step.get("with"))
    backend_input = next(
        (value for name, value in inputs.items() if str(name).lower() == "agent_backend"),
        None,
    )
    if backend_input is None:
        return "claude", None
    value = str(backend_input).strip()
    if value == "":
        return "claude", None
    lowered = value.lower()
    if lowered in CLAUDE_BACKENDS:
        return "claude", None
    if lowered in OTHER_BACKENDS:
        return lowered, None
    return None, (
        f"'agent_backend' is '{value}', which this check cannot audit when it is dynamic or "
        "unknown. Use one separate step for each backend with a literal 'agent_backend' "
        "('claude', 'codex' or 'codebuddy'), so each step's arguments can be reviewed"
    )


def dynamic_arguments_problem(step: dict) -> str | None:
    """Why the step's Claude arguments cannot be audited statically, or None.

    A forwarded '${{ ... }}' expression can change at run time, so a literal
    permission mode or settings document cannot be proven from the checked file.
    Refusing it fails closed instead of assuming the forwarded value is safe.
    """
    inputs = mapping(step.get("with"))
    for name in ("claude_args", "settings"):
        value = next((v for key, v in inputs.items() if str(key).lower() == name), None)
        if value is None:
            continue
        match = EXPRESSION.search(str(value))
        if match:
            return (
                f"'{name}' is set from the dynamic expression '{match.group(0)}', so this check "
                "cannot prove the permission mode the step runs with. Set a literal value on a "
                "reviewed step instead of forwarding an input"
            )
    return None


def claude_only_problem(step: dict, inherited_env: dict) -> str | None:
    """Why a non-Claude step carries Claude-only inputs or environment, or None."""
    inputs = mapping(step.get("with"))
    found = sorted(
        str(name)
        for name in inputs
        if str(name).lower() in CLAUDE_ONLY_INPUTS
    )
    if found:
        return (
            f"remove {', '.join(repr(name) for name in found)} from 'with': "
            "these inputs configure the Claude backend and must not be passed to codex or codebuddy"
        )
    env = {**mapping(inherited_env), **mapping(step.get("env"))}
    found_env = sorted(
        str(name)
        for name in env
        if str(name).upper().startswith(CLAUDE_ONLY_ENV_PREFIXES)
    )
    if found_env:
        return (
            f"remove {', '.join(repr(name) for name in found_env)} from the step's or job's "
            "'env': these variables configure the Claude backend and must not reach codex or codebuddy"
        )
    return None


def permission_mode_problem(
    step: dict, exempt: bool, inherited_env: dict, revision: str | None
) -> str | None:
    """The message for a step whose permission mode is wrong, or None if it is right.

    A step must set auto mode, on a model that supports it. A step of a job in
    EXEMPT_FROM_AUTO_MODE must set no mode at all. inherited_env is the workflow's and the
    job's 'env'. revision is the commit a pinned workflow was read from, so a settings file
    it names is read from that same commit; a working-tree workflow passes None.
    """
    inputs = mapping(step.get("with"))
    lines = str(inputs.get("claude_args", "")).splitlines()
    text = " ".join(line for line in lines if not line.strip().startswith("#"))
    try:
        args = shlex.split(text, comments=True)
    except ValueError:
        return "'claude_args' has a quote that is never closed. Close it"
    modes = []
    for index, arg in enumerate(args):
        if arg == "--dangerously-skip-permissions":
            return (
                "remove '--dangerously-skip-permissions' from 'claude_args': "
                "it turns off permission checks"
            )
        if arg == "--permission-mode":
            modes.append(args[index + 1] if index + 1 < len(args) else "")
        elif arg.startswith("--permission-mode="):
            modes.append(arg.split("=", 1)[1])
    if exempt and modes:
        return (
            "remove '--permission-mode' from 'claude_args': this job is listed in "
            "EXEMPT_FROM_AUTO_MODE (.github/scripts/check_workflow_hardening.py), and a job listed "
            "there must not set a permission mode"
        )
    if not modes and not exempt:
        return "add '--permission-mode auto' to 'claude_args' under the step's 'with:'"
    for mode in modes:
        if mode == "":
            return (
                "'claude_args' has '--permission-mode' with nothing after it. "
                "Write '--permission-mode auto'"
            )
        if mode != "auto":
            return (
                f"'claude_args' has '--permission-mode {mode}'. "
                "Change it to '--permission-mode auto'"
            )
    env = {**mapping(inherited_env), **mapping(step.get("env"))}
    models = [
        ("the step's 'model'", inputs.get("model", "")),
        ("ANTHROPIC_MODEL", env.get("ANTHROPIC_MODEL", "")),
    ]
    models += [
        (f"'{flag}' in 'claude_args'", value)
        for flag in ("--model", "--fallback-model")
        for value in flag_values(args, flag)
    ]
    settings = [("the step's 'settings'", inputs.get("settings", ""))]
    settings += [
        ("'--settings' in 'claude_args'", value) for value in flag_values(args, "--settings")
    ]
    for where, value in settings:
        text, problem = settings_text(value, revision)
        if problem is not None:
            return f"{where} {problem}"
        if "defaultMode" in text:
            return f"remove 'defaultMode' from {where}: settings must not set a permission mode"
        try:
            parsed = json.loads(text) if text else {}
        except ValueError:
            parsed = {}
        if isinstance(parsed, dict) and "model" in parsed:
            models.append((f"'model' in {where}", parsed["model"]))
    if not exempt:
        for where, model in models:
            if predates_auto_mode(str(model or "")):
                return (
                    f"{where} is '{model}', which Claude Code does not run in auto mode: it "
                    "falls back to the default permission mode. Use claude-opus-4-6 or a newer model"
                )
    return None


def flag_values(args: list[str], flag: str) -> list[str]:
    """The values a flag in claude_args is given, as '--flag value' or '--flag=value'."""
    values = [
        args[index + 1] for index, arg in enumerate(args) if arg == flag and index + 1 < len(args)
    ]
    return values + [arg.split("=", 1)[1] for arg in args if arg.startswith(f"{flag}=")]


def predates_auto_mode(model: str) -> bool:
    """Whether the model is older than AUTO_MODE_MIN_VERSION. A name with no version, such as
    'opus' or 'default', stands for a current model, except 'haiku' (claude-haiku-4-5)."""
    if model.strip().lower() == "haiku":
        return True
    match = MODEL_VERSION.search(model.lower())
    if not match:
        return False
    major, minor = match.group(1, 2) if match.group(1) else match.group(3, 4)
    return (int(major), int(minor or 0)) < AUTO_MODE_MIN_VERSION


def settings_text(value, revision: str | None) -> tuple[str | None, str | None]:
    """The settings JSON a 'settings' value stands for, and why it cannot be read when it cannot:
    the value itself, or the contents of the file it names.

    A pinned workflow's settings file is read at that same revision from this
    repository's local Git objects, never from the working tree, so a historical
    step is audited against the settings it actually ran with. A path outside the
    repository, or a file the pinned revision does not contain, is refused instead
    of being skipped or replaced by the working tree.
    """
    text = str(value or "").strip()
    if not text or text.startswith("{"):
        return text, None
    path = pathlib.Path(text)
    root = pathlib.Path.cwd().resolve()
    try:
        resolved = path.resolve()
        relative = resolved.relative_to(root).as_posix()
    except (OSError, ValueError):
        return None, (
            "names a file outside the repository, which this check cannot read. "
            "Use inline settings or a file inside the repository"
        )
    if revision is None:
        if resolved.is_file():
            return resolved.read_text(encoding="utf-8", errors="replace"), None
        return text, None
    blob, problem = read_git_blob(revision, relative)
    if problem is not None:
        return None, (
            f"names the settings file '{relative}', which is not present at the pinned revision "
            f"{revision}, so this check cannot audit the settings it ran with and will not read "
            "the working tree instead. Pin a revision that contains the file, or use inline settings"
        )
    return blob, None


def check_job(
    file_name: str,
    job_id: str,
    where: str,
    job: dict,
    inherited_env: dict,
    invocations: list[Invocation],
    problems: list[tuple[str, str]],
    revision: str | None,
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
            f"{where} calls Claude, so it must have 'runs-on: {FIREWALL_RUNNER}'. "
            f"It has {has}. {HELP}"
        )
    exempt = key in EXEMPT_FROM_AUTO_MODE
    if exempt:
        print(
            f"Auto permission mode is not required for job '{job_id}' in {file_name}. "
            f"Reason: {EXEMPT_FROM_AUTO_MODE[key]}."
        )
    if "defaultMode" in json.dumps(job):
        # Catches a settings file that an earlier step of the job writes, which the
        # step-level check cannot read.
        errors.append(
            f"{where} mentions 'defaultMode': settings must not set a permission mode. {HELP}"
        )
    for label, problem in problems:
        errors.append(f"{where}, {label}: {problem}. {HELP}")
    for invocation in invocations:
        backend, backend_problem = step_backend(invocation.step)
        if backend_problem:
            errors.append(f"{where}, {invocation.label}: {backend_problem}. {HELP}")
            continue
        if backend == "claude":
            problem = dynamic_arguments_problem(invocation.step)
            if problem is None:
                problem = permission_mode_problem(
                    invocation.step, exempt, invocation.inherited_env, revision
                )
        else:
            problem = claude_only_problem(invocation.step, invocation.inherited_env)
        if problem:
            errors.append(f"{where}, {invocation.label}: {problem}. {HELP}")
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
    if path_part.startswith("./"):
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
                inherited_env,
                invocations,
                problems,
                source.revision,
            )
        )


def check_policy() -> list[str]:
    if not POLICY_PATH.is_file():
        return [
            f"{POLICY_PATH} is missing. Jobs on the egress-firewall runner need it "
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
    for path in sorted([*WORKFLOW_DIR.glob("*.yml"), *WORKFLOW_DIR.glob("*.yaml")]):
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
        print("OK: no workflow job calls Claude, so there was nothing to check.")
    else:
        print(f"OK: checked {len(checked)} job(s) that call Claude and found no problems.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
