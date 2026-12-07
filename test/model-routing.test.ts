import { describe, expect, test } from "bun:test";
import modelCatalog from "../src/providers/model-catalog.json";
import {
  buildCodexModelCatalog,
  buildMessagesRoutes,
  decideModelRouting,
  parseModelReference,
  protocolForBackend,
  resolveModelPair,
  type ResolvedModel,
  type ResolvedModelPair,
} from "../src/providers/model-routing";

const allin = "allin-ai/gpt-6.2-sol";
const deepseek = "opencode/deepseek-v4.1-flash";

function route(
  provider: string,
  model: string,
  endpoint = "https://provider.example.test/v1",
  sessionHeader?: "opencode",
): ResolvedModel {
  return {
    reference: `${provider}/${model}`,
    provider,
    model,
    protocol: "responses",
    endpoint,
    ...(sessionHeader ? { sessionHeader } : {}),
  };
}

function pair(
  main: ResolvedModel,
  sub: ResolvedModel,
  protocol: ResolvedModelPair["protocol"] = "responses",
): ResolvedModelPair {
  return {
    protocol,
    main,
    sub,
    single: main.reference === sub.reference,
  };
}

describe("versioned model catalog", () => {
  test("contains only the reviewed providers and initial models", () => {
    expect(Object.keys(modelCatalog.providers).sort()).toEqual([
      "allin-ai",
      "opencode",
    ]);
    expect(Object.keys(modelCatalog.models).sort()).toEqual([allin, deepseek]);
    expect(modelCatalog.providers.opencode.sessionHeader).toBe("opencode");
    const nativeModels = Object.values(modelCatalog.models).map(
      ({ model }) => model,
    );
    expect(new Set(nativeModels).size).toBe(nativeModels.length);
  });

  test("copies the existing Codex model metadata", () => {
    expect(modelCatalog.models[allin].responsesModel).toMatchObject({
      slug: "gpt-6.2-sol",
      context_window: 272000,
    });
    expect(modelCatalog.models[deepseek].responsesModel).toMatchObject({
      slug: "deepseek-v4.1-flash",
      context_window: 1048576,
    });
    expect(modelCatalog.models[deepseek].protocols).toEqual([
      "responses",
      "messages",
    ]);
  });
});

describe("model reference parsing", () => {
  test("resolves both protocols to their provider endpoints", () => {
    expect(parseModelReference(allin, "responses")).toMatchObject({
      reference: allin,
      provider: "allin-ai",
      model: "gpt-6.2-sol",
      protocol: "responses",
      endpoint: "https://allincode.top/v1",
      metadata: modelCatalog.models[allin].responsesModel,
    });
    expect(parseModelReference(deepseek, "messages")).toEqual({
      reference: deepseek,
      provider: "opencode",
      model: "deepseek-v4.1-flash",
      protocol: "messages",
      endpoint: "https://opencode.ai/inference/go/anthropic",
      sessionHeader: "opencode",
    });
  });

  test("rejects empty, malformed, unknown, and unsupported selections", () => {
    expect(() => parseModelReference("   ", "responses")).toThrow(
      "must not be empty",
    );
    expect(() => parseModelReference("gpt-6.2-sol", "responses")).toThrow(
      "provider/model",
    );
    expect(() =>
      parseModelReference("missing/gpt-6.2-sol", "responses"),
    ).toThrow("Unknown model provider: missing");
    expect(() => parseModelReference("opencode/missing", "responses")).toThrow(
      "Unknown model: opencode/missing",
    );
    expect(() =>
      parseModelReference("opencode/team/deepseek-v4.1-flash", "responses"),
    ).toThrow("Unknown model: opencode/team/deepseek-v4.1-flash");
    expect(() => parseModelReference(allin, "messages")).toThrow(
      "does not support the messages protocol",
    );
  });

  test("maps each agent backend to its wire protocol", () => {
    expect(protocolForBackend("codex")).toBe("responses");
    expect(protocolForBackend("claude")).toBe("messages");
    expect(() => protocolForBackend("other" as unknown as "codex")).toThrow(
      "Unsupported agent backend",
    );
  });
});

describe("model pair resolution", () => {
  test("requires both main and subagent selections", () => {
    expect(() => resolveModelPair("codex", "", deepseek)).toThrow(
      "main model selection is required",
    );
    expect(() => resolveModelPair("codex", allin, "")).toThrow(
      "subagent model selection is required",
    );
  });

  test("allows equal roles as a single-model pair", () => {
    const repeated = resolveModelPair("codex", allin, allin);
    expect(repeated.single).toBe(true);
    expect(repeated.main).toEqual(repeated.sub);
    expect(repeated.main.reference).toBe(allin);
  });

  test("uses Messages for Claude and still requires both roles", () => {
    const pair = resolveModelPair("claude", deepseek, deepseek);
    expect(pair.protocol).toBe("messages");
    expect(pair.single).toBe(true);
    expect(() => resolveModelPair("claude", deepseek, "")).toThrow(
      "subagent model selection is required",
    );
    expect(() => resolveModelPair("claude", allin, deepseek)).toThrow(
      "does not support the messages protocol",
    );
  });
});

