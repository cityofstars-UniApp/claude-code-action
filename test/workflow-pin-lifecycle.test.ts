import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { YAML } from "bun";

const root = join(import.meta.dir, "..");
const configuredBaseRef = process.env.PIN_LIFECYCLE_BASE_REF?.trim();
const githubBaseRef = process.env.GITHUB_BASE_REF?.trim();
const finalCallerPin = "043cb3be4992d8ad6a7d30a6295db84341aa9fa2";
const finalRuntimePin: string = "1825af7fc22d099aed875ce4c423eedd80b24762";
const runtimePinWithoutJudgeWrapper =
  "2446890604425b151fe1c112f77602dd54af2735";
const repositoryReference = "cityofstars-UniApp/claude-code-action";
const repositoryReferenceLower = repositoryReference.toLowerCase();
const actionRefPattern =
  /^cityofstars-UniApp\/claude-code-action@([0-9a-f]{40})$/i;
const callerRefPattern =
  /^cityofstars-UniApp\/claude-code-action\/(\.github\/workflows\/[^@\s]+)@([0-9a-f]{40})$/i;
interface PinReference {
  readonly kind: "action" | "caller";
  readonly pin: string;
  readonly value: string;
  readonly workflowPath?: string;
}

function read(relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function git(args: string[], encoding: "utf8" | "buffer" = "utf8"): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
}

