import { describe, expect, test } from "bun:test";
import {
  createTrustedHostContext,
  type CredentialGrant,
} from "../src/contracts";
import {
  buildRuntimeEnvironment,
  buildClaudeRuntimeEnvironment,
  isRuntimeEnvironment,
} from "../src/runtime/environment";

const configDir = process.cwd();
function host(credentialGrants: readonly CredentialGrant[] = []) {
  return createTrustedHostContext(
    {
      target: "linux-remote",
      approvedWorkspaceRoots: [configDir],
      approvedTempRoots: [configDir],
      requiredControls: [],
      enforcedNativeDenyRules: {},
      protectedMcpServerIds: [],
      trustedConfigPaths: [],
      toolEnvGrants: [],
      verifiedExternalControls: [],
    },
    [],
    { credentialGrants },
  );
}

describe("runtime environment", () => {
  test("Claude derivation preserves provenance and cannot rebrand arbitrary overrides", () => {
    const source = buildRuntimeEnvironment({
      host: host(),
      configDir,
      system: { TEMP: "outside" },
    });
    const env = buildClaudeRuntimeEnvironment(source, {
      ANTHROPIC_PROFILE: "default",
    });
    expect(isRuntimeEnvironment(env)).toBe(true);
    expect(Object.isFrozen(env)).toBe(true);
    expect(env.TEMP).toBe(configDir);
    expect(env.APPDATA).toBe(configDir);
    expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(env.ANTHROPIC_PROFILE).toBe("default");
    expect(() => buildClaudeRuntimeEnvironment({ ...source })).toThrow(
      "not authorized",
    );
    for (const override of [
      { PATH: "other" },
      { ANTHROPIC_API_KEY: "secret" },
      { NODE_OPTIONS: "--require secret" },
      { ANTHROPIC_PROFILE: "line\nbreak" },
    ])
      expect(() => buildClaudeRuntimeEnvironment(source, override)).toThrow(
        "not authorized",
      );
  });
  test("replaces ambient env with explicit case-normalized system allowlist", () => {
    const env = buildRuntimeEnvironment({
      host: host(),
      configDir,
      system: {
        Path: "host-path",
        systemroot: "host-root",
        ComSpec: "host-shell",
        TEMP: "host-temp",
        https_proxy: "http://host-proxy",
        NODE_EXTRA_CA_CERTS: "host-cert",
        HOME: "personal-home",
        GITHUB_TOKEN: "github-secret",
        GH_TOKEN: "gh-secret",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-secret",
        VSCODE_TOKEN: "ide-secret",
        CODEBUDDY_TOKEN: "ide-secret",
        NODE_OPTIONS: "--require injection",
        LD_PRELOAD: "injection",
        BASH_ENV: "injection",
        NPM_CONFIG_USERCONFIG: "personal",
      },
    });
    expect(env.PATH).toBe("host-path");
    expect(env.SystemRoot).toBe("host-root");
    expect(env.ComSpec).toBe("host-shell");
    expect(env.TEMP).toBe("host-temp");
    expect(env.HTTPS_PROXY).toBe("http://host-proxy");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("host-cert");
    expect(env.HOME).toBe(configDir);
    expect(env.CODEX_HOME).toBe(configDir);
    expect(JSON.stringify(env)).not.toContain("secret");
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(isRuntimeEnvironment(env)).toBe(true);
    expect(isRuntimeEnvironment({ ...env })).toBe(false);
    expect(Object.isFrozen(env)).toBe(true);
    expect(buildRuntimeEnvironment({ host: host(), configDir }).PATH).toBe("");
  });

  test("credentials require an exact host-granted ref and destination", () => {
    const trusted = host([{ ref: "model", envNames: ["OPENAI_API_KEY"] }]);
    const env = buildRuntimeEnvironment({
      host: trusted,
      configDir,
      credentialRefs: { OPENAI_API_KEY: "model" },
      resolveCredential: () => "secret-value",
    });
    expect(env.OPENAI_API_KEY).toBe("secret-value");
    const rejectedRefs: Record<string, string>[] = [
      { ANTHROPIC_API_KEY: "model" },
      { OPENAI_API_KEY: "other" },
    ];
    for (const refs of rejectedRefs) {
      expect(() =>
        buildRuntimeEnvironment({
          host: trusted,
          configDir,
          credentialRefs: refs,
          resolveCredential: () => "secret-value",
        }),
      ).toThrow("not authorized");
    }
    expect(() =>
      buildRuntimeEnvironment({ host: { ...trusted }, configDir }),
    ).toThrow("not authorized");
  });

  test("even host grants cannot inject runtime config through credential mappings", () => {
    for (const name of [
      "NODE_OPTIONS",
      "BASH_ENV",
      "LD_PRELOAD",
      "NPM_CONFIG_TOKEN",
      "TOKEN_COMMAND",
      "PATH",
    ]) {
      let resolved = false;
      expect(() =>
        buildRuntimeEnvironment({
          host: host([{ ref: "credential", envNames: [name] }]),
          configDir,
          credentialRefs: { [name]: "credential" },
          resolveCredential: () => {
            resolved = true;
            return "secret";
          },
        }),
      ).toThrow("not authorized");
      expect(resolved).toBe(false);
    }
  });

  test("rejects ambiguous Windows names and NUL; masks resolver exceptions", () => {
    expect(() =>
      buildRuntimeEnvironment({
        host: host(),
        configDir,
        system: { PATH: "first", Path: "second" },
      }),
    ).toThrow("not authorized");
    expect(() =>
      buildRuntimeEnvironment({
        host: host(),
        configDir,
        system: { TEMP: "bad\0value" },
      }),
    ).toThrow("not authorized");
    expect(() =>
      buildRuntimeEnvironment({ host: host(), configDir: "relative" }),
    ).toThrow("not authorized");
    try {
      buildRuntimeEnvironment({
        host: host([{ ref: "key", envNames: ["OPENAI_API_KEY"] }]),
        configDir,
        credentialRefs: { OPENAI_API_KEY: "key" },
        resolveCredential: () => {
          throw new Error("raw-secret");
        },
      });
      throw new Error("Expected failure");
    } catch (error) {
      expect(String(error)).not.toContain("raw-secret");
      expect((error as Error).cause).toBeUndefined();
    }
  });
});
