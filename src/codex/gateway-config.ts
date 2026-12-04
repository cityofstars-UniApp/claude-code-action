import type { CodexModelMetadata } from "../providers/model-routing";

export const CODEX_GATEWAY_TOKEN_ENV = "CODEX_GATEWAY_TOKEN";

export interface CodexCliOptions {
  baseUrl: string;
  catalogPath: string;
  subagentModel?: CodexModelMetadata;
}

export function gatewayCliOptions({
  baseUrl,
  catalogPath,
  subagentModel,
}: CodexCliOptions): string[] {
  const values: Record<string, string | boolean> = {
    model_provider: "ci_gateway",
    "model_providers.ci_gateway.name": "Managed model provider",
    "model_providers.ci_gateway.base_url": baseUrl,
    "model_providers.ci_gateway.env_key": CODEX_GATEWAY_TOKEN_ENV,
    "model_providers.ci_gateway.wire_api": "responses",
    "model_providers.ci_gateway.supports_websockets": false,
    "model_providers.ci_gateway.capabilities.remote_compaction": "unsupported",
    model_catalog_json: catalogPath,
    "features.multi_agent_v2": false,
    "agents.enabled": true,
  };
  if (subagentModel) {
    values["agents.default_subagent_model"] = subagentModel.slug;
    if (typeof subagentModel.default_reasoning_level === "string") {
      values["agents.default_subagent_reasoning_effort"] =
        subagentModel.default_reasoning_level;
    }
  }
  return Object.entries(values).flatMap(([key, value]) => [
    "-c",
    `${key}=${JSON.stringify(value)}`,
  ]);
}
