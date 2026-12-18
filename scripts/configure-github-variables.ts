import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  callerVariablePaths,
  collectWorkflowVariables,
} from "./workflow-variables";
import { actionRepository } from "./agent-caller-paths";
import {
  buildInteractiveDefinitions,
  runInteractiveConfiguration,
  type InteractiveRepositoryChoice,
} from "./interactive-variable-config";

export interface VariableDefinition {
  name: string;
  description: string;
  suggestedValue?: string;
}

export type VariableDecision =
  | { action: "skip"; reason: "explicit" | "keep" | "unset" }
  | { action: "set"; value: string };

export type OrganizationVisibility = "all" | "private" | "selected";

export type VariableTarget =
  | { kind: "repository"; repo: string }
  | {
      kind: "organization";
      org: string;
      visibility: OrganizationVisibility;
      repos?: string;
    };

export interface VariableTargetOptions {
  repo?: string;
  org?: string;
  visibility?: string;
  repos?: string;
}

const legacyCiVariables = {
  AGENT_PR_CI_WORKFLOW_NAME: {
    description:
      "Optional CI workflow name for direct review or the former combined caller. Split callers already use CI All.",
  },
  AGENT_PR_CI_WORKFLOW_PATH: {
    description:
      "Optional CI workflow path for direct review or the former combined caller. Split callers already use .github/workflows/ci-all.yml.",
  },
};

const variableHelp: Record<string, Omit<VariableDefinition, "name">> = {
  ...legacyCiVariables,
  AGENT_BACKEND: {
    description:
      "Backend selector: Default (empty, currently Codex), codex or codebuddy.",
  },
  CODEBUDDY_MODEL: {
    description:
      "Native CodeBuddy CN model ID. Defaults to deepseek-v4.1-flash.",
    suggestedValue: "deepseek-v4.1-flash",
  },
  CODEBUDDY_INTERNET_ENVIRONMENT: {
    description:
      "CodeBuddy network environment. Domestic CodeBuddy uses internal.",
    suggestedValue: "internal",
  },
  CODEX_MAIN_MODEL: {
    description:
      "Codex main model as provider/model. Defaults to the OpenCode DeepSeek model.",
    suggestedValue: "opencode/deepseek-v4.1-flash",
  },
  CODEX_SUBAGENT_MODEL: {
    description:
      "Codex subagent model as provider/model. Required; defaults to the OpenCode DeepSeek model.",
    suggestedValue: "opencode/deepseek-v4.1-flash",
  },
  AGENT_TIMEOUT_SECONDS: {
    description:
      "Optional positive task timeout in seconds. Empty uses the default deadline.",
  },
  AGENT_DIAGNOSTIC_MODE: {
    description:
      "Managed runner diagnostics: summary records commands and bounded output tails; full also keeps native JSONL.",
    suggestedValue: "summary",
  },
  AGENT_MAX_PARALLEL_NODES: {
    description:
      "Maximum simultaneously running declarative workflow nodes. Integer from 1 to 8; 1 preserves serial execution.",
    suggestedValue: "1",
  },
};

