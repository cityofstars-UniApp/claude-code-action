import { isDeepStrictEqual } from "node:util";
import { isScalar, parse, parseDocument } from "yaml";
import { isEnforcePolicy } from "./check-caller-egress-policy";
import {
  actionRepository,
  callerPath,
  flows,
  sharedPath,
  type Flow,
} from "./agent-caller-paths";

export const ciPath = ".github/workflows/ci-all.yml";
export const policyPath = ".github/egress-firewall.yaml";
export type ReadFile = (path: string) => string | undefined;
export type ReadShared = (sha: string, flow: Flow) => string;
export type Change = {
  path: string;
  before: string | undefined;
  after: string;
};
export type Contract = ReturnType<typeof parseContract>;

type Mapping = Record<string, unknown>;
const mapping = (value: unknown): Mapping =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Mapping)
    : {};

export function fullSha(sha: string): string {
  if (!/^[0-9a-f]{40}$/i.test(sha))
    throw new Error("Expected a full 40-character commit SHA.");
  return sha.toLowerCase();
}

export function selectFlows(value: string | undefined): Flow[] {
  if (value === undefined) return [...flows];
  const selection = value.split(",").map((flow) => flow.trim());
  if (selection.some((flow) => !flows.includes(flow as Flow))) {
    throw new Error("--flows must select one or more of: " + flows.join(", "));
  }
  return flows.filter((flow) => selection.includes(flow));
}

function event(on: unknown, name: string): boolean {
  return (
    on === name ||
    (Array.isArray(on) ? on.includes(name) : Object.hasOwn(mapping(on), name))
  );
}

export function validateCi(source: string | undefined, marker: string): void {
  const instructions =
    "Use workflow name CI All at " +
    ciPath +
    ", enable pull_request opened, and copy jobs.mark-pr-opened from examples/ci-opening-marker.yml into that workflow.";
  try {
    const ci = mapping(parse(source ?? ""));
    const pullRequest = mapping(mapping(ci.on).pull_request);
    const types = pullRequest.types;
    const expected = mapping(mapping(parse(marker)).jobs)["mark-pr-opened"];
    if (
      ci.name === "CI All" &&
      event(ci.on, "pull_request") &&
      (types === undefined ||
        (Array.isArray(types) && types.includes("opened"))) &&
      isDeepStrictEqual(mapping(ci.jobs)["mark-pr-opened"], expected)
    )
      return;
  } catch (error) {
    throw new Error(instructions, { cause: error });
  }
  throw new Error(instructions);
}

const grant = (permissions: unknown, name: string): number => {
  if (permissions === "write-all") return 2;
  if (permissions === "read-all") return 1;
  const level = mapping(permissions)[name];
  return level === "write" ? 2 : level === "read" ? 1 : 0;
};

export function parseContract(source: string, flow: Flow) {
  const workflow = mapping(parse(source));
  if (
    !event(workflow.on, "workflow_call") ||
    !Object.keys(mapping(workflow.jobs)).length
  ) {
    throw new Error(
      sharedPath(flow) + " must define a reusable workflow with jobs.",
    );
  }
  const call = mapping(mapping(workflow.on).workflow_call);
  const permissions: Record<string, number> = {};
  for (const raw of Object.values(mapping(workflow.jobs))) {
    const declaration = mapping(raw).permissions ?? workflow.permissions;
    if (declaration === undefined || typeof declaration === "string") {
      throw new Error(
        sharedPath(flow) +
          " needs explicit permission mappings for compatibility validation.",
      );
    }
    for (const name of Object.keys(mapping(declaration))) {
      permissions[name] = Math.max(
        permissions[name] ?? 0,
        grant(declaration, name),
      );
    }
  }
  return {
    inputs: mapping(call.inputs),
    secrets: mapping(call.secrets),
    outputs: mapping(call.outputs),
    permissions,
  };
}

