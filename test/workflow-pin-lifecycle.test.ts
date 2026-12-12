import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { YAML } from "bun";

const root = join(import.meta.dir, "..");
const configuredBaseRef = process.env.PIN_LIFECYCLE_BASE_REF?.trim();
const githubBaseRef = process.env.GITHUB_BASE_REF?.trim();
const cutoverRuntimePin = "ae067eac2d10b0a95116798d9f85f250efa9def4";
const reusableActivationRuntimePin = "dce5d1017eae75c72d10b36ab8cea3203a0f1e02";
const legacyReusablePin = "cb87d67788bfdca3adb9b3558772abff2b589f1c";
const legacyReusableActionPin = "72b9760b632243a805129a132894abf62246d1dc";
const requiredActionWorkflows = [
  ".github/workflows/claude.yml",
  ".github/workflows/claude-review.yml",
] as const;
const repositoryReference = "cityofstars-UniApp/claude-code-action";
const repositoryReferenceLower = repositoryReference.toLowerCase();
const actionRefPattern =
  /^cityofstars-UniApp\/claude-code-action@([0-9a-f]{40})$/i;
const callerRefPattern =
  /^cityofstars-UniApp\/claude-code-action\/(\.github\/workflows\/[^@\s]+)@([0-9a-f]{40})$/i;
