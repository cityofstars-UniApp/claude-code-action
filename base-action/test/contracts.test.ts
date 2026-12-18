#!/usr/bin/env bun

import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  ContractValidationError,
  RUN_ERROR_CODES,
  absolutePathSchema,
  backendEventSchema,
  codexBackendOptionsSchema,
  createTrustedHostContext,
  createTrustedHostContextAsync,
  credentialRefIdSchema,
  hasStructuredOutput,
  hostPolicyFileSchema,
  identifierSchema,
  isRunnerOwnedEventKind,
  isTrustedHostContext,
  isZodErrorLike,
  jsonValueSchema,
  mcpServerDefinitionSchema,
  parseAgentRunOutcome,
  parseAgentRunRequest,
  parseBackendEvent,
  parseBackendOptions,
  parseHostPolicyFile,
  parseMcpServerDefinition,
  parseTrustedHostPolicy,
  runErrorCodeSchema,
  trustedHostPolicySchema,
  validateRunRequest,
} from "../src/contracts";
import type {
  AgentRunOutcome,
  AgentRunRequest,
  CredentialGrant,
  CredentialGrantEntry,
  McpServerDefinition,
  TrustedHostPolicy,
} from "../src/contracts";

/* --------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------ */

let tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function makeRequest(cwd: string, requestFile: string): AgentRunRequest {
  return {
    backend: "codex",
    cwd,
    prompt: { requestFile },
    installation: { policy: "preinstalled" },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "workspace-write", requiredControls: [] },
    backendOptions: {},
  };
}

function makePolicy(
  workspaceRoot: string,
  tempRoot: string,
  overrides: Partial<TrustedHostPolicy> = {},
): TrustedHostPolicy {
  return {
    target: "linux-remote",
    approvedWorkspaceRoots: [workspaceRoot],
    approvedTempRoots: [tempRoot],
    requiredControls: [],
    enforcedNativeDenyRules: {},
    protectedMcpServerIds: [],
    trustedConfigPaths: [],
    toolEnvGrants: [],
    verifiedExternalControls: [],
    ...overrides,
  };
}

function makeMcp(
  id: string,
  overrides: Partial<McpServerDefinition> = {},
): McpServerDefinition {
  return {
    id,
    required: false,
    transport: { type: "stdio", command: "node", argv: ["server.js"] },
    envRefs: {},
    toolGrants: [],
    ...overrides,
  };
}

function makeOutcome(
  overrides: Partial<AgentRunOutcome> = {},
): AgentRunOutcome {
  return {
    schemaVersion: 1,
    runId: "run-1",
    backend: "codex",
    status: "success",
    conclusion: "success",
    phase: "execute",
    durationMs: 12,
    artifacts: {},
    ...overrides,
  };
}

function expectContractError(
  action: () => unknown,
  code: ContractValidationError["code"],
): ContractValidationError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ContractValidationError);
    const contractError = error as ContractValidationError;
    expect(contractError.code).toBe(code);
    return contractError;
  }
  throw new Error(
    "expected a ContractValidationError, but no error was thrown",
  );
}

async function expectAsyncContractError(
  action: () => Promise<unknown>,
  code: ContractValidationError["code"],
): Promise<ContractValidationError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(ContractValidationError);
    const contractError = error as ContractValidationError;
    expect(contractError.code).toBe(code);
    return contractError;
  }
  throw new Error(
    "expected a ContractValidationError, but no error was thrown",
  );
}

function expectNoInputLeak(
  error: ContractValidationError,
  ...values: string[]
): void {
  for (const value of values) {
    expect(error.message).not.toContain(value);
    expect(JSON.stringify(error)).not.toContain(value);
  }
  expect(error.cause).toBeUndefined();
}

/* --------------------------------------------------------------------------
 * Request parsing
 * ------------------------------------------------------------------------ */

describe("parseAgentRunRequest", () => {
  test("accepts a minimal valid request and keeps false by presence", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const request = makeRequest(workspace, join(workspace, "request.txt"));
    const parsed = parseAgentRunRequest(request);

    expect(parsed.backend).toBe("codex");
    expect(parsed.captureNativeOutput).toBe(false);
    expect(parsed.backendOptions).toEqual({});
    expect(parsed.policy.profile).toBe("workspace-write");
  });

  test("rejects unknown fields at every strict object level", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    expectContractError(
      () => parseAgentRunRequest({ ...base, unexpected: true }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          prompt: { requestFile: base.prompt.requestFile, extra: "x" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          installation: { policy: "preinstalled", extra: "x" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          policy: {
            profile: "workspace-write",
            requiredControls: [],
            extra: 1,
          },
        }),
      "INVALID_INPUT",
    );
  });

  test("requires absolute request paths", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    expectContractError(
      () => parseAgentRunRequest({ ...base, cwd: "relative/path" }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          prompt: { requestFile: "request.txt" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          outputSchemaFile: "schema.json",
        }),
      "INVALID_INPUT",
    );
  });

  test("requires an explicit policy profile", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          policy: { requiredControls: [] },
        }),
      "INVALID_INPUT",
    );
  });

  test("accepts every contract policy profile and rejects others", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    for (const profile of [
      "read-only",
      "workspace-write",
      "external-sandbox",
    ] as const) {
      const parsed = parseAgentRunRequest({
        ...base,
        policy: { profile, requiredControls: [] },
      });
      expect(parsed.policy.profile).toBe(profile);
    }

    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          policy: { profile: "root-write", requiredControls: [] },
        }),
      "INVALID_INPUT",
    );
  });

  test("accepts a positive integer timeout and rejects invalid values", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    expect(
      parseAgentRunRequest({ ...base, timeoutSeconds: 1800 }).timeoutSeconds,
    ).toBe(1800);
    for (const timeoutSeconds of [0, -1, 1.5, "1800"]) {
      expectContractError(
        () => parseAgentRunRequest({ ...base, timeoutSeconds }),
        "INVALID_INPUT",
      );
    }
  });

  test("resume requires a matching backend and a non-empty id", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    const parsed = parseAgentRunRequest({
      ...base,
      resume: { backend: "codex", id: "session-1" },
    });
    expect(parsed.resume?.id).toBe("session-1");

    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          resume: { backend: "codebuddy", id: "session-1" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          resume: { backend: "codex", id: "" },
        }),
      "INVALID_INPUT",
    );
  });

  test("argv allows spaces and empty strings but rejects NUL and newline", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    expect(
      parseAgentRunRequest({ ...base, argv: ["--path", "a b"] }).argv,
    ).toEqual(["--path", "a b"]);
    // `node -e ''` is a real invocation: an empty argv token is valid.
    expect(parseAgentRunRequest({ ...base, argv: ["-e", ""] }).argv).toEqual([
      "-e",
      "",
    ]);
    for (const argv of [["a\nb"], ["a\rb"], ["a\u0000b"]]) {
      expectContractError(
        () => parseAgentRunRequest({ ...base, argv }),
        "INVALID_INPUT",
      );
    }
  });

  test("validates backendOptions per backend and rejects unsupported keys", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    const codex = parseAgentRunRequest({
      ...base,
      backend: "codex",
      backendOptions: { sandbox: "workspace-write", approval: "never" },
    });
    expect(codex.backendOptions).toEqual({
      sandbox: "workspace-write",
      approval: "never",
    });

    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          backend: "codex",
          backendOptions: { sandbox: "workspace-write", extra: true },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          backend: "codex",
          backendOptions: { approval: "sometimes" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          backend: "codex",
          backendOptions: { unsupported: 1 },
        }),
      "INVALID_INPUT",
    );

    expect(parseBackendOptions("codebuddy", {})).toEqual({});
    expectContractError(
      () => parseBackendOptions("codex", { unsupported: 1 }),
      "INVALID_INPUT",
    );
  });

  test("rejects duplicate MCP server ids in a request", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          mcpServers: [makeMcp("github"), makeMcp("github")],
        }),
      "INVALID_INPUT",
    );
  });
});

