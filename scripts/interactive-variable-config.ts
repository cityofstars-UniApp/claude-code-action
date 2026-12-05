import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import actionCatalog from "../src/providers/model-catalog.json";
import codebuddyCnModels from "./codebuddy-cn-models.json";

export type ManagedSecretName =
  | "CODEX_MAIN_API_KEY"
  | "CODEX_SUBAGENT_API_KEY"
  | "CLAUDE_MAIN_API_KEY"
  | "CLAUDE_SUBAGENT_API_KEY"
  | "CODEBUDDY_API_KEY";

export type AgentBackend = "codex" | "claude" | "codebuddy";

export interface InteractiveVariableDefinition {
  name: string;
  description: string;
  suggestedValue?: string;
  currentValue?: string;
  input: "text" | "select";
  allowCustom: boolean;
  options: readonly { value: string; label: string; source: string }[];
  placeholder?: string;
  source?: string;
  backend?: AgentBackend;
  secretName?: ManagedSecretName;
}

export type InteractiveDecisionMode = "default" | "set" | "empty" | "skip";

export interface InteractiveDecision {
  name: string;
  mode: InteractiveDecisionMode;
  value?: string;
}

export interface InteractiveSecretUpdate {
  name: ManagedSecretName;
  value: string;
}

export interface InteractiveUpdate {
  name: string;
  value: string;
}

export interface InteractiveRepositoryChoice {
  name: string;
  archived: boolean;
  selected: boolean;
}

export interface InteractiveConfigState {
  targetLabel: string;
  organization: string;
  repositories: readonly InteractiveRepositoryChoice[];
  dryRun: boolean;
  actionCatalogCount: number;
  ccSwitch: {
    path: string;
    count: number;
    warning?: string;
  };
  definitions: readonly InteractiveVariableDefinition[];
}

export interface ActionModelChoice {
  value: string;
  label: string;
  protocols: readonly ("responses" | "messages")[];
  source: "action";
}

export interface CodeBuddyCnModelChoice {
  value: string;
  label: string;
  source: "codebuddy-cn";
}

export interface LocalModelChoice {
  value: string;
  label: string;
  source: "cc-switch";
}

type ModelChoice =
  | ActionModelChoice
  | LocalModelChoice
  | CodeBuddyCnModelChoice;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function buildActionModelChoices(
  value: unknown = actionCatalog,
): ActionModelChoice[] {
  const catalog = record(value);
  const models = record(catalog?.models);
  if (!models) return [];
  const choices: ActionModelChoice[] = [];
  for (const [reference, raw] of Object.entries(models)) {
    const model = record(raw);
    const protocols = Array.isArray(model?.protocols)
      ? model.protocols.filter(
          (protocol): protocol is "responses" | "messages" =>
            protocol === "responses" || protocol === "messages",
        )
      : [];
    if (protocols.length === 0) continue;
    const metadata = record(model?.responsesModel);
    const display = stringValue(metadata?.display_name) ?? reference;
    choices.push({
      value: reference,
      label: display + " [" + reference + "]",
      protocols,
      source: "action",
    });
  }
  return choices.sort((left, right) => left.value.localeCompare(right.value));
}

export function buildCodeBuddyCnModelChoices(
  value: unknown = codebuddyCnModels,
): CodeBuddyCnModelChoice[] {
  const root = record(value);
  if (!Array.isArray(root?.models)) return [];
  const choices: CodeBuddyCnModelChoice[] = [];
  const seen = new Set<string>();
  for (const raw of root.models) {
    const model = record(raw);
    const id = stringValue(model?.value);
    const label = stringValue(model?.label);
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    choices.push({ value: id, label, source: "codebuddy-cn" });
  }
  return choices.sort((left, right) => left.value.localeCompare(right.value));
}

