import catalogJson from "./model-catalog.json";

export type ModelBackend = "codex" | "claude";
export type ModelProtocol = "responses" | "messages";

export interface CodexModelMetadata {
  readonly slug: string;
  readonly display_name: string;
  readonly context_window: number;
  apply_patch_tool_type?: unknown;
  readonly [key: string]: unknown;
}

export interface ResolvedModel {
  readonly reference: string;
  readonly provider: string;
  readonly model: string;
  readonly protocol: ModelProtocol;
  readonly endpoint: string;
  readonly sessionHeader?: "opencode";
  readonly metadata?: CodexModelMetadata;
}

export interface ResolvedModelPair {
  readonly protocol: ModelProtocol;
  readonly main: ResolvedModel;
  readonly sub: ResolvedModel;
  readonly single: boolean;
}

export type ModelRoutingMode = "single" | "direct-dual" | "gateway";

export interface ModelRoutingDecision {
  readonly mode: ModelRoutingMode;
  readonly gateway: boolean;
  readonly mainKey: string;
  readonly subKey: string;
}

export interface MessagesModelRoute {
  readonly model: string;
  readonly baseUrl: string;
  readonly sessionHeader?: "opencode";
}

interface ProviderProtocolConfig {
  readonly baseUrl: string;
}

interface ProviderConfig {
  readonly protocols: Readonly<Record<ModelProtocol, ProviderProtocolConfig>>;
  readonly sessionHeader?: "opencode";
}

interface ModelConfig {
  readonly provider: string;
  readonly model: string;
  readonly protocols: readonly ModelProtocol[];
  readonly responsesModel?: CodexModelMetadata;
}

interface ModelCatalog {
  readonly providers: Readonly<Record<string, ProviderConfig>>;
  readonly models: Readonly<Record<string, ModelConfig>>;
}

const supportedProtocols = new Set<ModelProtocol>(["responses", "messages"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(
  value: unknown,
  description: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${description} must be an object`);
  return value;
}

function requireString(value: unknown, description: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${description} must be a non-empty string`);
  }
  return value;
}