function validateCaller(
  workflow: Mapping,
  job: Mapping,
  target: Contract,
  previous?: Contract,
) {
  const problems: string[] = [];
  for (const [label, supplied, defined] of [
    ["input", mapping(job.with), target.inputs],
    ["secret", mapping(job.secrets), target.secrets],
  ] as const) {
    if (label === "secret" && job.secrets === "inherit") {
      problems.push(
        "explicit secret mappings are required to validate this caller",
      );
      continue;
    }
    for (const name of Object.keys(supplied)) {
      if (!Object.hasOwn(defined, name))
        problems.push("removed " + label + " " + name);
    }
    for (const [name, raw] of Object.entries(defined)) {
      const definition = mapping(raw);
      if (!Object.hasOwn(supplied, name)) {
        if (definition.required === true)
          problems.push("missing required " + label + " " + name);
        continue;
      }
      if (label === "input") {
        const value = supplied[name];
        const expression = typeof value === "string" && value.includes("${{");
        const oldType = mapping(previous?.inputs[name]).type;
        if (
          (!expression && typeof value !== definition.type) ||
          (expression && oldType !== undefined && oldType !== definition.type)
        ) {
          problems.push(
            "incompatible type for input " +
              name +
              " (expected " +
              String(definition.type) +
              ")",
          );
        }
      }
    }
  }
  for (const name of Object.keys(previous?.outputs ?? {})) {
    if (!Object.hasOwn(target.outputs, name))
      problems.push("removed workflow output " + name);
  }
  const permissions = job.permissions ?? workflow.permissions;
  for (const [name, level] of Object.entries(target.permissions)) {
    if (grant(permissions, name) < level)
      problems.push("grant " + name + ": " + (level === 2 ? "write" : "read"));
  }
  if (problems.length)
    throw new Error(
      problems.join("; ") +
        ". Edit the caller or regenerate it with agents:provision.",
    );
}

export function updateCaller(
  source: string,
  sha: string,
  contracts: ReadonlyMap<Flow, Contract>,
  readPrevious?: ReadShared,
): string {
  sha = fullSha(sha);
  const doc = parseDocument(source);
  if (doc.errors.length) throw doc.errors[0];
  const workflow = mapping(doc.toJS());
  const edits: { offset: number; length: number }[] = [];
  for (const [id, raw] of Object.entries(mapping(workflow.jobs))) {
    const job = mapping(raw);
    if (typeof job.uses !== "string") continue;
    const uses = job.uses;
    const flow = flows.find((candidate) =>
      uses
        .toLowerCase()
        .startsWith(
          (actionRepository + "/" + sharedPath(candidate) + "@").toLowerCase(),
        ),
    );
    if (!flow) continue;
    const oldPin = fullSha(
      uses.slice(actionRepository.length + sharedPath(flow).length + 2),
    );
    if (oldPin === sha && readPrevious) continue;
    const target = contracts.get(flow)!;
    const previous = readPrevious
      ? parseContract(readPrevious(oldPin, flow), flow)
      : undefined;
    validateCaller(workflow, job, target, previous);
    const node = doc.getIn(["jobs", id, "uses"], true);
    if (!isScalar(node) || !node.range)
      throw new Error(
        "Use a literal full-SHA uses reference for job " + id + ".",
      );
    const start = node.range[0];
    const original = source.slice(start, node.range[1]);
    const position = original.indexOf(uses);
    if (position < 0)
      throw new Error(
        "Use a literal full-SHA uses reference for job " + id + ".",
      );
    edits.push({ offset: start + position + uses.length - 40, length: 40 });
  }
  for (const { offset, length } of edits.sort((a, b) => b.offset - a.offset)) {
    source = source.slice(0, offset) + sha + source.slice(offset + length);
  }
  return source;
}

export function planRepository(options: {
  mode: "provision" | "sync";
  sha: string;
  selected: readonly Flow[];
  contracts: ReadonlyMap<Flow, Contract>;
  readFile: ReadFile;
  readPrevious: ReadShared;
  readTemplate: (flow: Flow) => string;
  marker: string;
  policy: string;
}): { changes: Change[]; notices: string[] } {
  const {
    mode,
    sha,
    selected,
    contracts,
    readFile,
    readPrevious,
    readTemplate,
    marker,
    policy,
  } = options;
  const changes: Change[] = [];
  const notices: string[] = [];
  const add = (path: string, before: string | undefined, after: string) => {
    if (before !== after) changes.push({ path, before, after });
  };
  if (mode === "provision") {
    validateCi(readFile(ciPath), marker);
    const existing = readFile(policyPath);
    if (existing === undefined) {
      if (!isEnforcePolicy(parse(policy)))
        throw new Error("Invalid canonical egress policy.");
      add(policyPath, undefined, policy);
    } else {
      let valid = false;
      try {
        valid = isEnforcePolicy(parse(existing));
      } catch {
        // Treat unparseable YAML as an invalid existing policy.
      }
      notices.push(
        valid
          ? policyPath + " already satisfies enforce mode with exact hosts."
          : policyPath +
              " is invalid. Set mode: enforce and use exact hostnames before enabling Agent workflows.",
      );
    }
  }
  for (const flow of new Set(selected)) {
    const path = callerPath(flow);
    const before = readFile(path);
    if (mode === "sync" && before === undefined) continue;
    try {
      const source = mode === "provision" ? readTemplate(flow) : before!;
      const after = updateCaller(
        source,
        sha,
        contracts,
        mode === "sync" ? readPrevious : undefined,
      );
      add(path, before, after);
    } catch (error) {
      throw new Error(
        path + ": " + (error instanceof Error ? error.message : String(error)),
        { cause: error },
      );
    }
  }
  return { changes, notices };
}