export function parseCcSwitchModelChoices(value: unknown): LocalModelChoice[] {
  const root = record(value);
  if (!Array.isArray(root?.models)) return [];
  const choices: LocalModelChoice[] = [];
  const seen = new Set<string>();
  for (const raw of root.models) {
    const model = record(raw);
    const slug = stringValue(model?.slug);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const display =
      stringValue(model?.display_name) ??
      stringValue(model?.description) ??
      slug;
    choices.push({
      value: slug,
      label: display + " [" + slug + "] (CC Switch local)",
      source: "cc-switch",
    });
  }
  return choices.sort((left, right) => left.value.localeCompare(right.value));
}

export async function loadCcSwitchModelChoices(
  path = process.env.CC_SWITCH_MODEL_CATALOG ||
    join(homedir(), ".codex", "cc-switch-model-catalog.json"),
): Promise<{
  path: string;
  choices: LocalModelChoice[];
  warning?: string;
}> {
  try {
    const text = await readFile(path, "utf8");
    const choices = parseCcSwitchModelChoices(JSON.parse(text));
    if (choices.length === 0) {
      return { path, choices, warning: "the file has no model entries" };
    }
    return { path, choices };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { path, choices: [], warning: "catalog file not found" };
    }
    return {
      path,
      choices: [],
      warning:
        "could not read the local catalog: " +
        (error instanceof Error ? error.message : String(error)),
    };
  }
}

function mergeOptions(
  primary: readonly ModelChoice[],
  secondary: readonly LocalModelChoice[],
): { value: string; label: string; source: string }[] {
  const merged = new Map<
    string,
    { value: string; label: string; source: string }
  >();
  for (const option of [...primary, ...secondary]) {
    if (merged.has(option.value)) continue;
    merged.set(option.value, {
      value: option.value,
      label: option.label,
      source: option.source,
    });
  }
  return [...merged.values()].sort((left, right) =>
    left.value.localeCompare(right.value),
  );
}

function modelOptionsFor(
  name: string,
  actionChoices: readonly ActionModelChoice[],
  localChoices: readonly LocalModelChoice[],
): { value: string; label: string; source: string }[] {
  let protocol: "responses" | "messages" | undefined;
  if (name.startsWith("CODEX_")) protocol = "responses";
  if (name.startsWith("CLAUDE_")) protocol = "messages";
  const action = protocol
    ? actionChoices.filter((choice) => choice.protocols.includes(protocol))
    : [];
  return mergeOptions(action, localChoices);
}

function backendForVariable(name: string): AgentBackend | undefined {
  if (name.startsWith("CODEX_")) return "codex";
  if (name.startsWith("CLAUDE_")) return "claude";
  if (name.startsWith("CODEBUDDY_")) return "codebuddy";
  return undefined;
}

export function buildInteractiveDefinitions(
  definitions: readonly {
    name: string;
    description: string;
    suggestedValue?: string;
  }[],
  current: ReadonlyMap<string, string>,
  actionChoices: readonly ActionModelChoice[] = buildActionModelChoices(),
  localChoices: readonly LocalModelChoice[] = [],
): InteractiveVariableDefinition[] {
  return definitions.map((definition) => {
    const currentValue = current.get(definition.name);
    const backend = backendForVariable(definition.name);
    const base = {
      ...definition,
      ...(backend === undefined ? {} : { backend }),
      ...(currentValue === undefined ? {} : { currentValue }),
    };
    if (definition.name === "AGENT_BACKEND") {
      return {
        ...base,
        input: "select" as const,
        allowCustom: false,
        options: [
          { value: "", label: "Default (currently Codex)", source: "workflow" },
          { value: "codex", label: "Codex", source: "workflow" },
          { value: "claude", label: "Claude", source: "workflow" },
          { value: "codebuddy", label: "CodeBuddy", source: "workflow" },
        ],
        source: "Supported backend selector",
      };
    }
    if (definition.name === "CODEBUDDY_MODEL") {
      const codebuddyChoices = buildCodeBuddyCnModelChoices();
      const options = mergeOptions(codebuddyChoices, localChoices);
      if (
        currentValue !== undefined &&
        currentValue !== "" &&
        !options.some((option) => option.value === currentValue)
      ) {
        options.push({
          value: currentValue,
          label: currentValue + " (current GitHub value)",
          source: "github",
        });
      }
      return {
        ...base,
        input: "select" as const,
        allowCustom: false,
        options,
        source:
          codebuddyChoices.length +
          " domestic CodeBuddy models from the installed CodeBuddy CN CLI",
        secretName: modelSecretName(definition.name),
      };
    }
    if (definition.name.endsWith("_MODEL")) {
      const options = modelOptionsFor(
        definition.name,
        actionChoices,
        localChoices,
      );
      if (
        currentValue !== undefined &&
        currentValue !== "" &&
        !options.some((option) => option.value === currentValue)
      ) {
        options.push({
          value: currentValue,
          label: currentValue + " (current GitHub value)",
          source: "github",
        });
      }
      return {
        ...base,
        input: "select" as const,
        allowCustom: false,
        options,
        source:
          options.length > 0
            ? "Action catalog and local CC Switch suggestions"
            : "No matching catalog entry; add one to the Action catalog first",
        secretName: modelSecretName(definition.name),
      };
    }
    return {
      ...base,
      input: "text" as const,
      allowCustom: true,
      options: [],
      source: "Workflow variable",
    };
  });
}