export async function discoverWorkflowVariables(
  root = resolve(import.meta.dir, ".."),
  callersOnly = false,
): Promise<string[]> {
  const directory = resolve(root, ".github/workflows");
  const files = callersOnly
    ? []
    : (await readdir(directory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
        .map((entry) => entry.name)
        .sort()
        .map((file) => resolve(directory, file));
  const variables = new Set(callersOnly ? Object.keys(legacyCiVariables) : []);
  for (const file of [
    ...files,
    ...callerVariablePaths.map((path) => resolve(root, path)),
  ]) {
    const yaml = await readFile(file, "utf8");
    for (const reference of collectWorkflowVariables(yaml)) {
      variables.add(reference.variable);
    }
  }
  return [...variables].sort();
}

export function buildVariableDefinitions(
  names: readonly string[],
): VariableDefinition[] {
  return names.map((name) => ({
    name,
    description:
      variableHelp[name]?.description ??
      "Variable discovered in .github/workflows. Set it only if the referenced workflow needs it.",
    ...(variableHelp[name]?.suggestedValue === undefined
      ? {}
      : { suggestedValue: variableHelp[name]!.suggestedValue }),
  }));
}

export function resolveVariableAnswer(
  answer: string,
  currentValue: string | undefined,
  suggestedValue: string | undefined,
): VariableDecision {
  const value = answer.trim();
  if (value === ":skip") return { action: "skip", reason: "explicit" };
  if (value === ":empty") return { action: "set", value: "" };
  if (value !== "") return { action: "set", value };
  if (currentValue !== undefined) return { action: "skip", reason: "keep" };
  if (suggestedValue !== undefined) {
    return { action: "set", value: suggestedValue };
  }
  return { action: "skip", reason: "unset" };
}

function parseVisibility(value: string | undefined): OrganizationVisibility {
  if (value === "all" || value === "private" || value === "selected") {
    return value;
  }
  throw new Error(
    "--visibility must be all, private, or selected when --org is used",
  );
}

export function buildVariableTarget(
  options: VariableTargetOptions,
  defaultRepo?: string,
): VariableTarget {
  if (options.repo && options.org) {
    throw new Error("--repo and --org are mutually exclusive");
  }
  if (options.org) {
    const repos = options.repos?.trim();
    const visibility = options.visibility
      ? parseVisibility(options.visibility)
      : repos
        ? "selected"
        : undefined;
    if (!visibility) {
      throw new Error(
        "--org requires --visibility <all|private|selected> or --repos <repositories>",
      );
    }
    if (visibility === "selected" && !repos) {
      throw new Error("--visibility selected requires --repos");
    }
    if (visibility !== "selected" && repos) {
      throw new Error("--repos can only be used with org visibility selected");
    }
    return {
      kind: "organization",
      org: options.org,
      visibility,
      ...(repos ? { repos } : {}),
    };
  }
  if (options.visibility || options.repos) {
    throw new Error("--visibility and --repos require --org");
  }
  const repo = options.repo ?? defaultRepo;
  if (!repo) throw new Error("Unable to determine the target repository");
  return { kind: "repository", repo };
}

export function variableListArguments(target: VariableTarget): string[] {
  return target.kind === "repository"
    ? ["variable", "list", "--repo", target.repo, "--json", "name,value"]
    : ["variable", "list", "--org", target.org, "--json", "name,value"];
}

export function secretSetArguments(repo: string, name: string): string[] {
  return ["secret", "set", name, "--repo", repo];
}

export function variableSetArguments(
  target: VariableTarget,
  name: string,
  value: string,
): string[] {
  const args = ["variable", "set", name, "--body", value];
  if (target.kind === "repository") {
    return [...args, "--repo", target.repo];
  }
  args.push("--org", target.org, "--visibility", target.visibility);
  if (target.visibility === "selected") {
    args.push("--repos", target.repos!);
  }
  return args;
}

interface GhResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runGh(args: string[]): GhResult {
  let child: ReturnType<typeof Bun.spawnSync>;
  try {
    child = Bun.spawnSync(["gh", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
  } catch (error) {
    throw new Error(
      `Unable to start GitHub CLI (gh): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    status: child.exitCode,
    stdout: child.stdout?.toString() ?? "",
    stderr: child.stderr?.toString() ?? "",
  };
}

function runGhChecked(args: string[]): string {
  const result = runGh(args);
  if (result.status !== 0) {
    throw new Error(
      `gh ${args.join(" ")} failed:\n${result.stderr.trim() || "unknown error"}`,
    );
  }
  return result.stdout.trim();
}

function runGhCheckedWithInput(args: string[], input: string): string {
  const child = Bun.spawnSync(["gh", ...args], {
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0) {
    throw new Error(
      `gh ${args.join(" ")} failed:\n${child.stderr?.toString().trim() || "unknown error"}`,
    );
  }
  return child.stdout?.toString().trim() ?? "";
}

function resolveRepository(repoOption: string | undefined): string {
  if (repoOption) return repoOption;
  return runGhChecked([
    "repo",
    "view",
    "--json",
    "nameWithOwner",
    "--jq",
    ".nameWithOwner",
  ]);
}

function existingVariables(target: VariableTarget): Map<string, string> {
  const result = runGh(variableListArguments(target));
  if (result.status !== 0) {
    throw new Error(
      `Unable to list ${target.kind} variables:\n${result.stderr.trim() || "unknown error"}`,
    );
  }
  const parsed: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(parsed)) {
    throw new Error("gh variable list returned an unexpected response");
  }
  const variables = new Map<string, string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const name = record.name;
    const value = record.value;
    if (typeof name === "string" && typeof value === "string") {
      variables.set(name, value);
    }
  }
  return variables;
}

interface OrganizationRepository {
  name: string;
  archived: boolean;
}

function interactiveOrganization(org: string | undefined): {
  org: string;
  currentRepo: string;
} {
  const currentRepo = resolveRepository(undefined);
  const currentOrg = currentRepo.split("/")[0];
  if (!currentOrg)
    throw new Error("Unable to determine the current organization");
  if (org && org !== currentOrg) {
    throw new Error(
      "--interactive only supports the organization that owns the current repository",
    );
  }
  const resolved = runGhChecked([
    "api",
    `orgs/${currentOrg}`,
    "--jq",
    ".login",
  ]);
  return { org: resolved, currentRepo };
}

function organizationRepositories(org: string): OrganizationRepository[] {
  const output = runGhChecked([
    "repo",
    "list",
    org,
    "--limit",
    "1000",
    "--json",
    "nameWithOwner,isArchived",
  ]);
  const parsed: unknown = JSON.parse(output);
  if (!Array.isArray(parsed)) {
    throw new Error("gh repo list returned an unexpected response");
  }
  const repositories: OrganizationRepository[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.nameWithOwner !== "string") continue;
    repositories.push({
      name: record.nameWithOwner,
      archived: record.isArchived === true,
    });
  }
  return repositories.sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

function interactiveRepositoryChoices(
  repositories: readonly OrganizationRepository[],
  currentRepo: string,
  requested: string | undefined,
): InteractiveRepositoryChoice[] {
  const known = new Set(repositories.map(({ name }) => name));
  const requestedNames = requested
    ? requested
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
    : [];
  const unknown = requestedNames.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `--repos names repositories outside the organization: ${unknown.join(", ")}`,
    );
  }
  const selected = new Set(
    requestedNames.length > 0
      ? requestedNames
      : known.has(currentRepo)
        ? [currentRepo]
        : [],
  );
  return repositories.map((repository) => ({
    ...repository,
    selected: selected.has(repository.name),
  }));
}

function selectDefinitions(
  definitions: readonly VariableDefinition[],
  only: string | undefined,
): VariableDefinition[] {
  if (!only) return [...definitions];
  const requested = new Set(
    only
      .split(",")
      .map((name) => name.trim().toUpperCase())
      .filter(Boolean),
  );
  const known = new Set(definitions.map(({ name }) => name));
  const unknown = [...requested].filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `--only names unknown workflow variables: ${unknown.join(", ")}`,
    );
  }
  return definitions.filter(({ name }) => requested.has(name));
}

function printHelp(): void {
  console.log(`Usage: bun run vars:configure [options]

Interactively set GitHub Actions variables discovered in .github/workflows.
API keys are secrets, not variables, and are not handled here.

Target options:
  -R, --repo <owner/name>  Repository target. Defaults to the current gh repository.
      --org <organization> Organization target.
      --visibility <scope> Organization visibility: all, private, or selected.
      --repos <names>      Comma-separated repositories for visibility selected.

Other options:
      --only <names>       Comma-separated subset to configure.
      --dry-run            Ask for values and print the plan without changing GitHub.
  -i, --interactive        Configure organization variables in a local browser UI.
      --no-open            Do not auto-open the browser in interactive mode.

Interactive mode is limited to the organization that owns the current
repository. Use --repos to pre-select repositories; the browser can change the
selection. It writes repository-level variables to every selected repository.
  -h, --help               Show this help.

Prompt behavior:
  Enter                 Keep an existing value, apply a suggestion, or skip.
  :skip                 Leave the variable unchanged.
  :empty                Set the variable to an empty string.

Organization variables are inherited by repositories unless an environment or
repository variable with the same name overrides them.
`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      repo: { type: "string", short: "R" },
      org: { type: "string" },
      visibility: { type: "string" },
      repos: { type: "string" },
      only: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      interactive: { type: "boolean", short: "i", default: false },
      "no-open": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    printHelp();
    return;
  }

  const callersOnly = Boolean(
    values.org ||
      values.interactive ||
      (values.repo &&
        values.repo.toLowerCase() !== actionRepository.toLowerCase()),
  );
  const allNames = await discoverWorkflowVariables(undefined, callersOnly);
  const definitions = selectDefinitions(
    buildVariableDefinitions(allNames),
    values.only,
  );
  if (definitions.length === 0) {
    throw new Error("No workflow variables were discovered.");
  }

  if (values.interactive) {
    if (values.repo) {
      throw new Error(
        "--repo is not supported with --interactive; select organization repositories in the browser",
      );
    }
    if (values.visibility && values.visibility !== "selected") {
      throw new Error(
        "--interactive only supports organization visibility selected",
      );
    }
    console.log(
      "GitHub Actions variables are non-secret. Keep API keys in repository secrets.",
    );
    const organization = interactiveOrganization(values.org);
    const repositories = interactiveRepositoryChoices(
      organizationRepositories(organization.org),
      organization.currentRepo,
      values.repos,
    );
    if (repositories.length === 0) {
      throw new Error("The organization has no repositories to configure");
    }
    const targetLabel = `Organization: ${organization.org} (repository variables)`;
    console.log(targetLabel);
    console.log(
      "Select the repositories that should each receive the configured repository variables.",
    );
    const existing = existingVariables({
      kind: "repository",
      repo: organization.currentRepo,
    });
    const result = await runInteractiveConfiguration({
      targetLabel,
      organization: organization.org,
      repositories,
      dryRun: values["dry-run"],
      definitions: buildInteractiveDefinitions(definitions, existing),
      openBrowser: !values["no-open"],
      applyUpdate: (name, value, selectedRepositories) => {
        for (const repo of selectedRepositories) {
          runGhChecked(
            variableSetArguments({ kind: "repository", repo }, name, value),
          );
        }
        return `${name} updated for ${selectedRepositories.join(", ")}`;
      },
      applySecret: (name, value, selectedRepositories) => {
        for (const repo of selectedRepositories) {
          runGhCheckedWithInput(secretSetArguments(repo, name), value);
        }
        return `${name} updated for ${selectedRepositories.join(", ")}`;
      },
    });
    console.log(result.message);
    return;
  }

  let defaultRepo: string | undefined;
  if (!values.org && !values.repo) {
    defaultRepo = values["dry-run"]
      ? "<current gh repository>"
      : resolveRepository(undefined);
  }
  const target = buildVariableTarget(
    {
      repo: values.repo,
      org: values.org,
      visibility: values.visibility,
      repos: values.repos,
    },
    defaultRepo,
  );

  console.log(
    "GitHub Actions variables are non-secret. Keep API keys in repository secrets.",
  );
  const targetLabel =
    target.kind === "organization"
      ? `Organization: ${target.org} (visibility: ${target.visibility}${
          target.repos ? `; repositories: ${target.repos}` : ""
        })`
      : `Repository: ${target.repo}`;
  console.log(targetLabel);
  if (target.kind === "organization") {
    console.log(
      "Repository or environment variables with the same name override organization variables.",
    );
  }

  const existing = values["dry-run"]
    ? new Map<string, string>()
    : existingVariables(target);

  const readline = createInterface({ input, output });
  const updates: { definition: VariableDefinition; value: string }[] = [];
  try {
    for (const definition of definitions) {
      const current = existing.get(definition.name);
      console.log(`\n${definition.name}`);
      console.log(`  ${definition.description}`);
      console.log(
        `  Current: ${
          current === undefined
            ? "not set"
            : current === ""
              ? "<empty>"
              : current
        }`,
      );
      if (definition.suggestedValue !== undefined) {
        console.log(`  Suggested when unset: ${definition.suggestedValue}`);
      }
      const answer = await readline.question(
        "  Value (Enter keeps/defaults/skips, :skip, :empty): ",
      );
      const decision = resolveVariableAnswer(
        answer,
        current,
        definition.suggestedValue,
      );
      if (decision.action === "set") {
        updates.push({ definition, value: decision.value });
        console.log(
          `  Planned: ${decision.value === "" ? "<empty>" : decision.value}`,
        );
      } else {
        console.log(`  Skipped (${decision.reason}).`);
      }
    }

    if (updates.length === 0) {
      console.log("\nNo variable changes selected.");
      return;
    }

    console.log("\nChanges:");
    for (const { definition, value } of updates) {
      console.log(`  ${definition.name}=${value === "" ? "<empty>" : value}`);
    }
    if (values["dry-run"]) {
      console.log("\nDry run complete. No GitHub changes were made.");
      return;
    }

    const confirmation = await readline.question("Apply these changes? [y/N] ");
    if (!/^y(?:es)?$/i.test(confirmation.trim())) {
      console.log("Cancelled. No GitHub changes were made.");
      return;
    }
    for (const { definition, value } of updates) {
      runGhChecked(variableSetArguments(target, definition.name, value));
      console.log(`Set ${definition.name}.`);
    }
    console.log(`\nUpdated ${updates.length} ${target.kind} variable(s).`);
  } finally {
    readline.close();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
