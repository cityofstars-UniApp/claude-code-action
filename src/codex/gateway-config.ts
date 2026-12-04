import profile from "./gateway-profile.json";
import { responsesEndpoint, type ResponsesRoute } from "./responses-gateway";

interface GatewayModel {
  readonly slug: string;
  readonly [key: string]: unknown;
}

interface GatewayRouteConfig
  extends Pick<ResponsesRoute, "baseUrl" | "sessionHeader"> {
  readonly model: GatewayModel;
}

export interface CodexGatewayProfile {
  readonly main: GatewayRouteConfig;
  readonly subagent: GatewayRouteConfig;
}

export const CODEX_GATEWAY_TOKEN_ENV = "CODEX_GATEWAY_TOKEN";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readRoute(value: unknown): GatewayRouteConfig {
  const route = record(value);
  const model = record(route?.model);
  const slug = model?.slug;
  if (
    typeof route?.baseUrl !== "string" ||
    typeof slug !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,191}$/.test(slug) ||
    typeof model?.display_name !== "string" ||
    !model.display_name.trim() ||
    typeof model.context_window !== "number" ||
    !Number.isSafeInteger(model.context_window) ||
    model.context_window <= 0 ||
    (route.sessionHeader !== undefined && route.sessionHeader !== "opencode")
  ) {
    throw new Error(
      "Each gateway route requires a base URL and model metadata",
    );
  }
  responsesEndpoint(route.baseUrl);
  return {
    baseUrl: route.baseUrl,
    ...(route.sessionHeader === "opencode"
      ? { sessionHeader: "opencode" }
      : {}),
    model: {
      // Required by Codex 0.173.0 when deserializing an explicit model catalog.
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
      ...model,
      slug,
      tool_mode: "direct",
      multi_agent_version: "v1",
      prefer_websockets: false,
      use_responses_lite: false,
    },
  };
}

export function loadCodexGatewayProfile(): CodexGatewayProfile {
  const configured = record(profile);
  if (!configured) throw new Error("No gateway profile is configured");
  const main = readRoute(configured.main);
  const subagent = readRoute(configured.subagent);
  if (main.model.slug === subagent.model.slug) {
    throw new Error("Gateway routes must use different model IDs");
  }
  return { main, subagent };
}

export function gatewayCliOptions(
  baseUrl: string,
  catalogPath: string,
  subagentModel: GatewayModel,
): string[] {
  const values: Record<string, string | boolean> = {
    model_provider: "ci_gateway",
    "model_providers.ci_gateway.name": "CI Responses Gateway",
    "model_providers.ci_gateway.base_url": baseUrl,
    "model_providers.ci_gateway.env_key": CODEX_GATEWAY_TOKEN_ENV,
    "model_providers.ci_gateway.wire_api": "responses",
    "model_providers.ci_gateway.supports_websockets": false,
    "model_providers.ci_gateway.capabilities.remote_compaction": "unsupported",
    model_catalog_json: catalogPath,
    "features.multi_agent_v2": false,
    "agents.enabled": true,
    "agents.default_subagent_model": subagentModel.slug,
  };
  if (typeof subagentModel.default_reasoning_level === "string") {
    values["agents.default_subagent_reasoning_effort"] =
      subagentModel.default_reasoning_level;
  }
  return Object.entries(values).flatMap(([key, value]) => [
    "-c",
    `${key}=${JSON.stringify(value)}`,
  ]);
}