export function resolveSelectedRepositories(
  available: readonly InteractiveRepositoryChoice[],
  selected: unknown,
): string[] {
  if (!Array.isArray(selected)) {
    throw new Error("repositories must be an array");
  }
  const known = new Set(available.map(({ name }) => name));
  const selectedNames: string[] = [];
  const seen = new Set<string>();
  for (const value of selected) {
    if (typeof value !== "string" || !known.has(value)) {
      throw new Error("Unknown organization repository in selection");
    }
    if (seen.has(value)) continue;
    seen.add(value);
    selectedNames.push(value);
  }
  if (selectedNames.length === 0) {
    throw new Error("Select at least one organization repository");
  }
  return selectedNames.sort();
}

function modelSecretName(name: string): ManagedSecretName | undefined {
  switch (name) {
    case "CODEX_MAIN_MODEL":
      return "CODEX_MAIN_API_KEY";
    case "CODEX_SUBAGENT_MODEL":
      return "CODEX_SUBAGENT_API_KEY";
    case "CLAUDE_MAIN_MODEL":
      return "CLAUDE_MAIN_API_KEY";
    case "CLAUDE_SUBAGENT_MODEL":
      return "CLAUDE_SUBAGENT_API_KEY";
    case "CODEBUDDY_MODEL":
      return "CODEBUDDY_API_KEY";
    default:
      return undefined;
  }
}

export function resolveInteractiveSecrets(
  definitions: readonly InteractiveVariableDefinition[],
  input: unknown,
): InteractiveSecretUpdate[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error("secrets must be an array");
  const allowed = new Set(
    definitions
      .map(({ secretName }) => secretName)
      .filter((name): name is ManagedSecretName => name !== undefined),
  );
  const seen = new Set<string>();
  const updates: InteractiveSecretUpdate[] = [];
  for (const raw of input) {
    const recordValue = record(raw);
    const name = stringValue(recordValue?.name);
    const value =
      typeof recordValue?.value === "string" ? recordValue.value.trim() : "";
    if (!name || !allowed.has(name as ManagedSecretName)) {
      throw new Error("Unknown interactive secret");
    }
    if (seen.has(name))
      throw new Error("Duplicate interactive secret: " + name);
    seen.add(name);
    if (!value) continue;
    updates.push({ name: name as ManagedSecretName, value });
  }
  return updates;
}

