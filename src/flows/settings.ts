import {
  readActionInput,
  type ActionInputs,
} from "../../base-action/src/action-inputs";
import { z } from "zod";
import {
  repositorySettingsSchema,
  type AgentBackend,
  type RepositorySettings,
} from "./schema";

export const DEFAULT_FLOW_TIMEOUT_SECONDS = 1_800;
export const DEFAULT_MAX_PARALLEL_NODES = 1;
export const MAX_PARALLEL_NODES = 8;

export interface RepositorySettingInput {
  readonly field: keyof RepositorySettings;
  readonly inputs: readonly string[];
  readonly defaultValue: string;
  readonly description: string;
}

export const REPOSITORY_SETTING_INPUTS: readonly RepositorySettingInput[] =
  Object.freeze([
    {
      field: "backend",
      inputs: Object.freeze(["agent_backend"]),
      defaultValue: "codex",
      description: "Managed backend selection.",
    },
    {
      field: "mainModel",
      inputs: Object.freeze([
        "codex_main_model",
        "claude_main_model",
        "model (codebuddy)",
      ]),
      defaultValue: "empty",
      description:
        "Main model role, selected through the active backend input.",
    },
    {
      field: "subagentModel",
      inputs: Object.freeze([
        "codex_subagent_model",
        "claude_subagent_model",
        "model (codebuddy, inherited)",
      ]),
      defaultValue: "empty",
      description:
        "Subagent model role, selected through the active backend input.",
    },
    {
      field: "timeoutSeconds",
      inputs: Object.freeze(["timeout_seconds"]),
      defaultValue: String(DEFAULT_FLOW_TIMEOUT_SECONDS),
      description: "Deadline shared by the initial run and any resume turn.",
    },
    {
      field: "diagnosticMode",
      inputs: Object.freeze(["diagnostic_mode"]),
      defaultValue: "summary",
      description: "Managed diagnostic capture level.",
    },
    {
      field: "maxParallelNodes",
      inputs: Object.freeze(["max_parallel_nodes"]),
      defaultValue: String(DEFAULT_MAX_PARALLEL_NODES),
      description: "Maximum simultaneously running workflow nodes.",
    },
  ]);

export class RepositorySettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositorySettingsError";
  }
}

function read(inputs: ActionInputs, name: string): string | undefined {
  return readActionInput(inputs, name).value?.trim();
}

function nullableSelection(value: string | undefined): string | null {
  return value && value.length > 0 ? value : null;
}

function parseBackend(inputs: ActionInputs): AgentBackend {
  const backend = read(inputs, "agent_backend") ?? "codex";
  if (
    backend === "codex" ||
    backend === "claude" ||
    backend === "codebuddy" ||
    backend === "fake"
  ) {
    return backend;
  }
  throw new RepositorySettingsError(
    `agent_backend must be codex, claude, codebuddy, or fake: ${backend}`,
  );
}

function parseTimeout(inputs: ActionInputs): number {
  const raw = read(inputs, "timeout_seconds");
  if (raw === undefined) return DEFAULT_FLOW_TIMEOUT_SECONDS;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new RepositorySettingsError(
      "timeout_seconds must be a positive integer",
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new RepositorySettingsError(
      "timeout_seconds must be a positive safe integer",
    );
  }
  return value;
}

function parseMaxParallelNodes(inputs: ActionInputs): number {
  const raw = read(inputs, "max_parallel_nodes");
  if (raw === undefined) return DEFAULT_MAX_PARALLEL_NODES;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new RepositorySettingsError(
      "max_parallel_nodes must be an integer from 1 to 8",
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_PARALLEL_NODES) {
    throw new RepositorySettingsError(
      "max_parallel_nodes must be an integer from 1 to 8",
    );
  }
  return value;
}

function parseDiagnosticMode(inputs: ActionInputs): "summary" | "full" {
  const value = read(inputs, "diagnostic_mode") ?? "summary";
  if (value === "summary" || value === "full") return value;
  throw new RepositorySettingsError("diagnostic_mode must be summary or full");
}

function parseModelRoles(
  inputs: ActionInputs,
  backend: AgentBackend,
): {
  readonly mainModel: string | null;
  readonly subagentModel: string | null;
} {
  if (backend === "codebuddy") {
    const model = nullableSelection(read(inputs, "model"));
    return { mainModel: model, subagentModel: model };
  }
  if (backend === "fake") {
    const model = nullableSelection(read(inputs, "model"));
    if (model !== null && model !== "fake/local") {
      throw new RepositorySettingsError(
        "Fake backend model must be fake/local",
      );
    }
    for (const name of [
      "codex_main_model",
      "codex_subagent_model",
      "claude_main_model",
      "claude_subagent_model",
    ]) {
      if (nullableSelection(read(inputs, name)) !== null) {
        throw new RepositorySettingsError(
          "Fake backend does not accept provider model inputs",
        );
      }
    }
    return { mainModel: "fake/local", subagentModel: "fake/local" };
  }
  return {
    mainModel: nullableSelection(read(inputs, `${backend}_main_model`)),
    subagentModel: nullableSelection(read(inputs, `${backend}_subagent_model`)),
  };
}

function formatValidationError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export function parseRepositorySettings(
  inputs: ActionInputs,
): RepositorySettings {
  const backend = parseBackend(inputs);
  const models = parseModelRoles(inputs, backend);
  const parsed = repositorySettingsSchema.safeParse({
    backend,
    ...models,
    timeoutSeconds: parseTimeout(inputs),
    diagnosticMode: parseDiagnosticMode(inputs),
    maxParallelNodes: parseMaxParallelNodes(inputs),
  });
  if (!parsed.success) {
    throw new RepositorySettingsError(formatValidationError(parsed.error));
  }
  return Object.freeze(parsed.data);
}
