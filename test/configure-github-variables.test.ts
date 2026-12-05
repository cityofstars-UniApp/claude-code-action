import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildVariableDefinitions,
  buildVariableTarget,
  discoverWorkflowVariables,
  resolveVariableAnswer,
  secretSetArguments,
  variableListArguments,
  variableSetArguments,
} from "../scripts/configure-github-variables";
import {
  buildActionModelChoices,
  buildCodeBuddyCnModelChoices,
  buildInteractiveDefinitions,
  interactivePageResponse,
  loadCcSwitchModelChoices,
  parseCcSwitchModelChoices,
  renderInteractivePage,
  resolveInteractiveValues,
  resolveInteractiveSecrets,
  resolveSelectedRepositories,
} from "../scripts/interactive-variable-config";
import { repositoryRoot } from "../scripts/generate-docs";

test("discovers repository workflow variables with operator descriptions", async () => {
  const names = await discoverWorkflowVariables(repositoryRoot);
  expect(names).toContain("AGENT_BACKEND");
  expect(names).toContain("CODEX_MAIN_MODEL");
  expect(names).toContain("CODEX_SUBAGENT_MODEL");
  expect(names).toContain("CLAUDE_MAIN_MODEL");
  expect(names).toContain("CLAUDE_SUBAGENT_MODEL");
  expect(names).toContain("AGENT_PR_REVIEW_CONTEXT");

  expect(names).toEqual([...names].sort());

  const definitions = buildVariableDefinitions(names);
  expect(definitions.find(({ name }) => name === "AGENT_BACKEND")).toEqual({
    name: "AGENT_BACKEND",
    description:
      "Backend selector: Default (empty, currently Codex), claude, codex, or codebuddy.",
  });
  expect(
    definitions.find(({ name }) => name === "CODEX_MAIN_MODEL")?.suggestedValue,
  ).toBe("opencode/deepseek-v4.1-flash");
  expect(
    definitions.find(({ name }) => name === "AGENT_PR_REVIEW_CONTEXT"),
  ).toEqual({
    name: "AGENT_PR_REVIEW_CONTEXT",
    description:
      "Managed PR review context: diff keeps the existing prompt-only review; repository adds read-only head/base snapshots and fixed context tools.",
    suggestedValue: "diff",
  });
});

test("interactive configuration offers only the supported PR context modes", () => {
  const [definition] = buildInteractiveDefinitions(
    [
      {
        name: "AGENT_PR_REVIEW_CONTEXT",
        description: "PR context",
        suggestedValue: "diff",
      },
    ],
    new Map(),
  );
  expect(definition).toMatchObject({
    input: "select",
    allowCustom: false,
    suggestedValue: "diff",
    source: "Managed PR review context selector",
  });
  expect(definition?.options).toEqual([
    {
      value: "diff",
      label: "Diff only (default, prompt-contained diff)",
      source: "workflow",
    },
    {
      value: "repository",
      label: "Repository (read-only head/base/review snapshots)",
      source: "workflow",
    },
  ]);
});

test("unknown workflow variables receive a safe generic description", () => {
  const [definition] = buildVariableDefinitions(["FUTURE_SETTING"]);
  expect(definition).toEqual({
    name: "FUTURE_SETTING",
    description:
      "Variable discovered in .github/workflows. Set it only if the referenced workflow needs it.",
  });
  expect(definition?.suggestedValue).toBeUndefined();
});

test("prompt answers distinguish keep, skip, defaults, empty and values", () => {
  expect(resolveVariableAnswer("", "existing", "default")).toEqual({
    action: "skip",
    reason: "keep",
  });
  expect(resolveVariableAnswer(":skip", "existing", "default")).toEqual({
    action: "skip",
    reason: "explicit",
  });
  expect(resolveVariableAnswer("", undefined, "default")).toEqual({
    action: "set",
    value: "default",
  });
  expect(resolveVariableAnswer("", undefined, undefined)).toEqual({
    action: "skip",
    reason: "unset",
  });
  expect(resolveVariableAnswer(":empty", "existing", undefined)).toEqual({
    action: "set",
    value: "",
  });
  expect(resolveVariableAnswer(" codex ", "existing", undefined)).toEqual({
    action: "set",
    value: "codex",
  });
});

