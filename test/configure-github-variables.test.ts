import { expect, test } from "bun:test";
import {
  buildVariableDefinitions,
  buildVariableTarget,
  discoverWorkflowVariables,
  resolveVariableAnswer,
  variableListArguments,
  variableSetArguments,
} from "../scripts/configure-github-variables";
import { repositoryRoot } from "../scripts/generate-docs";

test("discovers repository workflow variables with operator descriptions", async () => {
  const names = await discoverWorkflowVariables(repositoryRoot);
  expect(names).toContain("AGENT_BACKEND");
  expect(names).toContain("CODEX_MAIN_MODEL");
  expect(names).toContain("CODEX_SUBAGENT_MODEL");
  expect(names).toContain("CLAUDE_MAIN_MODEL");
  expect(names).toContain("CLAUDE_SUBAGENT_MODEL");

  expect(names).toEqual([...names].sort());

  const definitions = buildVariableDefinitions(names);
  expect(definitions.find(({ name }) => name === "AGENT_BACKEND")).toEqual({
    name: "AGENT_BACKEND",
    description:
      "Default backend: claude, codex, or codebuddy. Empty also selects codex.",
    suggestedValue: "codex",
  });
  expect(
    definitions.find(({ name }) => name === "CODEX_MAIN_MODEL")?.suggestedValue,
  ).toBe("allin-ai/gpt-6.2-sol");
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