describe("routing decisions", () => {
  test("uses the gateway for providers that require a session header", () => {
    for (const backend of ["codex", "claude"] as const) {
      const model = resolveModelPair(backend, deepseek, deepseek);
      expect(decideModelRouting(model, "provider-key", "")).toEqual({
        mode: "gateway",
        gateway: true,
        mainKey: "provider-key",
        subKey: "provider-key",
      });
    }
  });

  test("uses one key for a single-model run", () => {
    const model = resolveModelPair("codex", allin, allin);
    expect(decideModelRouting(model, " main-key ", "")).toEqual({
      mode: "single",
      gateway: false,
      mainKey: "main-key",
      subKey: "main-key",
    });
    expect(decideModelRouting(model, "", "sub-key")).toEqual({
      mode: "single",
      gateway: false,
      mainKey: "sub-key",
      subKey: "sub-key",
    });
    expect(() => decideModelRouting(model, "", " ")).toThrow("API key");
    expect(() =>
      decideModelRouting(model, "main-key", "different-sub-key"),
    ).toThrow("keys to match");
  });

  test("reuses one key across two models on the same provider", () => {
    const models = pair(
      route("allin-ai", "main-model"),
      route("allin-ai", "sub-model"),
    );
    expect(decideModelRouting(models, "shared-key", "")).toEqual({
      mode: "direct-dual",
      gateway: false,
      mainKey: "shared-key",
      subKey: "shared-key",
    });
    expect(decideModelRouting(models, "", "shared-key")).toEqual({
      mode: "direct-dual",
      gateway: false,
      mainKey: "shared-key",
      subKey: "shared-key",
    });
    expect(decideModelRouting(models, "same-key", "same-key")).toEqual({
      mode: "direct-dual",
      gateway: false,
      mainKey: "same-key",
      subKey: "same-key",
    });
  });

  test("uses the gateway when same-provider roles have different keys", () => {
    const models = pair(
      route("allin-ai", "main-model"),
      route("allin-ai", "sub-model"),
    );
    expect(decideModelRouting(models, "main-key", "sub-key")).toEqual({
      mode: "gateway",
      gateway: true,
      mainKey: "main-key",
      subKey: "sub-key",
    });
  });

  test("requires both keys across providers and always uses the gateway", () => {
    const models = pair(
      route("allin-ai", "main-model"),
      route("opencode", "sub-model"),
    );
    expect(() => decideModelRouting(models, "main-key", "")).toThrow(
      "different providers",
    );
    expect(() => decideModelRouting(models, "", "sub-key")).toThrow(
      "different providers",
    );
    expect(decideModelRouting(models, "main-key", "sub-key")).toEqual({
      mode: "gateway",
      gateway: true,
      mainKey: "main-key",
      subKey: "sub-key",
    });
  });
});

describe("gateway catalog builders", () => {
  test("deduplicates repeated Codex model metadata", () => {
    const single = resolveModelPair("codex", allin, allin);
    expect(buildCodexModelCatalog(single)).toEqual([
      expect.objectContaining({ slug: "gpt-6.2-sol" }),
    ]);

    const models = pair(
      {
        ...route("allin-ai", "main-model"),
        metadata: modelCatalog.models[allin].responsesModel,
      },
      {
        ...route("opencode", "sub-model"),
        metadata: modelCatalog.models[deepseek].responsesModel,
      },
    );
    expect(buildCodexModelCatalog(models).map(({ slug }) => slug)).toEqual([
      "gpt-6.2-sol",
      "deepseek-v4.1-flash",
    ]);
  });

  test("deduplicates Messages routes and retains OpenCode session routing", () => {
    const single = resolveModelPair("claude", deepseek, deepseek);
    expect(buildMessagesRoutes(single)).toEqual([
      {
        model: "deepseek-v4.1-flash",
        baseUrl: "https://opencode.ai/inference/go/anthropic",
        sessionHeader: "opencode",
      },
    ]);

    const models = pair(
      route("allin-ai", "claude-main", "https://allincode.top"),
      route(
        "opencode",
        "deepseek-v4.1-flash",
        "https://opencode.ai/inference/go/anthropic",
        "opencode",
      ),
      "messages",
    );
    expect(buildMessagesRoutes(models)).toEqual([
      {
        model: "claude-main",
        baseUrl: "https://allincode.top",
      },
      {
        model: "deepseek-v4.1-flash",
        baseUrl: "https://opencode.ai/inference/go/anthropic",
        sessionHeader: "opencode",
      },
    ]);
  });

  test("Codex flow metadata follows explicit shell, write and subagent policy", () => {
    const single = resolveModelPair("codex", allin, allin);
    const [readOnly] = buildCodexModelCatalog(single, {
      shell: false,
      applyPatch: false,
      subagents: false,
    });
    expect(readOnly).toMatchObject({
      slug: "gpt-6.2-sol",
      shell_type: "disabled",
      multi_agent_version: "disabled",
      supports_search_tool: false,
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        readOnly as unknown as Record<string, unknown>,
        "apply_patch_tool_type",
      ),
    ).toBe(false);

    const [applyPatchOnly] = buildCodexModelCatalog(single, {
      shell: false,
      applyPatch: true,
      subagents: false,
    });
    expect(applyPatchOnly).toMatchObject({
      shell_type: "disabled",
      apply_patch_tool_type: "freeform",
      multi_agent_version: "disabled",
    });

    const [withShell] = buildCodexModelCatalog(single, {
      shell: true,
      applyPatch: true,
      subagents: true,
    });
    expect(withShell).toMatchObject({
      shell_type: "unified_exec",
      apply_patch_tool_type: "freeform",
      multi_agent_version: "v1",
    });
  });

  test("rejects protocol mismatches", () => {
    const responses = resolveModelPair("codex", allin, allin);
    const messages = resolveModelPair("claude", deepseek, deepseek);
    expect(() => buildMessagesRoutes(responses)).toThrow("messages protocol");
    expect(() => buildCodexModelCatalog(messages)).toThrow(
      "responses protocol",
    );
  });
});