test("repository and organization targets produce safe gh arguments", () => {
  expect(buildVariableTarget({ repo: "owner/repo" })).toEqual({
    kind: "repository",
    repo: "owner/repo",
  });
  expect(buildVariableTarget({}, "owner/current")).toEqual({
    kind: "repository",
    repo: "owner/current",
  });

  const organization = buildVariableTarget({
    org: "example-org",
    repos: "repo-a,repo-b",
  });
  expect(organization).toEqual({
    kind: "organization",
    org: "example-org",
    visibility: "selected",
    repos: "repo-a,repo-b",
  });
  expect(variableListArguments(organization)).toEqual([
    "variable",
    "list",
    "--org",
    "example-org",
    "--json",
    "name,value",
  ]);
  expect(variableSetArguments(organization, "AGENT_BACKEND", "codex")).toEqual([
    "variable",
    "set",
    "AGENT_BACKEND",
    "--body",
    "codex",
    "--org",
    "example-org",
    "--visibility",
    "selected",
    "--repos",
    "repo-a,repo-b",
  ]);
  expect(secretSetArguments("owner/repo", "CODEX_MAIN_API_KEY")).toEqual([
    "secret",
    "set",
    "CODEX_MAIN_API_KEY",
    "--repo",
    "owner/repo",
  ]);
});

test("organization targets require an explicit safe visibility", () => {
  expect(() => buildVariableTarget({ org: "example-org" })).toThrow(
    "--org requires --visibility",
  );
  expect(() =>
    buildVariableTarget({ org: "example-org", visibility: "selected" }),
  ).toThrow("--visibility selected requires --repos");
  expect(() =>
    buildVariableTarget({
      repo: "owner/repo",
      org: "example-org",
      visibility: "all",
    }),
  ).toThrow("--repo and --org are mutually exclusive");
  expect(() =>
    buildVariableTarget({ repo: "owner/repo", visibility: "all" }),
  ).toThrow("--visibility and --repos require --org");
});

test("interactive choices separate Action catalog models by backend protocol", () => {
  const choices = buildActionModelChoices();
  expect(choices).toContainEqual({
    value: "allin-ai/gpt-6.2-sol",
    label: "GPT-6.2 Sol (Allin AI) [allin-ai/gpt-6.2-sol]",
    protocols: ["responses"],
    source: "action",
  });
  expect(choices).toContainEqual({
    value: "opencode/deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash (OpenCode Go) [opencode/deepseek-v4.1-flash]",
    protocols: ["responses", "messages"],
    source: "action",
  });

  const definitions = buildInteractiveDefinitions(
    [
      { name: "AGENT_BACKEND", description: "backend" },
      { name: "CODEX_MAIN_MODEL", description: "codex" },
      { name: "CLAUDE_MAIN_MODEL", description: "claude" },
    ],
    new Map(),
    choices,
    [
      {
        value: "ccs-opencode/deepseek-v4.1-flash",
        label: "Local DeepSeek [ccs-opencode/deepseek-v4.1-flash]",
        source: "cc-switch",
      },
    ],
  );
  expect(definitions[0]?.options).toContainEqual({
    value: "",
    label: "Default (currently Codex)",
    source: "workflow",
  });
  expect(definitions[1]?.input).toBe("select");
  expect(definitions[1]?.allowCustom).toBe(false);
  expect(definitions[1]?.secretName).toBe("CODEX_MAIN_API_KEY");
  expect(definitions[1]?.options.map(({ value }) => value)).toEqual([
    "allin-ai/gpt-6.2-sol",
    "ccs-opencode/deepseek-v4.1-flash",
    "opencode/deepseek-v4.1-flash",
  ]);
  expect(definitions[2]?.options.map(({ value }) => value)).toEqual([
    "ccs-opencode/deepseek-v4.1-flash",
    "opencode/deepseek-v4.1-flash",
  ]);
});