export function resolveInteractiveDecisions(
  definitions: readonly InteractiveVariableDefinition[],
  decisions: readonly InteractiveDecision[],
): InteractiveUpdate[] {
  const known = new Set(definitions.map(({ name }) => name));
  const byName = new Map<string, InteractiveDecision>();
  for (const decision of decisions) {
    if (!known.has(decision.name)) {
      throw new Error("Unknown interactive variable: " + decision.name);
    }
    if (byName.has(decision.name)) {
      throw new Error("Duplicate interactive variable: " + decision.name);
    }
    byName.set(decision.name, decision);
  }
  const backendDefinition = definitions.find(
    ({ name }) => name === "AGENT_BACKEND",
  );
  const backendDecision = byName.get("AGENT_BACKEND");
  const configuredBackend =
    backendDecision?.mode === "set" || backendDecision?.mode === "empty"
      ? (backendDecision.value ?? "").trim()
      : (
          backendDefinition?.currentValue ??
          backendDefinition?.suggestedValue ??
          ""
        ).trim();
  const selectedBackend = configuredBackend || "codex";
  const updates: InteractiveUpdate[] = [];
  for (const definition of definitions) {
    if (
      definition.backend !== undefined &&
      definition.backend !== selectedBackend
    ) {
      continue;
    }
    const decision = byName.get(definition.name);
    const mode = decision?.mode ?? "default";
    if (mode === "skip") continue;
    if (mode === "empty") {
      updates.push({ name: definition.name, value: "" });
      continue;
    }
    if (mode === "set") {
      updates.push({
        name: definition.name,
        value: (decision?.value ?? "").trim(),
      });
      continue;
    }
    if (mode !== "default") {
      throw new Error("Unknown interactive mode for " + definition.name);
    }
    if (definition.currentValue !== undefined) continue;
    if (definition.suggestedValue !== undefined) {
      updates.push({
        name: definition.name,
        value: definition.suggestedValue,
      });
    }
  }
  return updates;
}