function requireHttpsBaseUrl(value: unknown, description: string): string {
  const baseUrl = requireString(value, description);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`${description} must be a valid HTTPS URL`);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${description} must be a clean HTTPS URL`);
  }
  return baseUrl;
}

function validateProvider(providerId: string, value: unknown): ProviderConfig {
  const provider = requireRecord(value, `Provider ${providerId}`);
  const protocols = requireRecord(
    provider.protocols,
    `Provider ${providerId}.protocols`,
  );
  const responses = requireRecord(
    protocols.responses,
    `Provider ${providerId}.protocols.responses`,
  );
  const messages = requireRecord(
    protocols.messages,
    `Provider ${providerId}.protocols.messages`,
  );
  const sessionHeader = provider.sessionHeader;
  if (sessionHeader !== undefined && sessionHeader !== "opencode") {
    throw new Error(`Provider ${providerId} has an unsupported session header`);
  }
  return {
    protocols: {
      responses: {
        baseUrl: requireHttpsBaseUrl(
          responses.baseUrl,
          `Provider ${providerId} Responses base URL`,
        ),
      },
      messages: {
        baseUrl: requireHttpsBaseUrl(
          messages.baseUrl,
          `Provider ${providerId} Messages base URL`,
        ),
      },
    },
    ...(sessionHeader === "opencode" ? { sessionHeader } : {}),
  };
}

function validateResponsesMetadata(
  reference: string,
  value: unknown,
  model: string,
): CodexModelMetadata {
  const metadata = requireRecord(value, `Model ${reference}.responsesModel`);
  if (
    requireString(metadata.slug, `Model ${reference} slug`) !== model ||
    !requireString(metadata.display_name, `Model ${reference} display_name`) ||
    typeof metadata.context_window !== "number" ||
    !Number.isSafeInteger(metadata.context_window) ||
    metadata.context_window <= 0
  ) {
    throw new Error(`Model ${reference} has invalid Responses metadata`);
  }
  return {
    supported_reasoning_levels: [],
    shell_type: "unified_exec",
    visibility: "list",
    supported_in_api: true,
    priority: 0,
    support_verbosity: false,
    truncation_policy: { mode: "tokens", limit: 10_000 },
    experimental_supported_tools: [],
    base_instructions:
      "You are a coding assistant. Follow the task instructions and use the available tools to complete the task.",
    ...metadata,
    slug: model,
    tool_mode: "direct",
    multi_agent_version: "v1",
    prefer_websockets: false,
    use_responses_lite: false,
  } as unknown as CodexModelMetadata;
}

function validateModel(
  reference: string,
  value: unknown,
  providers: Readonly<Record<string, ProviderConfig>>,
): ModelConfig {
  const model = requireRecord(value, `Model ${reference}`);
  const provider = requireString(model.provider, `Model ${reference} provider`);
  const modelId = requireString(model.model, `Model ${reference} model`);
  if (reference !== `${provider}/${modelId}`) {
    throw new Error(`Model key ${reference} does not match its provider/model`);
  }
  if (!Object.hasOwn(providers, provider)) {
    throw new Error(`Model ${reference} names an unknown provider`);
  }
  if (!Array.isArray(model.protocols) || model.protocols.length === 0) {
    throw new Error(`Model ${reference} must declare supported protocols`);
  }
  const protocols = model.protocols.map((protocol) => {
    if (
      typeof protocol !== "string" ||
      !supportedProtocols.has(protocol as ModelProtocol)
    ) {
      throw new Error(`Model ${reference} has an unsupported protocol`);
    }
    return protocol as ModelProtocol;
  });
  if (new Set(protocols).size !== protocols.length) {
    throw new Error(`Model ${reference} repeats a protocol`);
  }
  const responsesModel = protocols.includes("responses")
    ? validateResponsesMetadata(reference, model.responsesModel, modelId)
    : undefined;
  if (!protocols.includes("responses") && model.responsesModel !== undefined) {
    throw new Error(`Model ${reference} declares unused Responses metadata`);
  }
  return {
    provider,
    model: modelId,
    protocols,
    ...(responsesModel ? { responsesModel } : {}),
  };
}

function validateCatalog(value: unknown): ModelCatalog {
  const catalog = requireRecord(value, "Model catalog");
  const rawProviders = requireRecord(catalog.providers, "Model providers");
  const rawModels = requireRecord(catalog.models, "Models");
  const providers: Record<string, ProviderConfig> = {};
  for (const [providerId, provider] of Object.entries(rawProviders)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(providerId)) {
      throw new Error(`Invalid provider ID: ${providerId}`);
    }
    providers[providerId] = validateProvider(providerId, provider);
  }
  const models: Record<string, ModelConfig> = {};
  const nativeModels = new Map<string, string>();
  for (const [reference, model] of Object.entries(rawModels)) {
    const validated = validateModel(reference, model, providers);
    const previous = nativeModels.get(validated.model);
    if (previous !== undefined && previous !== reference) {
      throw new Error(
        `Models ${previous} and ${reference} repeat the native model ID`,
      );
    }
    nativeModels.set(validated.model, reference);
    models[reference] = validated;
  }
  return { providers, models };
}

const modelCatalog = validateCatalog(catalogJson);

export function protocolForBackend(backend: ModelBackend): ModelProtocol {
  if (backend === "codex") return "responses";
  if (backend === "claude") return "messages";
  throw new Error(`Unsupported agent backend: ${String(backend)}`);
}

export function parseModelReference(
  selection: string,
  protocol: ModelProtocol,
): ResolvedModel {
  if (protocol !== "responses" && protocol !== "messages") {
    throw new Error(`Unsupported model protocol: ${String(protocol)}`);
  }
  const reference = selection.trim();
  if (!reference) throw new Error("Model selection must not be empty");
  const slash = reference.indexOf("/");
  if (slash <= 0 || slash === reference.length - 1) {
    throw new Error(`Model selection must use provider/model: ${selection}`);
  }
  const providerId = reference.slice(0, slash);
  if (!Object.hasOwn(modelCatalog.providers, providerId)) {
    throw new Error(`Unknown model provider: ${providerId}`);
  }
  const model = modelCatalog.models[reference];
  if (!model) throw new Error(`Unknown model: ${reference}`);
  if (!model.protocols.includes(protocol)) {
    throw new Error(
      `Model ${reference} does not support the ${protocol} protocol`,
    );
  }
  const provider = modelCatalog.providers[providerId]!;
  return {
    reference,
    provider: providerId,
    model: model.model,
    protocol,
    endpoint: provider.protocols[protocol].baseUrl,
    ...(provider.sessionHeader
      ? { sessionHeader: provider.sessionHeader }
      : {}),
    ...(protocol === "responses" && model.responsesModel
      ? { metadata: model.responsesModel }
      : {}),
  };
}

export function resolveModelPair(
  backend: ModelBackend,
  mainSelection?: string | null,
  subagentSelection?: string | null,
): ResolvedModelPair {
  const protocol = protocolForBackend(backend);
  const mainValue = mainSelection?.trim() ?? "";
  const subValue = subagentSelection?.trim() ?? "";
  if (!mainValue) throw new Error("A main model selection is required");
  if (!subValue) throw new Error("A subagent model selection is required");
  const mainReference = mainValue;
  const subReference = subValue;
  return {
    protocol,
    main: parseModelReference(mainReference, protocol),
    sub: parseModelReference(subReference, protocol),
    single: mainReference === subReference,
  };
}

function normalizeKey(value: string | null | undefined): string {
  return value?.trim() ?? "";
}

export function decideModelRouting(
  pair: ResolvedModelPair,
  mainKeyInput?: string | null,
  subKeyInput?: string | null,
): ModelRoutingDecision {
  const mainInput = normalizeKey(mainKeyInput);
  const subInput = normalizeKey(subKeyInput);
  if (pair.single) {
    if (mainInput && subInput && mainInput !== subInput) {
      throw new Error(
        "A single-model route requires the main and subagent keys to match",
      );
    }
    const key = mainInput || subInput;
    if (!key) throw new Error("At least one API key is required");
    if (pair.main.sessionHeader !== undefined) {
      return { mode: "gateway", gateway: true, mainKey: key, subKey: key };
    }
    return { mode: "single", gateway: false, mainKey: key, subKey: key };
  }

  if (pair.main.provider !== pair.sub.provider) {
    if (!mainInput || !subInput) {
      throw new Error(
        "Models from different providers require both main and subagent API keys",
      );
    }
    return {
      mode: "gateway",
      gateway: true,
      mainKey: mainInput,
      subKey: subInput,
    };
  }

  const mainKey = mainInput || subInput;
  const subKey = subInput || mainInput;
  if (!mainKey) throw new Error("At least one API key is required");
  if (mainInput && subInput && mainInput !== subInput) {
    return {
      mode: "gateway",
      gateway: true,
      mainKey,
      subKey,
    };
  }
  if (pair.main.sessionHeader !== undefined) {
    return { mode: "gateway", gateway: true, mainKey, subKey };
  }
  return { mode: "direct-dual", gateway: false, mainKey, subKey };
}

export interface CodexToolPolicy {
  readonly shell: boolean;
  readonly applyPatch: boolean;
  readonly subagents: boolean;
}

export function buildCodexModelCatalog(
  pair: ResolvedModelPair,
  options?: CodexToolPolicy,
): readonly CodexModelMetadata[] {
  if (pair.protocol !== "responses") {
    throw new Error("Codex model catalogs require the responses protocol");
  }
  const models: CodexModelMetadata[] = [];
  const seen = new Set<string>();
  for (const route of [pair.main, pair.sub]) {
    if (!route.metadata) {
      throw new Error(`Model ${route.reference} has no Codex metadata`);
    }
    if (seen.has(route.metadata.slug)) continue;
    seen.add(route.metadata.slug);
    if (options !== undefined) {
      const metadata: CodexModelMetadata = {
        ...route.metadata,
        shell_type: options.shell ? route.metadata.shell_type : "disabled",
        multi_agent_version: options.subagents
          ? route.metadata.multi_agent_version
          : "disabled",
        supports_search_tool: false,
        experimental_supported_tools: [],
      };
      if (options.applyPatch) {
        metadata.apply_patch_tool_type = "freeform";
      } else {
        delete metadata.apply_patch_tool_type;
      }
      models.push(metadata);
    } else {
      models.push(route.metadata);
    }
  }
  return models;
}

export function buildMessagesRoutes(
  pair: ResolvedModelPair,
): readonly MessagesModelRoute[] {
  if (pair.protocol !== "messages") {
    throw new Error("Messages routes require the messages protocol");
  }
  const routes: MessagesModelRoute[] = [];
  const seen = new Set<string>();
  for (const route of [pair.main, pair.sub]) {
    if (seen.has(route.model)) continue;
    seen.add(route.model);
    routes.push({
      model: route.model,
      baseUrl: route.endpoint,
      ...(route.sessionHeader ? { sessionHeader: route.sessionHeader } : {}),
    });
  }
  return routes;
}