test("CC Switch catalog parsing is optional and local-only", async () => {
  const parsed = parseCcSwitchModelChoices({
    models: [
      { slug: "ccs-openai/gpt-6.2-sol", display_name: "Local GPT" },
      { slug: "ccs-openai/gpt-6.2-sol", display_name: "Duplicate" },
      { model: "ignored" },
    ],
  });
  expect(parsed).toEqual([
    {
      value: "ccs-openai/gpt-6.2-sol",
      label: "Local GPT [ccs-openai/gpt-6.2-sol] (CC Switch local)",
      source: "cc-switch",
    },
  ]);

  const root = mkdtempSync(join(tmpdir(), "cc-switch-catalog-"));
  try {
    const path = join(root, "catalog.json");
    writeFileSync(path, JSON.stringify({ models: [{ slug: "local/model" }] }));
    expect(await loadCcSwitchModelChoices(path)).toMatchObject({
      path,
      choices: [{ value: "local/model", source: "cc-switch" }],
    });
    expect(
      await loadCcSwitchModelChoices(join(root, "missing.json")),
    ).toMatchObject({
      choices: [],
      warning: "catalog file not found",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("interactive values apply only submitted variables and trim whitespace", () => {
  const definitions = buildInteractiveDefinitions(
    [
      {
        name: "AGENT_BACKEND",
        description: "backend",
        suggestedValue: "codex",
      },
      {
        name: "CODEX_MAIN_MODEL",
        description: "model",
        suggestedValue: "allin-ai/gpt-6.2-sol",
      },
      { name: "AGENT_ARGS", description: "args" },
      {
        name: "AGENT_CONFIG",
        description: "config",
        suggestedValue: "must-not-be-applied",
      },
    ],
    new Map([["AGENT_BACKEND", "codex"]]),
  );
  expect(
    resolveInteractiveValues(definitions, [
      { name: "AGENT_BACKEND", value: " codex " },
      {
        name: "CODEX_MAIN_MODEL",
        value: " opencode/deepseek-v4.1-flash ",
      },
      { name: "AGENT_ARGS", value: "   " },
    ]),
  ).toEqual([
    { name: "AGENT_BACKEND", value: "codex" },
    { name: "CODEX_MAIN_MODEL", value: "opencode/deepseek-v4.1-flash" },
    { name: "AGENT_ARGS", value: "" },
  ]);
});

test("interactive values reject invalid request shapes", () => {
  const definitions = buildInteractiveDefinitions(
    [{ name: "AGENT_ARGS", description: "args" }],
    new Map(),
  );
  expect(() => resolveInteractiveValues(definitions, null)).toThrow(
    "values must be an array",
  );
  expect(() =>
    resolveInteractiveValues(definitions, [
      { name: "UNKNOWN", value: "value" },
    ]),
  ).toThrow("Unknown interactive variable: UNKNOWN");
  expect(() =>
    resolveInteractiveValues(definitions, [
      { name: "AGENT_ARGS", value: "first" },
      { name: "AGENT_ARGS", value: "second" },
    ]),
  ).toThrow("Duplicate interactive variable: AGENT_ARGS");
  expect(() =>
    resolveInteractiveValues(definitions, [{ name: "AGENT_ARGS", value: 42 }]),
  ).toThrow("Interactive variable value must be a string: AGENT_ARGS");
});

test("interactive page injects state safely", () => {
  const page = renderInteractivePage(
    "<script>const state=__STATE_JSON__; const token='__TOKEN__';</script>",
    {
      targetLabel: "Organization: example-org (selected repositories)",
      organization: "example-org",
      repositories: [
        { name: "example-org/repo", archived: false, selected: true },
      ],
      dryRun: true,
      actionCatalogCount: 2,
      ccSwitch: { path: "local.json", count: 1 },
      definitions: [],
    },
    "secret-token",
  );
  expect(page).not.toContain("__STATE_JSON__");
  expect(page).not.toContain("__TOKEN__");
  expect(page).toContain("secret-token");
  expect(page).toContain("Organization: example-org");
});

test("interactive page is served as HTML with restrictive browser headers", async () => {
  const response = interactivePageResponse("<html><body>ok</body></html>");
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("content-security-policy")).toContain(
    "default-src 'none'",
  );
  expect(await response.text()).toBe("<html><body>ok</body></html>");
});

test("organization repository selection is required and restricted to known repos", () => {
  const repositories = [
    { name: "example-org/a", archived: false, selected: false },
    { name: "example-org/b", archived: true, selected: false },
  ];
  expect(
    resolveSelectedRepositories(repositories, [
      "example-org/b",
      "example-org/a",
      "example-org/a",
    ]),
  ).toEqual(["example-org/a", "example-org/b"]);
  expect(() => resolveSelectedRepositories(repositories, [])).toThrow(
    "Select at least one",
  );
  expect(() =>
    resolveSelectedRepositories(repositories, ["other-org/repo"]),
  ).toThrow("Unknown organization repository");
});

test("interactive page wires repository selection and backend-dependent variables", () => {
  const html = readFileSync(
    join(repositoryRoot, "scripts", "configure-github-variables.html"),
    "utf8",
  );
  expect(html).toContain("form.requestSubmit()");
  expect(html).toContain("function updateBackendFields()");
  expect(html).toContain("definition.backend");
  expect(html).toContain(
    "!definition.backend || definition.backend === backend",
  );
  expect(html).toContain("const values = fields");
  expect(html).toContain("selectedRepositories()");
  expect(html).toContain('call("/api/apply", {');
  expect(html).toContain("values,");
  expect(html).toContain("repositories,");
  expect(html).toContain("secrets,");
  expect(html).toContain("Close session");
  expect(html).not.toContain('applyButton.textContent = "Done"');
  expect(html).toContain("applyButton.disabled = false;");
  expect(html).toContain('secretControl.type = "password"');
  expect(html).toContain("name: definition.secretName");
  expect(html).not.toContain("decisions");
  expect(html).not.toContain('mode: "set"');
  expect(html).toContain("valueControl.name = definition.name;");
  expect(html).toContain("grid-template-columns: 20px minmax(0, 1fr)");
});

test("backend-specific interactive variables carry backend ownership", () => {
  const definitions = buildInteractiveDefinitions(
    [
      { name: "AGENT_BACKEND", description: "backend" },
      { name: "CODEX_MAIN_MODEL", description: "codex model" },
      { name: "CLAUDE_MAIN_MODEL", description: "claude model" },
      { name: "CODEBUDDY_MODEL", description: "codebuddy model" },
      {
        name: "CODEBUDDY_INTERNET_ENVIRONMENT",
        description: "codebuddy network environment",
      },
    ],
    new Map(),
  );
  expect(definitions.map(({ name, backend }) => ({ name, backend }))).toEqual([
    { name: "AGENT_BACKEND", backend: undefined },
    { name: "CODEX_MAIN_MODEL", backend: "codex" },
    { name: "CLAUDE_MAIN_MODEL", backend: "claude" },
    { name: "CODEBUDDY_MODEL", backend: "codebuddy" },
    { name: "CODEBUDDY_INTERNET_ENVIRONMENT", backend: "codebuddy" },
  ]);
});

test("interactive values ignore variables owned by inactive backends", () => {
  const variableDefinitions = [
    { name: "AGENT_BACKEND", description: "backend" },
    {
      name: "CODEBUDDY_INTERNET_ENVIRONMENT",
      description: "codebuddy network environment",
      suggestedValue: "internal",
      currentValue: "existing",
    },
  ];
  const defaultDefinitions = buildInteractiveDefinitions(
    variableDefinitions,
    new Map(),
  );
  expect(
    resolveInteractiveValues(defaultDefinitions, [
      { name: "AGENT_BACKEND", value: "" },
      {
        name: "CODEBUDDY_INTERNET_ENVIRONMENT",
        value: "internal",
      },
    ]),
  ).toEqual([{ name: "AGENT_BACKEND", value: "" }]);
  expect(
    resolveInteractiveValues(defaultDefinitions, [
      {
        name: "CODEBUDDY_INTERNET_ENVIRONMENT",
        value: "internal",
      },
    ]),
  ).toEqual([]);

  for (const backend of ["codex", "claude"] as const) {
    const definitions = buildInteractiveDefinitions(
      variableDefinitions,
      new Map([["AGENT_BACKEND", backend]]),
    );
    expect(
      resolveInteractiveValues(definitions, [
        { name: "AGENT_BACKEND", value: backend },
        {
          name: "CODEBUDDY_INTERNET_ENVIRONMENT",
          value: "internal",
        },
      ]),
    ).toEqual([{ name: "AGENT_BACKEND", value: backend }]);
  }

  const currentClaude = buildInteractiveDefinitions(
    variableDefinitions,
    new Map([["AGENT_BACKEND", "claude"]]),
  );
  expect(
    resolveInteractiveValues(currentClaude, [
      {
        name: "CODEBUDDY_INTERNET_ENVIRONMENT",
        value: "internal",
      },
    ]),
  ).toEqual([]);

  const codebuddyBackend = buildInteractiveDefinitions(
    variableDefinitions,
    new Map([["AGENT_BACKEND", "codebuddy"]]),
  );
  expect(
    resolveInteractiveValues(codebuddyBackend, [
      { name: "AGENT_BACKEND", value: "codebuddy" },
      {
        name: "CODEBUDDY_INTERNET_ENVIRONMENT",
        value: "internal",
      },
    ]),
  ).toEqual([
    { name: "AGENT_BACKEND", value: "codebuddy" },
    { name: "CODEBUDDY_INTERNET_ENVIRONMENT", value: "internal" },
  ]);
});

test("CodeBuddy CN choices include the current domestic CLI catalog", () => {
  const choices = buildCodeBuddyCnModelChoices();
  expect(choices).toHaveLength(17);
  expect(choices).toContainEqual({
    value: "deepseek-v4.1-flash",
    label: "DeepSeek-V4.1-Flash",
    source: "codebuddy-cn",
  });
  for (const id of [
    "hy4free",
    "glm-5.3",
    "kimi-k3.1-pro",
    "minimax-m3.1-flash",
    "step-5-preview",
    "mimo-v2.6-pro",
  ]) {
    expect(choices.some(({ value }) => value === id)).toBe(true);
  }

  const [definition] = buildInteractiveDefinitions(
    [
      {
        name: "CODEBUDDY_MODEL",
        description: "CodeBuddy model",
        suggestedValue: "deepseek-v4.1-flash",
      },
    ],
    new Map(),
  );
  expect(definition?.input).toBe("select");
  expect(definition?.allowCustom).toBe(false);
  expect(definition?.secretName).toBe("CODEBUDDY_API_KEY");
  expect(definition?.options).toHaveLength(17);
  expect(definition?.source).toContain("17 domestic CodeBuddy models");
});

test("interactive secrets are restricted to visible model roles", () => {
  const definitions = buildInteractiveDefinitions(
    [
      { name: "AGENT_BACKEND", description: "backend" },
      { name: "CODEX_MAIN_MODEL", description: "codex main" },
      { name: "CODEX_SUBAGENT_MODEL", description: "codex sub" },
      { name: "CODEBUDDY_MODEL", description: "codebuddy" },
    ],
    new Map(),
  );
  expect(
    resolveInteractiveSecrets(definitions, [
      { name: "CODEX_MAIN_API_KEY", value: " main-key " },
      { name: "CODEBUDDY_API_KEY", value: "codebuddy-key" },
      { name: "CODEX_SUBAGENT_API_KEY", value: "" },
    ]),
  ).toEqual([
    { name: "CODEX_MAIN_API_KEY", value: "main-key" },
    { name: "CODEBUDDY_API_KEY", value: "codebuddy-key" },
  ]);
  expect(() =>
    resolveInteractiveSecrets(definitions, [
      { name: "GITHUB_TOKEN", value: "not-allowed" },
    ]),
  ).toThrow("Unknown interactive secret");
});