function responseJson(status: number, value: unknown): Response {
  return Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export function interactivePageResponse(html: string): Response {
  return new Response(html, {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}

export function renderInteractivePage(
  html: string,
  state: InteractiveConfigState,
  token: string,
): string {
  const stateJson = JSON.stringify(state).replaceAll("<", "\\u003c");
  return html.replace("__STATE_JSON__", stateJson).replace("__TOKEN__", token);
}

function authorized(request: Request, token: string): boolean {
  if (request.headers.get("authorization") !== "Bearer " + token) return false;
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
}

function launchBrowser(url: string): boolean {
  try {
    let command: string;
    let args: string[];
    if (process.platform === "win32") {
      command = "cmd.exe";
      args = ["/c", "start", "", url];
    } else if (process.platform === "darwin") {
      command = "open";
      args = [url];
    } else {
      command = "xdg-open";
      args = [url];
    }
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function runInteractiveConfiguration(options: {
  targetLabel: string;
  organization: string;
  repositories: readonly InteractiveRepositoryChoice[];
  dryRun: boolean;
  definitions: readonly InteractiveVariableDefinition[];
  actionChoices?: readonly ActionModelChoice[];
  ccSwitchPath?: string;
  openBrowser?: boolean;
  applyUpdate: (
    name: string,
    value: string,
    repositories: readonly string[],
  ) => string;
  applySecret: (
    name: ManagedSecretName,
    value: string,
    repositories: readonly string[],
  ) => string;
}): Promise<{ message: string; updates: readonly InteractiveUpdate[] }> {
  const local = await loadCcSwitchModelChoices(options.ccSwitchPath);
  const actionChoices = options.actionChoices ?? buildActionModelChoices();
  const state: InteractiveConfigState = {
    targetLabel: options.targetLabel,
    organization: options.organization,
    repositories: options.repositories,
    dryRun: options.dryRun,
    actionCatalogCount: actionChoices.length,
    ccSwitch: {
      path: local.path,
      count: local.choices.length,
      ...(local.warning ? { warning: local.warning } : {}),
    },
    definitions: options.definitions,
  };
  const htmlTemplate = await readFile(
    join(import.meta.dir, "configure-github-variables.html"),
    "utf8",
  );
  const token = randomBytes(32).toString("hex");
  let resolveDone!: (result: {
    message: string;
    updates: readonly InteractiveUpdate[];
  }) => void;
  const done = new Promise<{
    message: string;
    updates: readonly InteractiveUpdate[];
  }>((resolve) => {
    resolveDone = resolve;
  });
  let settled = false;
  let appliedUpdates = 0;
  let appliedSecrets = 0;
  const appliedRepositories = new Set<string>();
  let server: ReturnType<typeof Bun.serve>;
  const timeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    resolveDone({
      message:
        appliedUpdates > 0 || appliedSecrets > 0
          ? `Interactive configuration timed out after applying ${appliedUpdates} variable(s) and ${appliedSecrets} secret(s) to ${appliedRepositories.size} repositor${appliedRepositories.size === 1 ? "y" : "ies"}.`
          : "Interactive configuration timed out. No GitHub changes were made.",
      updates: [],
    });
    void server.stop(true);
  }, 30 * 60_000);
  const finish = (result: {
    message: string;
    updates: readonly InteractiveUpdate[];
  }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    resolveDone(result);
    setTimeout(() => void server.stop(true), 100);
  };
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 512 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/session/" + token) {
        return interactivePageResponse(
          renderInteractivePage(htmlTemplate, state, token),
        );
      }
      if (
        request.method !== "POST" ||
        (url.pathname !== "/api/apply" && url.pathname !== "/api/cancel")
      ) {
        return responseJson(404, { error: "Not found" });
      }
      if (!authorized(request, token)) {
        return responseJson(401, { error: "Unauthorized" });
      }
      if (url.pathname === "/api/cancel") {
        const message =
          appliedUpdates > 0 || appliedSecrets > 0
            ? `Session closed after applying ${appliedUpdates} variable(s) and ${appliedSecrets} secret(s) to ${appliedRepositories.size} repositor${appliedRepositories.size === 1 ? "y" : "ies"}.`
            : "Session closed. No GitHub changes were made.";
        finish({ message, updates: [] });
        return responseJson(200, { message });
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return responseJson(400, { error: "Invalid JSON" });
      }
      const bodyRecord = record(body);
      const decisions = bodyRecord?.decisions;
      if (!Array.isArray(decisions)) {
        return responseJson(400, { error: "decisions must be an array" });
      }
      try {
        const selectedRepositories = resolveSelectedRepositories(
          options.repositories,
          bodyRecord?.repositories,
        );
        const updates = resolveInteractiveDecisions(
          options.definitions,
          decisions as InteractiveDecision[],
        );
        const secrets = resolveInteractiveSecrets(
          options.definitions,
          bodyRecord?.secrets,
        );
        if (updates.length === 0 && secrets.length === 0) {
          return responseJson(200, {
            message: "No variable or secret changes selected.",
          });
        }
        const variableLines = updates.map(
          ({ name, value }) => name + "=" + (value === "" ? "<empty>" : value),
        );
        const secretLines = secrets.map(({ name }) => name + "=<updated>");
        if (options.dryRun) {
          const message =
            "Dry run complete. Planned changes:\n" +
            [...variableLines, ...secretLines].join("\n") +
            "\nRepositories: " +
            selectedRepositories.join(", ");
          return responseJson(200, { message });
        }
        for (const update of updates) {
          options.applyUpdate(update.name, update.value, selectedRepositories);
        }
        for (const secret of secrets) {
          options.applySecret(secret.name, secret.value, selectedRepositories);
        }
        appliedUpdates += updates.length;
        appliedSecrets += secrets.length;
        for (const repository of selectedRepositories) {
          appliedRepositories.add(repository);
        }
        const message =
          "Updated " +
          updates.length +
          " variable(s) and " +
          secrets.length +
          " secret(s) for " +
          selectedRepositories.length +
          " repositor" +
          (selectedRepositories.length === 1 ? "y" : "ies") +
          ".\n" +
          [...variableLines, ...secretLines].join("\n") +
          "\nRepositories: " +
          selectedRepositories.join(", ");
        return responseJson(200, { message });
      } catch (error) {
        return responseJson(400, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
  const url = "http://127.0.0.1:" + server.port + "/session/" + token;
  console.log("Interactive variable configurator: " + url);
  if (options.openBrowser !== false && !launchBrowser(url)) {
    console.log("Open the URL above in a browser.");
  }
  console.log(
    "This server listens only on 127.0.0.1. API key fields stay local and are written through gh to selected repositories.",
  );
  return await done;
}