/* --------------------------------------------------------------------------
 * MCP definitions
 * ------------------------------------------------------------------------ */

describe("MCP definition validation", () => {
  test("allows spaces in stdio command and argv tokens", () => {
    const definition = parseMcpServerDefinition({
      id: "local",
      required: false,
      transport: {
        type: "stdio",
        command: "C:\\Program Files\\nodejs\\node.exe",
        argv: ["--flag value", "another arg"],
      },
      envRefs: {},
      toolGrants: ["Read"],
    });

    expect(definition.transport.type).toBe("stdio");
    expect(definition.required).toBe(false);
  });

  test("rejects NUL and newline in command/argv without rejecting spaces", () => {
    const base = {
      id: "local",
      required: true,
      transport: { type: "stdio", command: "node", argv: [] },
      envRefs: {},
      toolGrants: [],
    };

    // `node -e ''` is valid: an empty stdio argv token is allowed.
    expect(
      parseMcpServerDefinition({
        ...base,
        transport: { type: "stdio", command: "node", argv: ["-e", ""] },
      }).transport.type,
    ).toBe("stdio");

    for (const transport of [
      { type: "stdio", command: "no\n" + "de", argv: [] },
      { type: "stdio", command: "no\u0000de", argv: [] },
      { type: "stdio", command: "node", argv: ["a\nb"] },
      { type: "stdio", command: "node", argv: ["a\rb"] },
      { type: "stdio", command: "node", argv: ["a\u0000b"] },
      { type: "stdio", command: "", argv: [] },
    ]) {
      expectContractError(
        () => parseMcpServerDefinition({ ...base, transport }),
        "INVALID_INPUT",
      );
    }
  });

  test("rejects embedded credentials in stdio command/argv", () => {
    const base = {
      id: "local",
      required: true,
      transport: { type: "stdio", command: "node", argv: [] },
      envRefs: {},
      toolGrants: [],
    };

    for (const transport of [
      { type: "stdio", command: "node", argv: ["--api-key=sk-abcdef"] },
      { type: "stdio", command: "node", argv: ["--token"] },
      { type: "stdio", command: "node", argv: ["--password=hunter2"] },
      {
        type: "stdio",
        command: "node",
        argv: ["Authorization: Bearer abcdefghijkl"],
      },
      {
        type: "stdio",
        command: "node",
        argv: ["https://user:pass@example.com/mcp"],
      },
      { type: "stdio", command: "node", argv: ["sk-abcdef"] },
      { type: "stdio", command: "sk-abcdef", argv: [] },
    ]) {
      expectContractError(
        () => parseMcpServerDefinition({ ...base, transport }),
        "INVALID_INPUT",
      );
    }

    // Best-effort guard only: ordinary arguments are still allowed.
    expect(
      parseMcpServerDefinition({
        ...base,
        transport: {
          type: "stdio",
          command: "node",
          argv: ["--profile", "token", "https://example.com/mcp"],
        },
      }).transport.type,
    ).toBe("stdio");
  });

  test("accepts a credential-free http URL and rejects embedded credentials", () => {
    const withUrl = (url: string) => ({
      id: "remote",
      required: true,
      transport: { type: "http", url },
      envRefs: {},
      toolGrants: [],
    });

    expect(
      parseMcpServerDefinition(withUrl("https://example.com/mcp?region=us"))
        .transport.type,
    ).toBe("http");

    for (const url of [
      "https://user:secret@example.com/mcp",
      "https://example.com/mcp?api_key=abc",
      "https://example.com/mcp?token=abc",
      "https://example.com/mcp?access_token=abc",
      "https://example.com/mcp?key=sk-abcdef",
      "ftp://example.com/mcp",
      "not a url",
    ]) {
      expectContractError(
        () => parseMcpServerDefinition(withUrl(url)),
        "INVALID_INPUT",
      );
    }
  });

  test("env/header refs accept internal ids and reject secret literals", () => {
    const base = {
      id: "local",
      required: false,
      transport: { type: "stdio", command: "node", argv: [] },
      envRefs: {},
      toolGrants: [],
    };

    const accepted = parseMcpServerDefinition({
      ...base,
      envRefs: { GITHUB_TOKEN: "GITHUB_TOKEN" },
      headerRefs: { Authorization: "GITHUB_TOKEN" },
    });
    expect(accepted.envRefs.GITHUB_TOKEN).toBe("GITHUB_TOKEN");

    const secretError = expectContractError(
      () =>
        parseMcpServerDefinition({
          ...base,
          envRefs: { GITHUB_TOKEN: "sk-supersecretvalue" },
        }),
      "INVALID_INPUT",
    );
    expect(secretError.message).not.toContain("supersecretvalue");

    expectContractError(
      () =>
        parseMcpServerDefinition({
          ...base,
          headerRefs: { Authorization: "Bearer abcdefghijklmnop" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () => parseMcpServerDefinition({ ...base, envRefs: { TOKEN: 42 } }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseMcpServerDefinition({
          ...base,
          envRefs: { "bad name": "GITHUB_TOKEN" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () => parseMcpServerDefinition({ ...base, unknown: true }),
      "INVALID_INPUT",
    );
  });
});

/* --------------------------------------------------------------------------
 * Trusted host context and source verification
 * ------------------------------------------------------------------------ */

describe("trusted host context", () => {
  test("only a registered context is trusted; a spread copy is rejected", async () => {
    const workspace = makeTempRoot("contracts-ws-");
    const requestFile = join(workspace, "request.txt");
    writeFileSync(requestFile, "do it");
    const request = makeRequest(workspace, requestFile);
    const policy = makePolicy(workspace, workspace);

    const forged = { policy, mcpServers: [], credentialGrants: new Map() };
    expect(isTrustedHostContext(forged)).toBe(false);

    const host = createTrustedHostContext(policy);
    expect(isTrustedHostContext(host)).toBe(true);

    // An object spread copies every enumerable field but is a new object, so
    // it is not in the private WeakSet identity registry.
    const spread = { ...host };
    const replaced = { ...host, policy: { ...host.policy } };
    expect(isTrustedHostContext(spread)).toBe(false);
    expect(isTrustedHostContext(replaced)).toBe(false);

    for (const candidate of [forged, spread, replaced]) {
      await expect(
        validateRunRequest(
          request,
          candidate as unknown as Parameters<typeof validateRunRequest>[1],
        ),
      ).rejects.toBeInstanceOf(ContractValidationError);
    }
  });

  test("deep-freezes nested policy/MCP and is independent of caller input", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const policy = makePolicy(workspace, workspace);
    const servers = [makeMcp("github")];
    const host = createTrustedHostContext(policy, servers);

    expect(Object.isFrozen(host)).toBe(true);
    expect(Object.isFrozen(host.policy)).toBe(true);
    expect(Object.isFrozen(host.policy.approvedWorkspaceRoots)).toBe(true);
    expect(Object.isFrozen(host.mcpServers)).toBe(true);
    expect(Object.isFrozen(host.mcpServers[0])).toBe(true);
    expect(Object.isFrozen(host.mcpServers[0]!.transport)).toBe(true);

    // Mutating the caller's original objects must not change the context.
    (policy.approvedWorkspaceRoots as string[]).push("/tmp/evil");
    servers.push(makeMcp("other"));
    (servers[0]!.transport as { command: string }).command = "evil";

    expect(host.policy.approvedWorkspaceRoots).toEqual([workspace]);
    expect(host.mcpServers).toHaveLength(1);
    expect(host.mcpServers[0]!.transport).toEqual({
      type: "stdio",
      command: "node",
      argv: ["server.js"],
    });

    expectContractError(
      () =>
        createTrustedHostContext(policy, [
          makeMcp("github"),
          makeMcp("github"),
        ]),
      "INVALID_INPUT",
    );
  });

  test("requires a real verifier for external evidence", async () => {
    const workspace = makeTempRoot("contracts-ws-");
    const evidence = {
      id: "ev-1",
      controls: ["network-egress"],
      verifier: "host",
      evidenceRef: "file:///policy/evidence.json",
      expiresAt: "2999-01-01T00:00:00.000Z",
    };
    const policy = makePolicy(workspace, workspace, {
      verifiedExternalControls: [evidence],
    });

    // No callback: the verifier/evidenceRef strings alone are not proof.
    expectContractError(
      () => createTrustedHostContext(policy),
      "UNSUPPORTED_POLICY",
    );

    // Callback says no.
    expectContractError(
      () =>
        createTrustedHostContext(policy, [], {
          verifyExternalControl: () => false,
        }),
      "UNSUPPORTED_POLICY",
    );

    // A synchronous callback can accept it.
    const host = createTrustedHostContext(policy, [], {
      verifyExternalControl: (control) => control.id === "ev-1",
    });
    expect(isTrustedHostContext(host)).toBe(true);

    // An async callback must use the async builder.
    expectContractError(
      () =>
        createTrustedHostContext(policy, [], {
          verifyExternalControl: async () => true,
        }),
      "INVALID_INPUT",
    );

    const asyncHost = await createTrustedHostContextAsync(policy, [], {
      verifyExternalControl: async (control) => control.id === "ev-1",
    });
    expect(isTrustedHostContext(asyncHost)).toBe(true);
  });

  test("sync factory rejects async verifiers without unhandled rejections", async () => {
    const workspace = makeTempRoot("contracts-ws-");
    const policy = makePolicy(workspace, workspace, {
      verifiedExternalControls: [
        {
          id: "sk-verifier-evidence-canary",
          controls: ["network-egress"],
          verifier: "host",
          evidenceRef: "file:///sk-evidence-canary.json",
          expiresAt: "2999-01-01T00:00:00.000Z",
        },
      ],
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const delayed of [false, true]) {
        const error = expectContractError(
          () =>
            createTrustedHostContext(policy, [], {
              verifyExternalControl: async () => {
                if (delayed)
                  await new Promise<void>((resolve) => setImmediate(resolve));
                throw new Error("sk-verifier-rejection-canary");
              },
            }),
          "INVALID_INPUT",
        );
        expect(error.message).toContain("createTrustedHostContextAsync()");
        expectNoInputLeak(error, "sk-verifier-rejection-canary");
      }
      // Cross event-loop turns so both immediate and delayed rejections surface.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("verifier failures and evidence errors do not echo input or causes", async () => {
    const workspace = makeTempRoot("contracts-ws-");
    const secret = "sk-evidence-error-canary";
    const policy = makePolicy(workspace, workspace, {
      verifiedExternalControls: [
        {
          id: secret,
          controls: ["network-egress"],
          verifier: "host",
          evidenceRef: `file:///${secret}.json`,
          expiresAt: "2999-01-01T00:00:00.000Z",
        },
      ],
    });
    const fail = () => {
      throw new Error(secret, { cause: secret });
    };
    for (const verifier of [undefined, () => false, fail]) {
      expectNoInputLeak(
        expectContractError(
          () =>
            createTrustedHostContext(policy, [], {
              verifyExternalControl: verifier,
            }),
          "UNSUPPORTED_POLICY",
        ),
        secret,
      );
      expectNoInputLeak(
        await expectAsyncContractError(
          () =>
            createTrustedHostContextAsync(policy, [], {
              verifyExternalControl: verifier,
            }),
          "UNSUPPORTED_POLICY",
        ),
        secret,
      );
    }
    expectNoInputLeak(
      await expectAsyncContractError(
        () =>
          createTrustedHostContextAsync(policy, [], {
            verifyExternalControl: async () => fail(),
          }),
        "UNSUPPORTED_POLICY",
      ),
      secret,
    );
  });

  test("credentialGrants are host-authorized and validated", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const policy = makePolicy(workspace, workspace);
    const host = createTrustedHostContext(policy, [], {
      credentialGrants: [{ ref: "MY_REF", envNames: ["GITHUB_TOKEN"] }],
    });

    expect(
      host.credentialGrants.get("MY_REF")?.envNames.has("GITHUB_TOKEN"),
    ).toBe(true);
    // Header authorization is not inherited from an env grant.
    expect(
      host.credentialGrants.get("MY_REF")?.headerNames.has("Authorization"),
    ).toBe(false);

    expectContractError(
      () =>
        createTrustedHostContext(policy, [], {
          credentialGrants: [{ ref: "sk-secret-literal" }],
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        createTrustedHostContext(policy, [], {
          credentialGrants: [{ ref: "MY_REF" }, { ref: "MY_REF" }],
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        createTrustedHostContext(policy, [], {
          credentialGrants: [{ ref: "MY_REF", envNames: ["bad name"] }],
        }),
      "INVALID_INPUT",
    );
  });

  test("credential authorization cannot be widened through the context", async () => {
    const { request, workspace, temp } = await prepareValidContext();
    const grantInput: CredentialGrant[] = [
      {
        ref: "MY_CREDENTIAL",
        envNames: ["GITHUB_TOKEN"],
        headerNames: ["Authorization"],
      },
    ];
    const host = createTrustedHostContext(
      makePolicy(workspace, temp, {
        toolEnvGrants: ["GITHUB_TOKEN", "OTHER_TOKEN"],
      }),
      [],
      { credentialGrants: grantInput },
    );

    // Mutating the caller's own grant objects cannot widen the context.
    (grantInput[0]!.envNames as string[]).push("OTHER_TOKEN");
    (grantInput[0]!.headerNames as string[]).push("X-Anything");
    grantInput.push({ ref: "EXTRA_CREDENTIAL", envNames: ["OTHER_TOKEN"] });

    const grants = host.credentialGrants;
    const entry = grants.get("MY_CREDENTIAL")!;
    expect(grants.size).toBe(1);
    expect(entry.envNames.size).toBe(1);

    // Neither the mutator methods nor their prototypes can reach the data.
    expect(() =>
      (grants as unknown as Map<string, unknown>).set("MY_CREDENTIAL", {}),
    ).toThrow();
    expect(() =>
      (grants as unknown as Map<string, unknown>).delete("MY_CREDENTIAL"),
    ).toThrow();
    expect(() => (grants as unknown as Map<string, unknown>).clear()).toThrow();
    expect(() =>
      Map.prototype.set.call(
        grants as unknown as Map<string, CredentialGrantEntry>,
        "MY_CREDENTIAL",
        { envNames: new Set(), headerNames: new Set() },
      ),
    ).toThrow();
    expect(() =>
      Map.prototype.delete.call(
        grants as unknown as Map<string, CredentialGrantEntry>,
        "MY_CREDENTIAL",
      ),
    ).toThrow();

    expect(() =>
      (entry.envNames as unknown as Set<string>).add("OTHER_TOKEN"),
    ).toThrow();
    expect(() =>
      (entry.headerNames as unknown as Set<string>).add("X-Anything"),
    ).toThrow();
    expect(() =>
      Set.prototype.add.call(
        entry.envNames as unknown as Set<string>,
        "OTHER_TOKEN",
      ),
    ).toThrow();
    expect(() =>
      Set.prototype.clear.call(entry.headerNames as unknown as Set<string>),
    ).toThrow();

    expect(grants.size).toBe(1);
    expect(grants.has("MY_CREDENTIAL")).toBe(true);
    expect(grants.has("EXTRA_CREDENTIAL")).toBe(false);
    expect(entry.envNames.has("GITHUB_TOKEN")).toBe(true);
    expect(entry.envNames.has("OTHER_TOKEN")).toBe(false);
    expect([...entry.headerNames]).toEqual(["Authorization"]);

    // The read-only view is not the authority: authorization is unchanged.
    await expect(
      validateRunRequest(
        {
          ...request,
          mcpServers: [
            makeMcp("local", { envRefs: { OTHER_TOKEN: "MY_CREDENTIAL" } }),
          ],
        },
        host,
      ),
    ).rejects.toBeInstanceOf(ContractValidationError);
    await expect(
      validateRunRequest(
        {
          ...request,
          mcpServers: [
            makeMcp("local", {
              headerRefs: { "X-Anything": "MY_CREDENTIAL" },
            }),
          ],
        },
        host,
      ),
    ).rejects.toBeInstanceOf(ContractValidationError);

    // The originally granted pair still passes.
    await expect(
      validateRunRequest(
        {
          ...request,
          mcpServers: [
            makeMcp("local", {
              envRefs: { GITHUB_TOKEN: "MY_CREDENTIAL" },
              headerRefs: { Authorization: "MY_CREDENTIAL" },
            }),
          ],
        },
        host,
      ),
    ).resolves.toBeDefined();
  });

  test("host policy and MCP data cannot be mutated after creation", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const policy = makePolicy(workspace, workspace);
    const host = createTrustedHostContext(policy, [makeMcp("github")]);

    expect(Object.isFrozen(host.policy)).toBe(true);
    expect(Object.isFrozen(host.policy.approvedWorkspaceRoots)).toBe(true);
    expect(Object.isFrozen(host.mcpServers[0]!.transport)).toBe(true);

    expect(() => {
      (
        host.policy as unknown as { requiredControls: string[] }
      ).requiredControls = ["x"];
    }).toThrow();
    expect(() => {
      (host.policy.approvedWorkspaceRoots as string[]).push("/evil");
    }).toThrow();
    expect(() => {
      (
        host.mcpServers[0]!.transport as unknown as { command: string }
      ).command = "evil";
    }).toThrow();
    expect(() => {
      (host.mcpServers as McpServerDefinition[]).push(makeMcp("other"));
    }).toThrow();

    expect(host.policy.requiredControls).toEqual([]);
    expect(host.policy.approvedWorkspaceRoots).toEqual([workspace]);
    expect(host.mcpServers).toHaveLength(1);
    expect(host.mcpServers[0]!.transport).toEqual({
      type: "stdio",
      command: "node",
      argv: ["server.js"],
    });
  });

  test("remembers and uses only the external evidence the verifier approved", async () => {
    const { request, workspace, temp } = await prepareValidContext();
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const approved: string[] = [];
    const policy = makePolicy(workspace, temp, {
      verifiedExternalControls: [
        {
          id: "ev-1",
          controls: ["network-egress"],
          verifier: "host",
          evidenceRef: "file:///ev/1",
          expiresAt: "2026-06-01T00:00:00.000Z",
        },
        {
          id: "ev-2",
          controls: ["command-deny"],
          verifier: "host",
          evidenceRef: "file:///ev/2",
          expiresAt: "2026-06-01T00:00:00.000Z",
        },
      ],
    });
    const host = createTrustedHostContext(policy, [], {
      verifyExternalControl: (control) => {
        approved.push(control.id);
        return true;
      },
    });

    expect(approved).toEqual(["ev-1", "ev-2"]);
    expect(Object.isFrozen(host.policy.verifiedExternalControls)).toBe(true);
    expect(Object.isFrozen(host.policy.verifiedExternalControls[0])).toBe(true);
    expect(() => {
      (host.policy.verifiedExternalControls as unknown as unknown[]).push({});
    }).toThrow();

    // The verifier-approved state is a snapshot: evidence added to the
    // caller's policy object afterwards is not part of the context.
    (
      policy.verifiedExternalControls as unknown as {
        id: string;
        controls: string[];
        verifier: string;
        evidenceRef: string;
        expiresAt: string;
      }[]
    ).push({
      id: "ev-3",
      controls: ["not-covered"],
      verifier: "host",
      evidenceRef: "file:///ev/3",
      expiresAt: "2026-06-01T00:00:00.000Z",
    });
    (policy.verifiedExternalControls[0]!.controls as string[]).push(
      "not-covered",
    );

    const covered: AgentRunRequest = {
      ...request,
      policy: {
        profile: "external-sandbox",
        requiredControls: ["network-egress", "command-deny"],
      },
    };
    await expect(
      validateRunRequest(covered, host, { now }),
    ).resolves.toBeDefined();

    const uncovered: AgentRunRequest = {
      ...covered,
      policy: {
        profile: "external-sandbox",
        requiredControls: ["not-covered"],
      },
    };
    await expect(
      validateRunRequest(uncovered, host, { now }),
    ).rejects.toBeInstanceOf(ContractValidationError);
  });

  test("rejects a raw host policy that still carries schemaVersion", () => {
    const workspace = makeTempRoot("contracts-ws-");
    expectContractError(
      () =>
        parseTrustedHostPolicy({
          schemaVersion: 1,
          ...makePolicy(workspace, workspace),
        }),
      "INVALID_INPUT",
    );
  });

  test("parseHostPolicyFile requires schemaVersion 1 and valid roots", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const policy = makePolicy(workspace, workspace);

    const parsed = parseHostPolicyFile({ schemaVersion: 1, ...policy });
    expect(parsed.approvedWorkspaceRoots).toEqual([workspace]);
    expect("schemaVersion" in parsed).toBe(false);

    expectContractError(
      () => parseHostPolicyFile({ ...policy }),
      "INVALID_INPUT",
    );
    expectContractError(
      () => parseHostPolicyFile({ schemaVersion: 2, ...policy }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseHostPolicyFile({
          schemaVersion: 1,
          ...policy,
          approvedWorkspaceRoots: ["relative/path"],
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseHostPolicyFile({
          schemaVersion: 1,
          ...policy,
          enforcedNativeDenyRules: { unknown: ["x"] },
        }),
      "INVALID_INPUT",
    );
  });

  test("host policy file schema exposes the versioned file shape", () => {
    expect(hostPolicyFileSchema.safeParse({ schemaVersion: 1 }).success).toBe(
      false,
    );
    expect(trustedHostPolicySchema.safeParse({}).success).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * Host-dependent request validation
 * ------------------------------------------------------------------------ */

async function prepareValidContext(): Promise<{
  workspace: string;
  temp: string;
  requestFile: string;
  request: AgentRunRequest;
  policy: TrustedHostPolicy;
  host: ReturnType<typeof createTrustedHostContext>;
}> {
  const workspace = makeTempRoot("contracts-ws-");
  const temp = makeTempRoot("contracts-tmp-");
  const requestFile = join(temp, "request.txt");
  writeFileSync(requestFile, "do it");
  const request = makeRequest(workspace, requestFile);
  const policy = makePolicy(workspace, temp);
  const host = createTrustedHostContext(policy);
  return { workspace, temp, requestFile, request, policy, host };
}

describe("validateRunRequest", () => {
  test("resolves real paths for a well-formed request", async () => {
    const { workspace, temp, requestFile, request, host } =
      await prepareValidContext();

    const contextFile = join(temp, "context.txt");
    const appendFile = join(temp, "append.txt");
    const schemaFile = join(temp, "schema.json");
    const executable = join(temp, "cli.js");
    for (const path of [contextFile, appendFile, schemaFile, executable]) {
      writeFileSync(path, "x");
    }

    const { request: checked, paths } = await validateRunRequest(
      {
        ...request,
        prompt: {
          requestFile,
          contextFile,
          appendSystemPromptFile: appendFile,
        },
        outputSchemaFile: schemaFile,
        installation: { policy: "managed", executablePath: executable },
      },
      host,
    );

    expect(checked.prompt.contextFile).toBe(contextFile);
    expect(paths.cwd).toBe(realpathSync(workspace));
    expect(paths.requestFile).toBe(realpathSync(requestFile));
    expect(paths.contextFile).toBe(realpathSync(contextFile));
    expect(paths.appendSystemPromptFile).toBe(realpathSync(appendFile));
    expect(paths.outputSchemaFile).toBe(realpathSync(schemaFile));
    expect(paths.executablePath).toBe(realpathSync(executable));
    expect(temp).not.toBe(workspace);
  });

  test("rejects cwd or prompt files outside approved roots", async () => {
    const { request, host } = await prepareValidContext();
    const outside = makeTempRoot("contracts-outside-");
    const outsideFile = join(outside, "request.txt");
    writeFileSync(outsideFile, "do it");

    await expect(
      validateRunRequest({ ...request, cwd: outside }, host),
    ).rejects.toBeInstanceOf(ContractValidationError);

    await expect(
      validateRunRequest(
        { ...request, prompt: { requestFile: outsideFile } },
        host,
      ),
    ).rejects.toBeInstanceOf(ContractValidationError);
  });

  test("rejects realpath escapes through symlinks or Windows junctions", async () => {
    const { request, host, workspace } = await prepareValidContext();
    const outside = makeTempRoot("contracts-outside-");
    const outsideFile = join(outside, "request.txt");
    writeFileSync(outsideFile, "outside");
    const directoryLink = join(workspace, "linked-directory");
    // Junctions avoid the Windows privilege requirement for directory symlinks.
    // Permission failures are test failures; do not silently skip boundary checks.
    symlinkSync(
      outside,
      directoryLink,
      process.platform === "win32" ? "junction" : "dir",
    );
    let linkedFile = join(directoryLink, "request.txt");
    if (process.platform !== "win32") {
      linkedFile = join(workspace, "linked-file.txt");
      symlinkSync(outsideFile, linkedFile, "file");
    }
    expect(realpathSync(linkedFile)).toBe(realpathSync(outsideFile));
    expect(realpathSync(directoryLink)).toBe(realpathSync(outside));

    for (const escapedRequest of [
      { ...request, prompt: { requestFile: linkedFile } },
      { ...request, cwd: directoryLink },
      {
        ...request,
        mcpServers: [
          makeMcp("local", {
            transport: {
              type: "stdio" as const,
              command: "node",
              argv: [],
              cwd: directoryLink,
            },
          }),
        ],
      },
    ]) {
      const error = await expectAsyncContractError(
        () => validateRunRequest(escapedRequest, host),
        "UNSUPPORTED_POLICY",
      );
      expectNoInputLeak(error, outside, linkedFile, directoryLink);
    }
  });

  test("rejects missing prompt files and missing executables", async () => {
    const { temp, request, host } = await prepareValidContext();

    await expect(
      validateRunRequest(
        { ...request, prompt: { requestFile: join(temp, "missing.txt") } },
        host,
      ),
    ).rejects.toBeInstanceOf(ContractValidationError);

    await expect(
      validateRunRequest(
        {
          ...request,
          installation: {
            policy: "preinstalled",
            executablePath: join(temp, "missing-cli.js"),
          },
        },
        host,
      ),
    ).rejects.toBeInstanceOf(ContractValidationError);
  });

  test("rejects protected and host-conflicting MCP servers", async () => {
    const { request, policy } = await prepareValidContext();
    const protectedHost = createTrustedHostContext(
      makePolicy(
        policy.approvedWorkspaceRoots[0]!,
        policy.approvedTempRoots[0]!,
        {
          protectedMcpServerIds: ["github"],
        },
      ),
    );

    await expect(
      validateRunRequest(
        { ...request, mcpServers: [makeMcp("github")] },
        protectedHost,
      ),
    ).rejects.toBeInstanceOf(ContractValidationError);

    const conflictedHost = createTrustedHostContext(policy, [
      makeMcp("github"),
    ]);
    await expect(
      validateRunRequest(
        { ...request, mcpServers: [makeMcp("github")] },
        conflictedHost,
      ),
    ).rejects.toBeInstanceOf(ContractValidationError);
  });

  test("env and header refs are authorized independently", async () => {
    const { request, workspace, temp } = await prepareValidContext();
    const ref = "MY_CREDENTIAL";

    const host = createTrustedHostContext(
      makePolicy(workspace, temp, {
        toolEnvGrants: ["GITHUB_TOKEN", "OTHER_TOKEN"],
      }),
      [],
      {
        credentialGrants: [
          {
            ref,
            envNames: ["GITHUB_TOKEN"],
            headerNames: ["Authorization"],
          },
        ],
      },
    );

    const allowed = makeMcp("local", {
      envRefs: { GITHUB_TOKEN: ref },
      headerRefs: { Authorization: ref },
    });
    await expect(
      validateRunRequest({ ...request, mcpServers: [allowed] }, host),
    ).resolves.toBeDefined();

    // toolEnvGrants only authorizes env names, so an ungranted name fails.
    const envNameNotGranted = makeMcp("local", {
      envRefs: { UNLISTED_TOKEN: ref },
    });
    await expect(
      validateRunRequest({ ...request, mcpServers: [envNameNotGranted] }, host),
    ).rejects.toBeInstanceOf(ContractValidationError);

    // The env grant does not authorize the header name (no auto-inheritance).
    const headerNotGranted = makeMcp("local", {
      headerRefs: { "X-Api-Key": ref },
    });
    await expect(
      validateRunRequest({ ...request, mcpServers: [headerNotGranted] }, host),
    ).rejects.toBeInstanceOf(ContractValidationError);

    // The ref itself must be in credentialGrants.
    const refNotGranted = makeMcp("local", {
      envRefs: { GITHUB_TOKEN: "OTHER_REF" },
    });
    await expect(
      validateRunRequest({ ...request, mcpServers: [refNotGranted] }, host),
    ).rejects.toBeInstanceOf(ContractValidationError);
  });

  test("rejects an MCP stdio cwd outside approved roots", async () => {
    const { request, host } = await prepareValidContext();
    const outside = makeTempRoot("contracts-outside-");
    const server = makeMcp("local", {
      transport: { type: "stdio", command: "node", argv: [], cwd: outside },
    });

    await expect(
      validateRunRequest({ ...request, mcpServers: [server] }, host),
    ).rejects.toBeInstanceOf(ContractValidationError);
  });

  test("external-sandbox needs unexpired evidence covering required controls", async () => {
    const { request, workspace, temp } = await prepareValidContext();
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const evidence = {
      id: "ev-1",
      controls: ["network-egress"],
      verifier: "host",
      evidenceRef: "file:///policy/evidence.json",
      expiresAt: "2026-06-01T00:00:00.000Z",
    };
    const sandboxRequest: AgentRunRequest = {
      ...request,
      policy: {
        profile: "external-sandbox",
        requiredControls: ["network-egress"],
      },
    };

    const withoutEvidence = createTrustedHostContext(
      makePolicy(workspace, temp),
    );
    await expect(
      validateRunRequest(sandboxRequest, withoutEvidence, { now }),
    ).rejects.toBeInstanceOf(ContractValidationError);

    const withEvidence = createTrustedHostContext(
      makePolicy(workspace, temp, { verifiedExternalControls: [evidence] }),
      [],
      { verifyExternalControl: () => true },
    );
    await expect(
      validateRunRequest(sandboxRequest, withEvidence, { now }),
    ).resolves.toBeDefined();

    const uncovered: AgentRunRequest = {
      ...sandboxRequest,
      policy: {
        profile: "external-sandbox",
        requiredControls: ["command-deny"],
      },
    };
    await expect(
      validateRunRequest(uncovered, withEvidence, { now }),
    ).rejects.toBeInstanceOf(ContractValidationError);
  });

  test("a host-declared control is not exempt from external evidence", async () => {
    const { request, workspace, temp } = await prepareValidContext();
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const evidence = {
      id: "ev-1",
      controls: ["network-egress"],
      verifier: "host",
      evidenceRef: "file:///policy/evidence.json",
      expiresAt: "2026-06-01T00:00:00.000Z",
    };
    const host = createTrustedHostContext(
      makePolicy(workspace, temp, {
        // Declaring the control on the host must not satisfy validation.
        requiredControls: ["declared-control"],
        verifiedExternalControls: [evidence],
      }),
      [],
      { verifyExternalControl: () => true },
    );
    const sandboxRequest: AgentRunRequest = {
      ...request,
      policy: { profile: "external-sandbox", requiredControls: [] },
    };

    await expect(
      validateRunRequest(sandboxRequest, host, { now }),
    ).rejects.toBeInstanceOf(ContractValidationError);

    const coveringHost = createTrustedHostContext(
      makePolicy(workspace, temp, {
        requiredControls: ["declared-control"],
        verifiedExternalControls: [
          { ...evidence, id: "ev-2", controls: ["declared-control"] },
        ],
      }),
      [],
      { verifyExternalControl: () => true },
    );
    await expect(
      validateRunRequest(sandboxRequest, coveringHost, { now }),
    ).resolves.toBeDefined();
  });

  test("rejects expired external evidence even outside external-sandbox", async () => {
    const { request, workspace, temp } = await prepareValidContext();
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const expired = {
      id: "ev-old",
      controls: ["network-egress"],
      verifier: "host",
      evidenceRef: "file:///policy/evidence.json",
      expiresAt: "2025-01-01T00:00:00.000Z",
    };
    const host = createTrustedHostContext(
      makePolicy(workspace, temp, { verifiedExternalControls: [expired] }),
      [],
      { verifyExternalControl: () => true },
    );

    await expect(
      validateRunRequest(request, host, { now }),
    ).rejects.toBeInstanceOf(ContractValidationError);
  });
});

/* --------------------------------------------------------------------------
 * Outcomes and presence semantics
 * ------------------------------------------------------------------------ */

describe("parseAgentRunOutcome", () => {
  test("keeps structuredOutput false, 0 and null by presence", () => {
    for (const value of [false, 0, null] as const) {
      const outcome = parseAgentRunOutcome(
        makeOutcome({ structuredOutput: value }),
      );
      expect(outcome.structuredOutput).toBe(value);
      expect(hasStructuredOutput(outcome)).toBe(true);
    }

    const absent = parseAgentRunOutcome(makeOutcome());
    expect(hasStructuredOutput(absent)).toBe(false);
    expect(absent.structuredOutput).toBeUndefined();
  });

  test("keeps an empty finalText and false flags", () => {
    const outcome = parseAgentRunOutcome(
      makeOutcome({ finalText: "", status: "success" }),
    );
    expect(outcome.finalText).toBe("");
    expect(hasStructuredOutput(outcome)).toBe(false);
  });

  test("enforces conclusion/status and session backend consistency", () => {
    expectContractError(
      () =>
        parseAgentRunOutcome(
          makeOutcome({ status: "cancelled", conclusion: "success" }),
        ),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunOutcome(
          makeOutcome({
            status: "success",
            conclusion: "failure",
          }),
        ),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunOutcome({
          ...makeOutcome(),
          session: { backend: "codebuddy", id: "s-1" },
        }),
      "INVALID_INPUT",
    );
  });

  test("rejects unknown fields, unknown error codes and bad durations", () => {
    expectContractError(
      () => parseAgentRunOutcome({ ...makeOutcome(), unknown: true }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunOutcome({
          ...makeOutcome(),
          error: { code: "NOT_A_CODE", message: "x" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () => parseAgentRunOutcome(makeOutcome({ durationMs: -1 })),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseAgentRunOutcome({
          ...makeOutcome(),
          cleanupErrors: [{ code: "BAD", message: "x", critical: true }],
        }),
      "INVALID_INPUT",
    );

    const withCleanupWarning = parseAgentRunOutcome(
      makeOutcome({
        cleanupErrors: [
          { code: "CLEANUP_ERROR", message: "x", critical: false },
        ],
      }),
    );
    expect(withCleanupWarning.cleanupErrors?.[0]?.critical).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * Adapter events
 * ------------------------------------------------------------------------ */

describe("backend events", () => {
  test("parses each adapter event kind", () => {
    const events = [
      {
        kind: "session.started",
        data: { session: { backend: "codex", id: "s-1" } },
      },
      {
        kind: "message",
        data: { role: "assistant", text: "line1\nline2" },
      },
      {
        kind: "tool.started",
        data: { tool: "Bash", nativeId: "t-1", input: { cmd: "ls" } },
      },
      {
        kind: "tool.finished",
        data: { tool: "Bash", nativeId: "t-1", status: "success", exitCode: 0 },
      },
      { kind: "file.changed", data: { path: "src/a.ts", change: "modified" } },
      {
        kind: "usage.updated",
        data: {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 3,
          costUsd: null,
        },
      },
      {
        kind: "diagnostic",
        data: {
          severity: "warning",
          code: "unknown-event",
          message: "ignored",
          details: { rawType: "x" },
        },
      },
    ] as const;

    for (const event of events) {
      expect(parseBackendEvent(event).kind).toBe(event.kind);
    }
    expect(backendEventSchema.safeParse(events[1]).success).toBe(true);
  });

  test("adapters cannot emit runner-owned run.started/run.finished", () => {
    expect(
      backendEventSchema.safeParse({ kind: "run.started", data: {} }).success,
    ).toBe(false);
    expect(
      backendEventSchema.safeParse({ kind: "run.finished", data: {} }).success,
    ).toBe(false);
    expect(isRunnerOwnedEventKind("run.started")).toBe(true);
    expect(isRunnerOwnedEventKind("message")).toBe(false);
  });

  test("rejects unknown event data and non-JSON details", () => {
    expectContractError(
      () =>
        parseBackendEvent({
          kind: "message",
          data: { role: "assistant", text: "x", extra: true },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseBackendEvent({
          kind: "diagnostic",
          data: {
            severity: "info",
            code: "x",
            message: "y",
            details: { bad: undefined },
          },
        }),
      "INVALID_INPUT",
    );
  });

  test("usage keeps null distinct from missing and rejects empty metrics", () => {
    const parsed = parseBackendEvent({
      kind: "usage.updated",
      data: { scope: "session", mode: "delta", totalTokens: null },
    });
    expect(parsed.kind).toBe("usage.updated");
    if (parsed.kind === "usage.updated") {
      expect(parsed.data.totalTokens).toBeNull();
      expect("inputTokens" in parsed.data).toBe(false);
    }

    expectContractError(
      () =>
        parseBackendEvent({
          kind: "usage.updated",
          data: { scope: "turn", mode: "snapshot" },
        }),
      "INVALID_INPUT",
    );
    expectContractError(
      () =>
        parseBackendEvent({
          kind: "usage.updated",
          data: { scope: "turn", mode: "snapshot", inputTokens: -1 },
        }),
      "INVALID_INPUT",
    );
  });
});

/* --------------------------------------------------------------------------
 * Targeted format / type checks
 * ------------------------------------------------------------------------ */

describe("contract field formats", () => {
  test("absolute path and identifier formats", () => {
    const workspace = makeTempRoot("contracts-ws-");
    expect(absolutePathSchema.safeParse(workspace).success).toBe(true);
    expect(absolutePathSchema.safeParse("relative").success).toBe(false);
    expect(absolutePathSchema.safeParse("bad\npath").success).toBe(false);

    expect(identifierSchema.safeParse("network-egress").success).toBe(true);
    expect(identifierSchema.safeParse("bad name").success).toBe(false);
  });

  test("credential ref ids reject obvious secret literals", () => {
    for (const value of ["GITHUB_TOKEN", "github-mcp", "auth.token"]) {
      expect(credentialRefIdSchema.safeParse(value).success).toBe(true);
    }
    for (const value of [
      "sk-abcdef",
      "ghp_abcdef",
      "AKIAEXAMPLE",
      "eyJhbGciOi.payload.sig",
      "-----BEGIN PRIVATE KEY-----",
    ]) {
      expect(credentialRefIdSchema.safeParse(value).success).toBe(false);
    }
  });

  test("jsonValueSchema accepts JSON only", () => {
    expect(jsonValueSchema.safeParse({ a: [1, "x", null, true] }).success).toBe(
      true,
    );
    for (const value of [NaN, Infinity, { a: undefined }, () => 1]) {
      expect(jsonValueSchema.safeParse(value).success).toBe(false);
    }
  });

  test("run error codes and backend option schemas are closed sets", () => {
    for (const code of RUN_ERROR_CODES) {
      expect(runErrorCodeSchema.safeParse(code).success).toBe(true);
    }
    expect(runErrorCodeSchema.safeParse("NOPE").success).toBe(false);

    expect(codexBackendOptionsSchema.safeParse({}).success).toBe(true);
    expect(
      codexBackendOptionsSchema.safeParse({ sandbox: "workspace-write" })
        .success,
    ).toBe(true);
    expect(
      codexBackendOptionsSchema.safeParse({ sandbox: "read-everything" })
        .success,
    ).toBe(false);
  });

  test("schema errors are recognized and wrapped without input values", () => {
    const result = mcpServerDefinitionSchema.safeParse({ id: "x" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(isZodErrorLike(result.error)).toBe(true);
    }

    const error = expectContractError(
      () => parseAgentRunRequest({ backend: "codex" }),
      "INVALID_INPUT",
    );
    expect(error.issues.length).toBeGreaterThan(0);
    expect(error.message).toContain("Invalid agent run request");
  });

  test("manual duplicate errors do not echo arbitrary ids, paths or credential refs", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const request = makeRequest(workspace, join(workspace, "request.txt"));
    for (const id of ["arbitrary-private-id", "sk-duplicate-canary"]) {
      expectNoInputLeak(
        expectContractError(
          () =>
            parseAgentRunRequest({
              ...request,
              mcpServers: [makeMcp(id), makeMcp(id)],
            }),
          "INVALID_INPUT",
        ),
        id,
      );
      expectNoInputLeak(
        expectContractError(
          () =>
            createTrustedHostContext(makePolicy(workspace, workspace), [
              makeMcp(id),
              makeMcp(id),
            ]),
          "INVALID_INPUT",
        ),
        id,
      );
    }
    expectNoInputLeak(
      expectContractError(
        () =>
          parseTrustedHostPolicy(
            makePolicy(workspace, workspace, {
              approvedWorkspaceRoots: [workspace, workspace],
            }),
          ),
        "INVALID_INPUT",
      ),
      workspace,
    );
    const ref = "PRIVATE_CREDENTIAL_REF";
    expectNoInputLeak(
      expectContractError(
        () =>
          createTrustedHostContext(makePolicy(workspace, workspace), [], {
            credentialGrants: [{ ref }, { ref }],
          }),
        "INVALID_INPUT",
      ),
      ref,
    );
    // Public TypeScript entry points still receive untyped runtime input.
    for (const options of [null, {}]) {
      expectNoInputLeak(
        expectContractError(
          () =>
            parseBackendOptions(
              "sk-unknown-backend-canary" as AgentRunRequest["backend"],
              options,
            ),
          "INVALID_INPUT",
        ),
        "sk-unknown-backend-canary",
      );
    }
  });

  test("unexpected parser exceptions do not expose input or raw causes", () => {
    const secret = "sk-parser-exception-canary";
    const input = {
      get backend() {
        throw new Error(secret, { cause: secret });
      },
    };
    expectNoInputLeak(
      expectContractError(() => parseAgentRunRequest(input), "INVALID_INPUT"),
      secret,
    );
  });

  test("manual filesystem errors do not echo sensitive paths or retain causes", async () => {
    const { request, host, temp } = await prepareValidContext();
    const missing = join(temp, "sk-private-path-canary.txt");
    const directory = makeTempRoot("sk-private-directory-canary-");
    for (const invalidRequest of [
      { ...request, prompt: { requestFile: missing } },
      {
        ...request,
        installation: { ...request.installation, executablePath: missing },
      },
      { ...request, prompt: { requestFile: directory } },
      { ...request, cwd: request.prompt.requestFile },
    ]) {
      expectNoInputLeak(
        await expectAsyncContractError(
          () => validateRunRequest(invalidRequest, host),
          "INVALID_INPUT",
        ),
        missing,
        directory,
        temp,
        "sk-private-path-canary",
      );
    }
    const invalidHost = createTrustedHostContext(makePolicy(missing, temp));
    expectNoInputLeak(
      await expectAsyncContractError(
        () => validateRunRequest(request, invalidHost),
        "INVALID_INPUT",
      ),
      missing,
      temp,
    );
  });

  test("manual MCP policy and expired evidence errors do not echo ids or credentials", async () => {
    const { request, workspace, temp, policy } = await prepareValidContext();
    const id = "sk-policy-id-canary";
    const server = makeMcp(id);
    for (const host of [
      createTrustedHostContext(
        makePolicy(workspace, temp, { protectedMcpServerIds: [id] }),
      ),
      createTrustedHostContext(policy, [server]),
    ]) {
      const error = await expectAsyncContractError(
        () => validateRunRequest({ ...request, mcpServers: [server] }, host),
        host.mcpServers.length ? "INVALID_INPUT" : "UNSUPPORTED_POLICY",
      );
      expectNoInputLeak(error, id);
    }
    const ref = "PRIVATE_CREDENTIAL_REF";
    const envName = "PRIVATE_ENV_NAME";
    const headerName = "Private-Header";
    for (const [mcp, grantedNames] of [
      [makeMcp(id, { envRefs: { [envName]: ref } }), []],
      [makeMcp(id, { envRefs: { [envName]: ref } }), [envName]],
      [makeMcp(id, { headerRefs: { [headerName]: ref } }), []],
    ] as const) {
      const host = createTrustedHostContext(
        makePolicy(workspace, temp, { toolEnvGrants: grantedNames }),
      );
      expectNoInputLeak(
        await expectAsyncContractError(
          () => validateRunRequest({ ...request, mcpServers: [mcp] }, host),
          "UNSUPPORTED_POLICY",
        ),
        id,
        ref,
        envName,
        headerName,
      );
    }
    const expiredHost = createTrustedHostContext(
      makePolicy(workspace, temp, {
        verifiedExternalControls: [
          {
            id,
            controls: ["network-egress"],
            verifier: "host",
            evidenceRef: `file:///${id}.json`,
            expiresAt: "2020-01-01T00:00:00.000Z",
          },
        ],
      }),
      [],
      { verifyExternalControl: () => true },
    );
    expectNoInputLeak(
      await expectAsyncContractError(
        () =>
          validateRunRequest(request, expiredHost, {
            now: Date.parse("2026-01-01T00:00:00.000Z"),
          }),
        "UNSUPPORTED_POLICY",
      ),
      id,
    );
  });

  test("sanitizes secret keys/unknown fields and drops the raw Zod cause", () => {
    const workspace = makeTempRoot("contracts-ws-");
    const base = makeRequest(workspace, join(workspace, "request.txt"));

    // Unknown field whose name is secret-looking must not appear anywhere.
    const unknownField = expectContractError(
      () => parseAgentRunRequest({ ...base, "sk-supersecretfield": 1 }),
      "INVALID_INPUT",
    );
    expect(unknownField.message).not.toContain("sk-supersecretfield");
    expect(JSON.stringify(unknownField)).not.toContain("sk-supersecretfield");
    expect((unknownField as { cause?: unknown }).cause).toBeUndefined();

    // A dynamic record key is anonymized and its value is never echoed.
    const dynamicKey = expectContractError(
      () =>
        parseMcpServerDefinition({
          id: "local",
          required: false,
          transport: { type: "stdio", command: "node", argv: [] },
          envRefs: { "sk-supersecret-key": 42 },
          toolGrants: [],
        }),
      "INVALID_INPUT",
    );
    expect(dynamicKey.message).not.toContain("sk-supersecret-key");
    expect(JSON.stringify(dynamicKey)).not.toContain("sk-supersecret-key");
    expect(
      dynamicKey.issues.some((issue) =>
        issue.path.some((segment) => segment === "[key]"),
      ),
    ).toBe(true);

    // Backend-option validation also routes through the same sanitizer.
    const backendOptionKey = expectContractError(
      () =>
        parseAgentRunRequest({
          ...base,
          backend: "codex",
          backendOptions: { "sk-supersecretoption": 1 },
        }),
      "INVALID_INPUT",
    );
    expect(backendOptionKey.message).not.toContain("sk-supersecretoption");
    expect(JSON.stringify(backendOptionKey)).not.toContain(
      "sk-supersecretoption",
    );

    // Unknown-field messages are controlled, so the field name is not echoed.
    const unknownMcp = expectContractError(
      () =>
        parseMcpServerDefinition({
          id: "local",
          required: false,
          transport: { type: "stdio", command: "node", argv: [] },
          envRefs: {},
          toolGrants: [],
          superSecretOption: true,
        }),
      "INVALID_INPUT",
    );
    expect(unknownMcp.message).not.toContain("superSecretOption");
    expect(JSON.stringify(unknownMcp)).not.toContain("superSecretOption");
  });
});

test("rejects the removed backend on an otherwise valid request", () => {
  const workspace = makeTempRoot("contracts-ws-");
  expectContractError(
    () =>
      parseAgentRunRequest({
        ...makeRequest(workspace, join(workspace, "request.txt")),
        backend: "claude",
      }),
    "INVALID_INPUT",
  );
});