function refExists(ref: string): boolean {
  try {
    git(["rev-parse", "--verify", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function resolveAcceptedBaseRef(
  candidates: readonly string[],
  verify = refExists,
): string {
  const tried = candidates.filter(Boolean);
  for (const candidate of tried) {
    if (verify(candidate)) return candidate;
  }
  throw new Error(
    `Unable to resolve accepted codex lineage; set PIN_LIFECYCLE_BASE_REF to a ref containing codex history. Tried: ${tried.join(", ")}`,
  );
}

const acceptedBaseRef = resolveAcceptedBaseRef([
  ...(configuredBaseRef ? [configuredBaseRef] : []),
  ...(githubBaseRef ? [`origin/${githubBaseRef}`] : []),
  "origin/codex",
  "upstream/codex",
]);

function isAncestor(pin: string, ref = acceptedBaseRef): boolean {
  if (!refExists(ref)) {
    throw new Error(
      `Accepted codex lineage ref is unavailable: ${ref}; set PIN_LIFECYCLE_BASE_REF`,
    );
  }
  try {
    git(["merge-base", "--is-ancestor", pin, ref]);
    return true;
  } catch {
    return false;
  }
}

test("resolves an explicit accepted base ref and reports unresolved refs", () => {
  expect(
    resolveAcceptedBaseRef(
      ["upstream/codex"],
      (ref) => ref === "upstream/codex",
    ),
  ).toBe("upstream/codex");
  expect(() =>
    resolveAcceptedBaseRef(["origin/codex", "upstream/codex"], () => false),
  ).toThrow("set PIN_LIFECYCLE_BASE_REF");
});

function expectPinnedCommit(pin: string, label: string): void {
  expect(pin, label).toMatch(/^[0-9a-f]{40}$/);
  expect(() => git(["cat-file", "-e", `${pin}^{commit}`]), label).not.toThrow();
  expect(
    isAncestor(pin),
    `${label} must be an ancestor of ${acceptedBaseRef}`,
  ).toBe(true);
}

function expectJudgeResultMcpWrapper(pin: string, label: string): void {
  let source: string | undefined;
  for (const path of [
    "config/prompts/pr-review/judge.md",
    "prompts/review/judge.md",
  ]) {
    try {
      source = git(["show", `${pin}:${path}`]);
      break;
    } catch {
      // Accepted ancestor pins predate the current prompt layout.
    }
  }
  expect(source, label).toBeDefined();
  expect(source, label).toContain("`submit_result.item` is exactly");
}

function isYamlPath(value: string): boolean {
  return /\.(?:ya?ml)$/i.test(value);
}

function trackedYamlFiles(): string[] {
  return git(["ls-files", "-z"]).split("\0").filter(isYamlPath);
}

function usesValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(usesValues);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  return [
    ...(typeof record.uses === "string" ? [record.uses] : []),
    ...Object.values(record).flatMap(usesValues),
  ];
}

function isSameRepository(value: string): boolean {
  const normalized = value.toLowerCase();
  return (
    normalized === repositoryReferenceLower ||
    normalized.startsWith(`${repositoryReferenceLower}@`) ||
    normalized.startsWith(`${repositoryReferenceLower}/`)
  );
}

function classifyReference(value: string): PinReference {
  const action = actionRefPattern.exec(value);
  if (action !== null) return { kind: "action", pin: action[1]!, value };
  const caller = callerRefPattern.exec(value);
  if (caller !== null) {
    return {
      kind: "caller",
      pin: caller[2]!,
      value,
      workflowPath: caller[1]!,
    };
  }
  throw new Error(`mutable or invalid same-repository reference: ${value}`);
}

function pinReferences(source: string): PinReference[] {
  return usesValues(YAML.parse(source))
    .filter(isSameRepository)
    .map(classifyReference);
}

function callerReferences(source: string): PinReference[] {
  return pinReferences(source).filter(({ kind }) => kind === "caller");
}

function localWorkflowReferences(source: string): string[] {
  return usesValues(YAML.parse(source))
    .filter((value) => /^(?:\.|\$)\/\.github\/workflows\/[^@\s]+$/.test(value))
    .map((value) => value.slice(2));
}

function hasWorkflowCall(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null) return false;
  const on = (parsed as { on?: unknown }).on;
  if (on === "workflow_call") return true;
  if (Array.isArray(on)) return on.includes("workflow_call");
  return (
    typeof on === "object" &&
    on !== null &&
    Object.hasOwn(on as Record<string, unknown>, "workflow_call")
  );
}

function validateReusableCallers(
  source: string,
  runtimePin: string,
  readWorkflow: (pin: string, workflowPath: string) => string,
  readLocalWorkflow: (workflowPath: string) => string,
  localContext = "worktree",
  active = new Set<string>(),
  validated = new Set<string>(),
): void {
  const validateTarget = (
    target: string,
    label: string,
    nextReadLocalWorkflow: (workflowPath: string) => string,
    nextLocalContext: string,
  ) => {
    const key = `${nextLocalContext}:${label}`;
    if (active.has(key)) {
      throw new Error(`reusable workflow cycle detected: ${label}`);
    }
    if (validated.has(key)) return;
    active.add(key);
    try {
      const parsed = YAML.parse(target);
      if (!hasWorkflowCall(parsed)) {
        throw new Error(
          `same-repository caller is not a reusable workflow: ${label}`,
        );
      }
      const references = pinReferences(target);
      const actions = references.filter(({ kind }) => kind === "action");
      for (const action of actions) {
        if (action.pin.toLowerCase() !== runtimePin.toLowerCase()) {
          throw new Error(
            `reusable workflow contains a stale Action pin: ${label}`,
          );
        }
      }
      validateReusableCallers(
        target,
        runtimePin,
        readWorkflow,
        nextReadLocalWorkflow,
        nextLocalContext,
        active,
        validated,
      );
      validated.add(key);
    } finally {
      active.delete(key);
    }
  };

  for (const caller of callerReferences(source)) {
    const target = readWorkflow(caller.pin, caller.workflowPath!);
    validateTarget(
      target,
      caller.workflowPath!,
      (workflowPath) => readWorkflow(caller.pin, workflowPath),
      `${caller.pin}:${caller.workflowPath}`,
    );
  }
  for (const workflowPath of localWorkflowReferences(source)) {
    const target = readLocalWorkflow(workflowPath);
    validateTarget(target, workflowPath, readLocalWorkflow, localContext);
  }
}

test("rejects case-insensitive mixed SHA, branch, and tag references", () => {
  expect(() =>
    pinReferences(
      [
        "steps:",
        "  - uses: cityofstars-UniApp/claude-code-action@2ad1fa4c0c8262611db601323587411ff2ea7261",
        "  - uses: CityOfStars-UniApp/Claude-Code-Action@CoDeX",
      ].join("\n"),
    ),
  ).toThrow("mutable or invalid same-repository reference");
  expect(() =>
    pinReferences(
      [
        "jobs:",
        "  agent:",
        "    uses: cityofstars-UniApp/claude-code-action/.github/workflows/agent-run.yml@2ad1fa4c0c8262611db601323587411ff2ea7261",
        "  other:",
        "    uses: CITYOFSTARS-UNIAPP/CLAUDE-CODE-ACTION/.github/workflows/agent-run.yml@ReLeAsE",
      ].join("\n"),
    ),
  ).toThrow("mutable or invalid same-repository reference");
});

test("rejects an existing ancestor runtime pin without the Judge Result MCP wrapper", () => {
  expectPinnedCommit(
    runtimePinWithoutJudgeWrapper,
    "legacy runtime pin without Judge wrapper",
  );
  expect(() =>
    expectJudgeResultMcpWrapper(
      runtimePinWithoutJudgeWrapper,
      "legacy runtime pin without Judge wrapper",
    ),
  ).toThrow("`submit_result.item` is exactly");
});

const permissionLevels = { none: 0, read: 1, write: 2 } as const;
type Permissions = Readonly<Record<string, keyof typeof permissionLevels>>;
type PermissionJob = {
  readonly uses?: string;
  readonly with?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly permissions?: Permissions;
};
type PermissionWorkflow = {
  readonly permissions?: Permissions;
  readonly jobs: Readonly<Record<string, PermissionJob>>;
  readonly on?: {
    readonly workflow_call?: {
      readonly inputs?: Record<string, { type: string }>;
      readonly secrets?: Record<string, unknown>;
      readonly outputs?: Record<string, { value: string }>;
    };
  };
};

function insufficientPermissions(
  caller: PermissionWorkflow,
  callerJob: PermissionJob,
  called: PermissionWorkflow,
): string[] {
  const granted = callerJob.permissions ?? caller.permissions ?? {};
  const insufficient: string[] = [];
  for (const [jobName, job] of Object.entries(called.jobs)) {
    const requested = job.permissions ?? called.permissions ?? {};
    for (const [scope, required] of Object.entries(requested)) {
      const actual = granted[scope] ?? "none";
      if (!(permissionLevels[actual] >= permissionLevels[required])) {
        insufficient.push(
          `${jobName} requires ${scope}: ${required} (granted ${actual})`,
        );
      }
    }
  }
  return insufficient;
}

test("all external jobs pin their shared workflow in accepted codex history", () => {
  const workflows = {
    comment: "claude.yml",
    "pr-review": "pr-review-multi.yml",
    implement: "issue-implement.yml",
    "implement-pr": "issue-implement-pr.yml",
  };
  const source = read("examples/agent-run.yml");
  const caller = YAML.parse(source) as PermissionWorkflow;
  expect(callerReferences(source)).toHaveLength(Object.keys(workflows).length);
  expect(Object.keys(caller.jobs).sort()).toEqual(
    Object.keys(workflows).sort(),
  );
  expectPinnedCommit(finalCallerPin, "shared caller pin");
  expectJudgeResultMcpWrapper(finalCallerPin, "shared implementation pin");
  validateReusableCallers(
    source,
    finalCallerPin,
    (revision, path) => git(["show", `${revision}:${path}`]),
    read,
  );

  for (const [name, filename] of Object.entries(workflows)) {
    const job = caller.jobs[name]!;
    const workflowPath = `.github/workflows/${filename}`;
    expect(job.uses, name).toBe(
      `${repositoryReference}/${workflowPath}@${finalCallerPin}`,
    );
    const pinned = git(["show", `${finalCallerPin}:${workflowPath}`]);
    expect(pinned, name).toBe(read(workflowPath).replaceAll("\r\n", "\n"));
    const target = YAML.parse(pinned) as PermissionWorkflow;
    const contract = target.on?.workflow_call;
    expect(contract, name).toBeDefined();
    expect(Object.keys(job.with ?? {}).sort(), name).toEqual(
      Object.keys(contract?.inputs ?? {}).sort(),
    );
    expect(Object.keys(job.secrets ?? {}).sort(), name).toEqual(
      Object.keys(contract?.secrets ?? {}).sort(),
    );
    expect(
      Object.keys(contract?.outputs ?? {}).sort(),
      `needs.${name}.outputs`,
    ).toEqual([
      "backend",
      "branch_name",
      "conclusion",
      "run_status",
      "session_id",
    ]);
    expect(insufficientPermissions(caller, job, target), name).toEqual([]);
    for (const [scope, access] of Object.entries(job.permissions ?? {})) {
      const permissions = { ...job.permissions };
      permissions[scope] = access === "write" ? "read" : "none";
      expect(
        insufficientPermissions(caller, { permissions }, target),
        `${name} / ${scope}`,
      ).not.toEqual([]);
    }
  }
});

test("missing, downgraded, or overridden caller permissions fail the contract", () => {
  const called = {
    jobs: { "agent-run": { permissions: { issues: "write" } } },
  } as const;
  const caller = { jobs: {} };
  const missing = { permissions: { contents: "read" } } as const;
  const downgraded = { permissions: { issues: "read" } } as const;
  const workflowGrant = {
    ...caller,
    permissions: { issues: "write" },
  } as const;

  expect(insufficientPermissions(caller, missing, called)).toEqual([
    "agent-run requires issues: write (granted none)",
  ]);
  expect(insufficientPermissions(caller, downgraded, called)).toEqual([
    "agent-run requires issues: write (granted read)",
  ]);
  expect(insufficientPermissions(workflowGrant, missing, called)).toEqual([
    "agent-run requires issues: write (granted none)",
  ]);
});

test("workflow permissions apply when a job has no declaration, and write covers read", () => {
  const caller = { jobs: {}, permissions: { contents: "write" } } as const;
  const called = {
    jobs: { "agent-run": {} },
    permissions: { contents: "read" },
  } as const;
  expect(insufficientPermissions(caller, {}, called)).toEqual([]);
});

test("new permissions requested by a called job require a matching caller grant", () => {
  const callerJob = { permissions: { contents: "read" } } as const;
  const called = {
    jobs: {
      "agent-run": { permissions: { contents: "read", statuses: "read" } },
    },
  } as const;
  expect(insufficientPermissions({ jobs: {} }, callerJob, called)).toEqual([
    "agent-run requires statuses: read (granted none)",
  ]);
});

test("current workflows and examples reject moving self-repository pins", () => {
  for (const file of trackedYamlFiles()) {
    const source = read(file);
    expect(source, file).not.toMatch(/flow_id:\s*pr-review-multi\b/);
    if (file.startsWith(".github/workflows/") || file.startsWith("examples/")) {
      expect(() => pinReferences(source), file).not.toThrow();
      expect(source, file).not.toMatch(
        /(?:12e2e52|a88b7db|bdf759e|\.github\/workflows\/agent-run\.yml@)/i,
      );
    }
  }
});

test("rejects a commit that is not in the accepted codex lineage", () => {
  const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
  const unmerged = execFileSync(
    "git",
    ["commit-tree", tree, "-p", acceptedBaseRef, "-m", "unmerged pin fixture"],
    {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "pin-fixture",
        GIT_AUTHOR_EMAIL: "pin-fixture@example.invalid",
        GIT_COMMITTER_NAME: "pin-fixture",
        GIT_COMMITTER_EMAIL: "pin-fixture@example.invalid",
      },
    },
  ).trim();

  expect(() => git(["cat-file", "-e", `${unmerged}^{commit}`])).not.toThrow();
  expect(isAncestor(unmerged)).toBe(false);
  expect(() => expectPinnedCommit(unmerged, "unmerged pin")).toThrow(
    `must be an ancestor of ${acceptedBaseRef}`,
  );
});

test("recursively rejects a stale Action pin in another reusable workflow", () => {
  const runtimePin = finalRuntimePin;
  const caller = [
    "on:",
    "  workflow_call:",
    "jobs:",
    "  delegated:",
    "    uses: cityofstars-UniApp/claude-code-action/.github/workflows/other.yml@" +
      runtimePin,
  ].join("\n");
  const target = [
    "on:",
    "  workflow_call:",
    "jobs:",
    "  agent:",
    "    steps:",
    "      - uses: cityofstars-UniApp/claude-code-action@ffffffffffffffffffffffffffffffffffffffff",
  ].join("\n");
  expect(() =>
    validateReusableCallers(
      caller,
      runtimePin,
      () => target,
      () => target,
    ),
  ).toThrow("reusable workflow contains a stale Action pin");
});

test("accepts every equivalent workflow_call on form", () => {
  const runtimePin = finalRuntimePin;
  const caller = [
    "on:",
    "  workflow_call:",
    "jobs:",
    "  local:",
    "    uses: ./.github/workflows/target.yml",
  ].join("\n");
  const forms = [
    "on: workflow_call",
    "on: [workflow_call]",
    "on:\n  workflow_call:",
  ];
  for (const on of forms) {
    const target = [
      on,
      "jobs:",
      "  agent:",
      "    steps:",
      `      - uses: cityofstars-UniApp/claude-code-action@${runtimePin}`,
    ].join("\n");
    expect(() =>
      validateReusableCallers(
        caller,
        runtimePin,
        () => target,
        () => target,
      ),
    ).not.toThrow();
  }
  const nonReusable = [
    "on: push",
    "jobs:",
    "  agent:",
    "    steps:",
    `      - uses: cityofstars-UniApp/claude-code-action@${runtimePin}`,
  ].join("\n");
  expect(() =>
    validateReusableCallers(
      caller,
      runtimePin,
      () => nonReusable,
      () => nonReusable,
    ),
  ).toThrow("same-repository caller is not a reusable workflow");
});

test("matches YAML extensions case-insensitively", () => {
  for (const path of [
    "workflow.yml",
    "workflow.yaml",
    "workflow.YML",
    "workflow.YAML",
    "workflow.YaMl",
  ]) {
    expect(isYamlPath(path), path).toBe(true);
  }
  expect(isYamlPath("workflow.json")).toBe(false);
});

test("rejects reusable workflow cycles explicitly", () => {
  const runtimePin = finalRuntimePin;
  const a = [
    "on:",
    "  workflow_call:",
    "jobs:",
    "  b:",
    "    uses: ./.github/workflows/b.yml",
  ].join("\n");
  const b = [
    "on:",
    "  workflow_call:",
    "jobs:",
    "  a:",
    "    uses: ./.github/workflows/a.yml",
  ].join("\n");
  expect(() =>
    validateReusableCallers(
      a,
      runtimePin,
      () => a,
      (path) => (path.endsWith("/b.yml") ? b : a),
    ),
  ).toThrow("reusable workflow cycle detected");
});

test("recursively validates local reusable workflow references", () => {
  const runtimePin = finalRuntimePin;
  const caller = [
    "on:",
    "  workflow_call:",
    "jobs:",
    "  delegated:",
    "    uses: ./.github/workflows/other.yml",
  ].join("\n");
  const target = [
    "on:",
    "  workflow_call:",
    "jobs:",
    "  agent:",
    "    steps:",
    "      - uses: cityofstars-UniApp/claude-code-action@CoDeX",
  ].join("\n");
  expect(() =>
    validateReusableCallers(
      caller,
      runtimePin,
      () => target,
      () => target,
    ),
  ).toThrow("mutable or invalid same-repository reference");
});

test.each(["./", "$/"])(
  "resolves %s workflow paths in the worktree and under a pinned caller",
  (prefix) => {
    const entry = ".github/workflows/entry.yml";
    const nested = ".github/workflows/nested.yml";
    const localCaller = `on: workflow_call\njobs:\n  inner:\n    uses: ${prefix}${nested}\n`;
    const pinnedCaller = `jobs:\n  outer:\n    uses: ${repositoryReference}/${entry}@${finalCallerPin}\n`;
    const target = "on: workflow_call\njobs: {}\n";
    const unexpectedRead = (path: string): never => {
      throw new Error(`Unexpected workflow read: ${path}`);
    };
    const worktreeReads: string[] = [];
    validateReusableCallers(
      localCaller,
      finalCallerPin,
      unexpectedRead,
      (path) => {
        worktreeReads.push(path);
        return target;
      },
    );
    expect(worktreeReads).toEqual([nested]);

    const pinnedReads: string[] = [];
    validateReusableCallers(
      pinnedCaller,
      finalCallerPin,
      (pin, path) => {
        pinnedReads.push(`${pin}:${path}`);
        return path === entry ? localCaller : target;
      },
      unexpectedRead,
    );
    expect(pinnedReads).toEqual([
      `${finalCallerPin}:${entry}`,
      `${finalCallerPin}:${nested}`,
    ]);
  },
);

test("rejects a stale Action pin reached through a self-repository workflow reference", () => {
  const caller =
    "jobs:\n  delegate:\n    uses: $/.github/workflows/nested.yml\n";
  const target = `on: workflow_call\njobs:\n  agent:\n    steps:\n      - uses: ${repositoryReference}@${finalRuntimePin}\n`;
  expect(() =>
    validateReusableCallers(caller, finalCallerPin, read, (path) => {
      expect(path).toBe(".github/workflows/nested.yml");
      return target;
    }),
  ).toThrow("reusable workflow contains a stale Action pin");
});

test("follows the acceptance caller's self-repository reference in the worktree", () => {
  validateReusableCallers(
    read(".github/workflows/agent-reusable-acceptance.yml"),
    finalCallerPin,
    (pin, path) => git(["show", `${pin}:${path}`]),
    read,
  );
});

test("pin-object checks run with full Git history", () => {
  const cases = [
    [".github/workflows/ci.yml", "test"],
    [".github/workflows/managed-agent-tests.yml", "contracts"],
    [".github/workflows/workflow-hardening.yml", "workflow-hardening"],
  ] as const;
  for (const [file, jobId] of cases) {
    const workflow = YAML.parse(read(file)) as {
      jobs?: Record<
        string,
        { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }
      >;
    };
    const checkout = workflow.jobs?.[jobId]?.steps?.find((step) =>
      step.uses?.toLowerCase().startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["fetch-depth"], file).toBe(0);
  }
});