const repositoryPinPattern =
  /cityofstars-UniApp\/claude-code-action(?:@|\/\.github\/workflows\/[^@\s`|]+@)([0-9a-f]{40})/gi;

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

function actionPins(source: string): string[] {
  const refs = pinReferences(source).filter(({ kind }) => kind === "action");
  expect(refs.length).toBeGreaterThan(0);
  return refs.map(({ pin }) => pin);
}

function onePin(kind: PinReference["kind"]): string {
  const files =
    kind === "action"
      ? [
          ".github/workflows/claude.yml",
          ".github/workflows/claude-review.yml",
          "examples/claude.yml",
        ]
      : [
          ".github/workflows/agent-reusable-acceptance.yml",
          "examples/agent-run.yml",
        ];
  const all = files.flatMap((file) =>
    pinReferences(read(file))
      .filter((reference) => reference.kind === kind)
      .map(({ pin }) => pin),
  );
  expect(all.length).toBeGreaterThan(0);
  expect(new Set(all.map((pin) => pin.toLowerCase())).size).toBe(1);
  return all[0]!.toLowerCase();
}

function callerReferences(source: string): PinReference[] {
  return pinReferences(source).filter(({ kind }) => kind === "caller");
}

function localWorkflowReferences(source: string): string[] {
  return usesValues(YAML.parse(source)).filter((value) =>
    /^\.\/\.github\/workflows\/[^@\s]+$/.test(value),
  );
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

test("direct Action callers use the cutover runtime and the legacy reusable pair is explicit", () => {
  const runtimePin = onePin("action");
  expect(runtimePin).toBe(cutoverRuntimePin);
  for (const file of requiredActionWorkflows) {
    expect(actionPins(read(file)), file).not.toHaveLength(0);
  }
  expect(actionPins(read("examples/claude.yml"))).toEqual([cutoverRuntimePin]);
  const caller = callerReferences(read("examples/agent-run.yml"))[0];
  expect(caller?.pin).toBe(legacyReusablePin);
  expect(caller?.workflowPath).toBe(".github/workflows/agent-run.yml");
  const acceptanceCaller = callerReferences(
    read(".github/workflows/agent-reusable-acceptance.yml"),
  )[0];
  expect(acceptanceCaller?.pin).toBe(legacyReusablePin);
  expect(acceptanceCaller?.workflowPath).toBe(
    ".github/workflows/agent-run.yml",
  );
  const legacyWorkflow = git([
    "show",
    `${legacyReusablePin}:${caller!.workflowPath}`,
  ]);
  expect(new Set(actionPins(legacyWorkflow))).toEqual(
    new Set([legacyReusableActionPin]),
  );
  expectPinnedCommit(legacyReusablePin, "legacy reusable workflow pin");
  expectPinnedCommit(legacyReusableActionPin, "legacy reusable Action pin");
  expect(runtimePin).toMatch(/^[0-9a-f]{40}$/);
  expectPinnedCommit(runtimePin, "runtime pin");
  for (const required of [
    "action.yml",
    "src/entrypoints/run.ts",
    "src/managed-agent.ts",
    "config/flows/comment.yml",
    "config/flows/pr-review.yml",
    "flows/prompts/comment-reply.md",
    "flows/prompts/pr-review.md",
  ]) {
    expect(() =>
      git(["cat-file", "-e", `${runtimePin}:${required}`]),
    ).not.toThrow();
  }
});

test("the event-routed reusable bridge uses the activation runtime and preserves its legacy interface", () => {
  const source = read(".github/workflows/agent-run.yml");
  const workflow = YAML.parse(source) as {
    readonly on?: {
      readonly workflow_call?: {
        readonly inputs?: Record<string, any>;
      };
    };
    readonly jobs?: Record<
      string,
      {
        readonly permissions?: Record<string, unknown>;
        readonly steps?: readonly {
          readonly id?: string;
          readonly uses?: string;
          readonly with?: Record<string, unknown>;
        }[];
      }
    >;
  };
  expect(new Set(actionPins(source))).toEqual(
    new Set([reusableActivationRuntimePin]),
  );
  expectPinnedCommit(
    reusableActivationRuntimePin,
    "reusable activation runtime pin",
  );
  for (const required of [
    "action.yml",
    "src/entrypoints/run.ts",
    "src/flows/trigger-router.ts",
    "config/flows/comment.yml",
    "config/flows/pr-review.yml",
  ]) {
    expect(() =>
      git(["cat-file", "-e", `${reusableActivationRuntimePin}:${required}`]),
    ).not.toThrow();
  }
  const inputs = workflow.on?.workflow_call?.inputs ?? {};
  expect(inputs.prompt).toMatchObject({ required: false, default: "" });
  expect(inputs.flow_id).toMatchObject({ required: false, default: "" });
  expect(inputs.publication_concurrency_key).toMatchObject({
    required: false,
    default: "",
  });
  expect(workflow.jobs?.["agent-run"]?.permissions).toMatchObject({
    contents: "read",
    issues: "write",
    "pull-requests": "write",
  });
  for (const step of workflow.jobs?.["agent-run"]?.steps ?? []) {
    if (!["claude", "codex", "codebuddy"].includes(step.id ?? "")) continue;
    expect(step.uses).toBe(
      `cityofstars-UniApp/claude-code-action@${reusableActivationRuntimePin}`,
    );
    expect(step.with?.flow_id).toBe("${{ steps.route.outputs.flow }}");
    expect(step.with?.publication_concurrency_key).toBe(
      "${{ inputs.publication_concurrency_key }}",
    );
    expect(step.with?.prompt).toBeUndefined();
  }
});

test("pinned reusable caller interface and internal pins are consistent", () => {
  const caller = callerReferences(read("examples/agent-run.yml"))[0];
  expect(caller?.pin).toBe(legacyReusablePin);
  const acceptanceCaller = callerReferences(
    read(".github/workflows/agent-reusable-acceptance.yml"),
  )[0];
  expect(acceptanceCaller).toEqual(caller);
  const targetText = git([
    "show",
    `${legacyReusablePin}:${caller!.workflowPath}`,
  ]);
  const target = YAML.parse(targetText) as {
    readonly on?: {
      readonly workflow_call?: {
        readonly inputs?: Record<string, unknown>;
      };
    };
    readonly jobs?: Record<
      string,
      {
        readonly permissions?: Record<string, unknown>;
        readonly steps?: readonly {
          readonly uses?: string;
          readonly with?: Record<string, unknown>;
        }[];
      }
    >;
  };
  const callerJob = YAML.parse(read("examples/agent-run.yml")) as {
    readonly jobs?: Record<string, { readonly with?: Record<string, unknown> }>;
  };
  const callerInputs = Object.keys(callerJob.jobs?.agent?.with ?? {});
  const targetInputs = Object.keys(target.on?.workflow_call?.inputs ?? {});
  for (const input of callerInputs) expect(targetInputs).toContain(input);
  expect(targetInputs).toContain("prompt");
  expect(target.jobs?.["agent-run"]?.permissions).toMatchObject({
    contents: "read",
    "pull-requests": "read",
  });
  expect(new Set(actionPins(targetText))).toEqual(
    new Set([legacyReusableActionPin]),
  );
});

test("documentation and enabled callers activate one v2 runtime atomically", () => {
  const runtimePin = onePin("action");
  expect(runtimePin).toBe(cutoverRuntimePin);
  expect(onePin("caller")).toBe(legacyReusablePin);

  for (const file of [
    ".github/workflows/claude.yml",
    ".github/workflows/claude-review.yml",
    "examples/claude.yml",
    "flows/README.md",
    "docs/workflows/claude.md",
    "docs/workflows/claude-review.md",
    "docs/workflows/pr-review-multi.md",
  ]) {
    const source = read(file);
    expect(source, file).not.toMatch(/flow_id:\s*pr-review-multi\b/);
    for (const stale of [legacyReusablePin, legacyReusableActionPin]) {
      expect(source, `${file} contains stale pin ${stale}`).not.toContain(
        stale,
      );
    }
  }
  for (const file of trackedYamlFiles()) {
    expect(read(file), file).not.toMatch(/flow_id:\s*pr-review-multi\b/);
  }

  type CallerStep = {
    readonly uses?: string;
    readonly with?: Record<string, unknown>;
  };
  type CallerJob = {
    readonly if?: unknown;
    readonly concurrency?: {
      readonly group?: string;
      readonly "cancel-in-progress"?: boolean;
    };
    readonly steps?: readonly CallerStep[];
  };
  const workflowFiles = trackedYamlFiles().filter((file) =>
    file.startsWith(".github/workflows/"),
  );
  for (const file of workflowFiles) {
    const workflow = YAML.parse(read(file)) as {
      readonly concurrency?: CallerJob["concurrency"];
      readonly jobs?: Record<string, CallerJob>;
    };
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      const concurrency = job.concurrency ?? workflow.concurrency;
      for (const step of job.steps ?? []) {
        if (step.with?.flow_id !== "pr-review") continue;
        expect(
          step.with.publication_concurrency_key,
          `${file}:${jobName}`,
        ).toBe(concurrency?.group);
        expect(concurrency?.["cancel-in-progress"], `${file}:${jobName}`).toBe(
          false,
        );
      }
    }
  }

  for (const path of [
    "docs/workflows/claude.md",
    "docs/workflows/claude-review.md",
    "docs/workflows/pr-review-multi.md",
  ]) {
    const pins = [...read(path).matchAll(repositoryPinPattern)].map((match) =>
      match[1]!.toLowerCase(),
    );
    if (pins.length > 0)
      expect(new Set(pins), path).toEqual(new Set([runtimePin]));
  }
  const reusableDocsPins = [
    ...read("docs/workflows/agent-run.md").matchAll(repositoryPinPattern),
  ].map((match) => match[1]!.toLowerCase());
  expect(new Set(reusableDocsPins)).toEqual(
    new Set([
      reusableActivationRuntimePin,
      legacyReusablePin,
      legacyReusableActionPin,
    ]),
  );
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
  const runtimePin = onePin("action");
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
  const runtimePin = onePin("action");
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
  const runtimePin = onePin("action");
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
  const runtimePin = onePin("action");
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
