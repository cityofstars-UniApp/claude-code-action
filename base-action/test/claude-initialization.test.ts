import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { BACKEND_CANDIDATES } from "../src/backends/registry";
import { join } from "node:path";
import { createClaudeBackend } from "../src/backends/claude/adapter";
import {
  executeClaude,
  type ClaudeQuery,
  type Query,
  type SDKResultMessage,
} from "../src/backends/claude/execution";
import {
  createClaudeInitializer,
  type ClaudeInitializationContext,
  type ClaudeInitializationOptions,
  type ClaudeInitializer,
} from "../src/backends/claude/initialization";
import {
  createTrustedHostContext,
  type AgentBackend,
  type AgentRunRequest,
} from "../src/contracts";
import { createAgentRunner } from "../src/run-agent";
import { validateEnvironmentVariables } from "../src/validate-env";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function fixture(granted = true) {
  const root = await mkdtemp(join(tmpdir(), "claude-init-test-"));
  roots.push(root);
  const requestFile = join(root, "request.txt");
  const executablePath = join(root, "fake-claude");
  await writeFile(requestFile, "offline request");
  await writeFile(executablePath, "never executed");
  const host = createTrustedHostContext(
    {
      target: "windows-local",
      approvedWorkspaceRoots: [root],
      approvedTempRoots: [root],
      requiredControls: [],
      enforcedNativeDenyRules: {},
      protectedMcpServerIds: [],
      trustedConfigPaths: [],
      toolEnvGrants: [],
      verifiedExternalControls: [],
    },
    [],
    {
      credentialGrants: granted
        ? [{ ref: "claude-auth", envNames: ["ANTHROPIC_API_KEY"] }]
        : [],
    },
  );
  const request: AgentRunRequest = {
    backend: "claude",
    cwd: root,
    prompt: { requestFile },
    installation: { policy: "preinstalled", executablePath },
    argv: [],
    executionFormat: "normalized-v1",
    captureNativeOutput: false,
    policy: { profile: "read-only", requiredControls: [] },
    backendOptions: {},
  };
  return { root, host, request };
}

function auth(
  overrides: Partial<ClaudeInitializationOptions> = {},
): ClaudeInitializationOptions {
  return {
    credentialRefs: { ANTHROPIC_API_KEY: "claude-auth" },
    resolveCredential: () => "explicit-api-key",
    execute: async () => {},
    ...overrides,
  };
}

function federation(
  overrides: Partial<ClaudeInitializationOptions> = {},
): ClaudeInitializationOptions {
  return auth({
    credentialRefs: {},
    federation: { ruleId: "rule", organizationId: "org" },
    oidc: { url: "https://oidc.invalid/token", token: "issuer-private-token" },
    ...overrides,
  });
}

function terminal(): SDKResultMessage {
  return {
    type: "result",
    subtype: "success",
    session_id: "offline-session",
    uuid: "offline-result",
    is_error: false,
    num_turns: 1,
    result: "offline success",
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    total_cost_usd: 0,
    modelUsage: {},
  } as unknown as SDKResultMessage;
}

function transport(
  onQuery: (input: Parameters<ClaudeQuery>[0]) => void = () => {},
  onClose: () => void | Promise<void> = () => {},
): ClaudeQuery {
  return (input) => {
    onQuery(input);
    const stream = (async function* () {
      if (typeof input.prompt !== "string") {
        await input.prompt[Symbol.asyncIterator]().next();
      }
      yield terminal();
    })();
    return Object.assign(stream, {
      interrupt: async () => undefined,
      close: onClose,
    }) as Query;
  };
}

function runner(initialize: ClaudeInitializer, query: ClaudeQuery) {
  const backend: AgentBackend = {
    id: "claude",
    prepare: async (request, context) => ({
      descriptor: {
        id: "claude",
        version: "offline",
        sdkPackage: "offline-fake",
        sdkVersion: "1.0.0",
        platform: "win32",
        architecture: "x64",
        capabilities: new Set(),
      },
      execute: (emit) =>
        executeClaude({ request, context, emit, initialize, query }),
    }),
  };
  return createAgentRunner({ backend, abortGraceMs: 50 });
}

async function absent(path: string) {
  await expect(access(path)).rejects.toThrow();
}

describe("Claude host-internal initialization", () => {
  test("real runner/writer initializes once per run, shares isolated env/profile and installs sequentially", async () => {
    const f = await fixture();
    const originalEnv = { ...process.env };
    const calls: string[] = [];
    const initialized: ClaudeInitializationContext[] = [];
    const childEnvs: Readonly<Record<string, string | undefined>>[] = [];
    let active = 0;
    let peak = 0;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      _url,
      init,
    ) => {
      calls.push("oidc");
      expect(init?.headers).toEqual({
        Authorization: "Bearer issuer-private-token",
      });
      return Response.json({ value: "offline-identity" });
    }) as typeof fetch);
    try {
      const prepare = createClaudeInitializer(
        federation({
          system: {
            PATH: "explicit-system-path",
            TEMP: "must-not-escape-run",
            TMP: "must-not-escape-run",
            TMPDIR: "must-not-escape-run",
            ANTHROPIC_API_KEY: "must-not-inherit",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "must-not-inherit",
            NODE_OPTIONS: "must-not-inherit",
          },
          marketplaces:
            "https://example.invalid/one.git\nhttps://example.invalid/two.git",
          plugins: "plugin-one\nplugin-two",
          execute: async ({ args, env, cwd, signal }) => {
            signal.throwIfAborted();
            peak = Math.max(peak, ++active);
            calls.push(args.join(" "));
            childEnvs.push(env);
            expect(Object.isFrozen(env)).toBe(true);
            expect(cwd).toBe(env.CLAUDE_CONFIG_DIR!);
            expect(env.TEMP).toBe(cwd);
            expect(env.TMP).toBe(cwd);
            expect(env.TMPDIR).toBe(cwd);
            await access(env.ANTHROPIC_IDENTITY_TOKEN_FILE!);
            const profile = JSON.parse(
              await readFile(
                join(env.ANTHROPIC_CONFIG_DIR!, "configs", "default.json"),
                "utf8",
              ),
            );
            expect(profile.authentication.type).toBe("oidc_federation");
            await Promise.resolve();
            active--;
          },
        }),
      );
      const run = runner(
        async (input) => {
          initialized.push(input);
          await access(input.configDir);
          return await prepare(input);
        },
        transport(
          ({ options }) => {
            calls.push("query");
            expect(options!.env).toBe(childEnvs.at(-1));
            expect(options!.settingSources).toEqual([]);
            expect(options!.strictMcpConfig).toBe(true);
            expect(options!.env!.ANTHROPIC_PROFILE).toBe("default");
            expect(options!.env!.PATH).toBe("explicit-system-path");
            for (const name of [
              "ACTIONS_ID_TOKEN_REQUEST_URL",
              "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
              "NODE_OPTIONS",
              "ANTHROPIC_API_KEY",
            ])
              expect(options!.env![name]).toBeUndefined();
          },
          async () => {
            calls.push("close");
            // WIF cleanup must not invalidate credentials before stream shutdown.
            await access(childEnvs.at(-1)!.ANTHROPIC_IDENTITY_TOKEN_FILE!);
          },
        ),
      );
      for (let index = 0; index < 2; index++) {
        const outcome = await run(f.request, { host: f.host });
        expect(outcome.status).toBe("success");
        expect(
          JSON.parse(await readFile(outcome.artifacts.resultFile!, "utf8"))
            .status,
        ).toBe("success");
        const input = initialized[index]!;
        await absent(input.configDir);
        await absent(join(input.runDir, "claude-workload-identity"));
      }
      expect(initialized).toHaveLength(2);
      expect(initialized[0]!.configDir).not.toBe(initialized[1]!.configDir);
      expect(peak).toBe(1);
      const sequence = [
        "oidc",
        "plugin marketplace add https://example.invalid/one.git",
        "plugin marketplace add https://example.invalid/two.git",
        "plugin install plugin-one",
        "plugin install plugin-two",
        "query",
        "close",
      ];
      expect(calls).toEqual([...sequence, ...sequence]);
      expect(process.env).toEqual(originalEnv);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("uses only exact host-authorized auth refs; explicit validation never inherits ambient auth", async () => {
    const f = await fixture();
    let queries = 0;
    const success = await runner(
      createClaudeInitializer(auth()),
      transport(({ options }) => {
        queries++;
        expect(options!.env!.ANTHROPIC_API_KEY).toBe("explicit-api-key");
        expect(options!.env!.PATH).toBe("");
      }),
    )(f.request, { host: f.host });
    expect(success.status).toBe("success");
    expect(queries).toBe(1);
    expect(() => validateEnvironmentVariables({})).toThrow("required");
    expect(() =>
      validateEnvironmentVariables({ ANTHROPIC_API_KEY: "explicit" }),
    ).not.toThrow();
    const ungranted = await fixture(false);
    let resolved = false;
    const failure = await runner(
      createClaudeInitializer(
        auth({
          resolveCredential: () => {
            resolved = true;
            return "not-authorized";
          },
        }),
      ),
      transport(() => {
        queries++;
      }),
    )(ungranted.request, { host: ungranted.host });
    expect(failure.status).toBe("failure");
    expect(resolved).toBe(false);
    expect(queries).toBe(1);
    const missing = await runner(
      createClaudeInitializer(auth({ credentialRefs: {} })),
      transport(() => {
        queries++;
      }),
    )(f.request, { host: f.host });
    expect(missing.status).toBe("failure");
    expect(queries).toBe(1);
  });

  test.each([
    "{}",
    '{"env":{"ANTHROPIC_API_KEY":"secret"}}',
    '{"hooks":{}}',
    '{"enableAllProjectMcpServers":true}',
    '{"enabledPlugins":{}}',
    "settings.json",
  ])(
    "rejects all internal settings before auth/OIDC/plugins: %s",
    async (settings) => {
      const f = await fixture();
      let sideEffects = 0;
      let configDir = "";
      const prepare = createClaudeInitializer(
        auth({
          settings,
          resolveCredential: () => {
            sideEffects++;
            return "unused";
          },
          execute: async () => {
            sideEffects++;
          },
        }),
      );
      const outcome = await runner(
        async (input) => {
          configDir = input.configDir;
          return await prepare(input);
        },
        transport(() => {
          sideEffects++;
        }),
      )(f.request, { host: f.host });
      expect(outcome.error?.code).toBe("UNSUPPORTED_POLICY");
      expect(sideEffects).toBe(0);
      await absent(configDir);
    },
  );

  test.each(["failure", "cancelled"] as const)(
    "plugin %s cleans config and WIF without starting query",
    async (scenario) => {
      const f = await fixture();
      const controller = new AbortController();
      const calls: string[] = [];
      let captured: ClaudeInitializationContext | undefined;
      const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({ value: "identity" }),
      );
      try {
        const prepare = createClaudeInitializer(
          federation({
            plugins: "first\nsecond",
            execute: async () => {
              calls.push("plugin");
              if (scenario === "cancelled") controller.abort();
              else throw new Error("PRIVATE_PLUGIN_FAILURE");
            },
          }),
        );
        const outcome = await runner(
          async (input) => {
            captured = input;
            return await prepare(input);
          },
          transport(() => {
            calls.push("query");
          }),
        )(f.request, { host: f.host, signal: controller.signal });
        expect(outcome.status).toBe(scenario);
        expect(calls).toEqual(["plugin"]);
        await absent(captured!.configDir);
        await absent(join(captured!.runDir, "claude-workload-identity"));
        expect(
          await readFile(outcome.artifacts.resultFile!, "utf8"),
        ).not.toContain("PRIVATE_PLUGIN_FAILURE");
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  test.each(["failure", "cancelled"] as const)(
    "OIDC %s cannot start plugins/query and leaves no owned files",
    async (scenario) => {
      const f = await fixture();
      const controller = new AbortController();
      let captured: ClaudeInitializationContext | undefined;
      let sideEffects = 0;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
        controller.abort();
        return new Promise(() => {});
      }) as unknown as typeof fetch);
      try {
        const prepare = createClaudeInitializer(
          federation({
            oidc:
              scenario === "failure"
                ? undefined
                : { url: "https://oidc.invalid/token", token: "private-token" },
            plugins: "first",
            execute: async () => {
              sideEffects++;
            },
          }),
        );
        const outcome = await runner(
          async (input) => {
            captured = input;
            return await prepare(input);
          },
          transport(() => {
            sideEffects++;
          }),
        )(f.request, { host: f.host, signal: controller.signal });
        expect(outcome.status).toBe(scenario);
        expect(sideEffects).toBe(0);
        await absent(captured!.configDir);
        await absent(join(captured!.runDir, "claude-workload-identity"));
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  test("pre-cancellation and request backendOptions cannot invoke an initializer", async () => {
    const f = await fixture();
    let calls = 0;
    const run = runner(
      async () => {
        calls++;
      },
      transport(() => {
        calls++;
      }),
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      run(f.request, {
        host: f.host,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "CANCELLED" });
    const rejected = await run(
      {
        ...f.request,
        backendOptions: {
          initialize: () => {
            calls++;
          },
        },
      },
      { host: f.host },
    );
    expect(rejected.status).toBe("failure");
    expect(calls).toBe(0);
  });

  test.each(["mutate", "return-env", "abort"] as const)(
    "host callback cannot weaken isolation or start query after %s",
    async (scenario) => {
      const f = await fixture();
      let queried = false;
      let configDir = "";
      const controller = new AbortController();
      const initialize: ClaudeInitializer = async (input) => {
        configDir = input.configDir;
        if (scenario === "abort") {
          controller.abort();
          return;
        }
        if (scenario === "mutate") {
          (input.env as Record<string, string>).HOME = "personal-home";
          return;
        }
        return {
          ...input.env,
          PATH: "unapproved-path",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "private",
        };
      };
      const outcome = await runner(
        initialize,
        transport(() => {
          queried = true;
        }),
      )(f.request, { host: f.host, signal: controller.signal });
      expect(outcome.status).toBe(
        scenario === "abort" ? "cancelled" : "failure",
      );
      expect(queried).toBe(false);
      await absent(configDir);
    },
  );

  test.each([
    "forged-env",
    "replayed-output",
    "replayed-input",
    "forged-context",
  ] as const)(
    "rejects cross-run credential replay through %s before query",
    async (scenario) => {
      const first = await fixture();
      let cachedEnv: Readonly<Record<string, string | undefined>> | undefined;
      let cachedInput: ClaudeInitializationContext | undefined;
      const authorized = createClaudeInitializer(auth());
      const firstOutcome = await runner(async (input) => {
        cachedInput = input;
        const env = await authorized(input);
        cachedEnv = env!;
        return env;
      }, transport())(first.request, { host: first.host });
      expect(firstOutcome.status).toBe("success");
      expect(cachedEnv!.ANTHROPIC_API_KEY).toBe("explicit-api-key");
      const second = await fixture(false);
      let queried = false;
      let resolved = false;
      let configDir = "";
      const uncredentialed = createClaudeInitializer(
        auth({
          credentialRefs: {},
          resolveCredential: () => {
            resolved = true;
            return "unused";
          },
        }),
      );
      const secondOutcome = await runner(
        async (input) => {
          configDir = input.configDir;
          if (scenario === "replayed-output") return cachedEnv;
          if (scenario === "replayed-input")
            return uncredentialed(cachedInput!);
          if (scenario === "forged-context")
            return uncredentialed({
              ...input,
              context: { ...input.context, host: first.host },
            });
          return uncredentialed({
            ...input,
            env: { ...cachedEnv, ...input.env },
          });
        },
        transport(() => {
          queried = true;
        }),
      )(second.request, { host: second.host });
      expect(secondOutcome.status).toBe("failure");
      expect(queried).toBe(false);
      expect(resolved).toBe(false);
      await absent(configDir);
      expect(
        await readFile(secondOutcome.artifacts.resultFile!, "utf8"),
      ).not.toContain("explicit-api-key");
    },
  );

  test.each(["query-allocation", "stream-next"] as const)(
    "WIF cancellation during %s retains token/profile through interrupt and close",
    async (scenario) => {
      const f = await fixture();
      const controller = new AbortController();
      const calls: string[] = [];
      let configDir = "";
      let tokenFile = "";
      let profileFile = "";
      const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({ value: "identity" }),
      );
      try {
        const query: ClaudeQuery = ({ options }) => {
          tokenFile = options!.env!.ANTHROPIC_IDENTITY_TOKEN_FILE!;
          profileFile = join(
            options!.env!.ANTHROPIC_CONFIG_DIR!,
            "configs",
            "default.json",
          );
          calls.push("query");
          if (scenario === "query-allocation") controller.abort();
          return {
            next: async () => {
              controller.abort();
              return await new Promise(() => {});
            },
            interrupt: async () => {
              await access(tokenFile);
              await access(profileFile);
              calls.push("interrupt-with-credentials");
              return undefined;
            },
            close: async () => {
              await access(tokenFile);
              await access(profileFile);
              calls.push("close-with-credentials");
            },
          } as unknown as Query;
        };
        const prepare = createClaudeInitializer(federation());
        const outcome = await runner(async (input) => {
          configDir = input.configDir;
          return prepare(input);
        }, query)(f.request, { host: f.host, signal: controller.signal });
        expect(outcome.status).toBe("cancelled");
        expect(calls).toEqual([
          "query",
          "interrupt-with-credentials",
          "close-with-credentials",
        ]);
        await absent(tokenFile);
        await absent(profileFile);
        await absent(configDir);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  test.each([
    "success",
    "cancelled",
    "plugin-failure",
    "plugin-timeout",
    "plugin-cancelled",
    "success-wif",
    "cancelled-wif",
  ] as const)(
    "real pinned SDK and supervised fake CLI complete the shared runtime: %s",
    async (scenario) => {
      const f = await fixture();
      const entry = join(f.root, "offline-cli.mjs");
      const capture = join(f.root, "launches.jsonl");
      const wif = scenario === "success-wif" || scenario === "cancelled-wif";
      const cancelled =
        scenario === "cancelled" || scenario === "cancelled-wif";
      const succeeded = scenario === "success" || scenario === "success-wif";
      const pluginFailure = scenario === "plugin-failure";
      const pluginTimedOut = scenario === "plugin-timeout";
      const pluginCancelled = scenario === "plugin-cancelled";
      // The plugin child must outlive its install command in these two
      // scenarios so the timeout/cancel path is observed, not an early exit.
      const pluginHeld = pluginTimedOut || pluginCancelled;
      await writeFile(
        entry,
        `
        import { appendFileSync, existsSync } from 'node:fs';
        import { join } from 'node:path';
        import { createInterface } from 'node:readline';
        const plugin = process.argv[2] === 'plugin';
        const tokenFile = process.env.ANTHROPIC_IDENTITY_TOKEN_FILE ?? null;
        const profileDir = process.env.ANTHROPIC_CONFIG_DIR ?? null;
        const profileFile = profileDir === null ? null : join(profileDir, 'configs', 'default.json');
        appendFileSync(${JSON.stringify(capture)}, JSON.stringify({
          plugin, pid:process.pid, execPath:process.execPath, cwd:process.cwd(),
          home:process.env.HOME, temp:process.env.TEMP, appdata:process.env.APPDATA,
          path:process.env.PATH, auth:process.env.ANTHROPIC_API_KEY!==undefined,
          issuer:process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN!==undefined||process.env.ACTIONS_ID_TOKEN_REQUEST_URL!==undefined,
          injected:process.env.NODE_OPTIONS!==undefined,
          entryCount:process.argv.filter(x=>x===${JSON.stringify(entry)}).length,
          profile:process.env.ANTHROPIC_PROFILE??null,
          tokenFile, tokenExists:tokenFile!==null&&existsSync(tokenFile),
          profileDir, profileFile, profileExists:profileFile!==null&&existsSync(profileFile),
        })+'\\n');
        if (plugin) {
          if (${JSON.stringify(pluginHeld)}) {
            // Stay alive through the install command: the host owns the stop.
            process.stdin.resume();
            setTimeout(()=>process.exit(8),10000);
          } else process.exit(${pluginFailure ? 7 : 0});
        }
        const send = m => process.stdout.write(JSON.stringify(m)+'\\n');
        const terminal = ${JSON.stringify(terminal())};
        const lines = createInterface({input:process.stdin});
        lines.on('line', line => {
          const m=JSON.parse(line);
          if(m.type==='control_request') {
            const response=m.request.subtype==='initialize'
              ? {commands:[],agents:[],models:[],claude_code_version:'2.1.333',mcp_servers_applied:true}
              : {};
            send({type:'control_response',response:{subtype:'success',request_id:m.request_id,response}});
            if(m.request.subtype==='initialize')
              send({type:'system',subtype:'init',session_id:'offline-session',uuid:'init'});
          } else if(m.type==='user' && ${JSON.stringify(succeeded)}) send(terminal);
        });
        setTimeout(()=>process.exit(8),10000).unref();
      `,
      );
      const url = (path: string) =>
        pathToFileURL(realpathSync(join(import.meta.dir, path))).href;
      const nodePath =
        process.platform === "win32"
          ? "C:/Program Files/nodejs/node.exe"
          : "/usr/bin/node";
      const request = {
        ...f.request,
        cwd: `${f.root}/../${f.root.split(/[\\/]/).pop()}/`,
        installation: {
          policy: "preinstalled",
          version: BACKEND_CANDIDATES.claude.cliVersion,
          executablePath: entry,
        },
      };
      const initialization = wif
        ? "{credentialRefs:{},federation:{ruleId:'rule',organizationId:'org'},oidc:{url:'https://oidc.invalid/token',token:'issuer-private-token'},plugins:'offline-plugin'}"
        : "{credentialRefs:{ANTHROPIC_API_KEY:'claude-auth'},resolveCredential:()=>'explicit-api-key',plugins:'offline-plugin'}";
      const script = `
        import { prepareClaudeExecution } from ${JSON.stringify(url("../src/backends/claude/adapter.ts"))};
        import { createAgentRunner } from ${JSON.stringify(url("../src/run-agent.ts"))};
        import { createTrustedHostContext } from ${JSON.stringify(url("../src/contracts/index.ts"))};
        import { readFileSync, existsSync } from 'node:fs';
        const request=${JSON.stringify(request)};
        const host=createTrustedHostContext({target:'windows-local',approvedWorkspaceRoots:[request.cwd],approvedTempRoots:[request.cwd],requiredControls:[],enforcedNativeDenyRules:{},protectedMcpServerIds:[],trustedConfigPaths:[],toolEnvGrants:[],verifiedExternalControls:[]},[],{credentialGrants:[{ref:'claude-auth',envNames:['ANTHROPIC_API_KEY']}]});
        const controller=new AbortController();
        const backend={id:'claude',prepare:async(request,context)=>{
          const prepared=await prepareClaudeExecution(request,context,{
            runtime:{entry:{kind:'node-script'},hostNode:{path:${JSON.stringify(nodePath)},confirmed:true},initialization:${initialization}${pluginHeld ? ",pluginTimeoutMs:500" : ""}}});
          return {...prepared,execute:emit=>prepared.execute(async event=>{
            await emit(event);
            if(${JSON.stringify(cancelled)}&&event.kind==='session.started')controller.abort();
          })};
        }};
        const run=createAgentRunner({backend,abortGraceMs:1000});
        const wif=${JSON.stringify(wif)};
        const oidc={requests:0,authorized:true,unexpected:[]};
        // Offline issuer only: any other URL is refused before it can reach the network.
        if(wif){
          globalThis.fetch=async(input,init)=>{
            const target=new URL(String(input));
            if(target.origin!=='https://oidc.invalid'||target.pathname!=='/token'){
              oidc.unexpected.push(target.origin+target.pathname);
              throw new Error('UNEXPECTED_NETWORK');
            }
            oidc.requests++;
            if(!init||!init.headers||init.headers.Authorization!=='Bearer issuer-private-token')oidc.authorized=false;
            return Response.json({value:'offline-identity'});
          };
        }
        // Local readiness observation only: the fake plugin writes its capture
        // line when it starts, so its first line is proof the child is running.
        const pluginCancelled=${JSON.stringify(pluginCancelled)};
        const readyWatch=pluginCancelled?setInterval(()=>{
          if(existsSync(${JSON.stringify(capture)})){clearInterval(readyWatch);controller.abort();}
        },10):null;
        let result;
        try{
          result=await run(request,{host,signal:controller.signal});
        } finally {
          if(readyWatch!==null)clearInterval(readyWatch);
        }
        const errors=result.cleanupErrors??[];
        const persisted=JSON.parse(readFileSync(result.artifacts.resultFile,'utf8'));
        const events=readFileSync(result.artifacts.eventsFile,'utf8').trim().split('\\n').map(JSON.parse);
        if(persisted.status!==result.status)throw new Error('RESULT_STATUS_MISMATCH');
        if(events.filter(event=>event.kind==='run.finished').length!==1)throw new Error('MULTIPLE_FINAL_STATES');
        if(oidc.unexpected.length>0)throw new Error('UNEXPECTED_NETWORK:'+oidc.unexpected.join(','));
        if(oidc.requests===0)oidc.authorized=false;
        const launches=readFileSync(${JSON.stringify(capture)},'utf8').trim().split('\\n').map(JSON.parse);
        for(const launch of launches){
          try { process.kill(launch.pid,0); throw new Error('OWNED_CHILD_STILL_ALIVE'); }
          catch(error){if(error.code!=='ESRCH')throw error;}
          if(existsSync(launch.home))throw new Error('CONFIG_STILL_PRESENT');
          if(launch.tokenFile!==null&&existsSync(launch.tokenFile))throw new Error('WIF_TOKEN_STILL_PRESENT');
          if(launch.profileFile!==null&&existsSync(launch.profileFile))throw new Error('WIF_PROFILE_STILL_PRESENT');
          if(launch.profileDir!==null&&existsSync(launch.profileDir))throw new Error('WIF_CONFIG_STILL_PRESENT');
        }
        console.log('RUNTIME_RESULT:'+JSON.stringify({result,errors,launches,oidc:{requests:oidc.requests,authorized:oidc.authorized,unexpected:oidc.unexpected.length}}));
      `;
      const result = spawnSync(process.execPath, ["--eval", script], {
        cwd: f.root,
        env: { PATH: "", HOME: f.root, USERPROFILE: f.root },
        encoding: "utf8",
        shell: false,
        timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      // The pinned SDK/core may log masked lines; only parse our fixed marker.
      expect(result.stdout).not.toContain("issuer-private-token");
      const marker = "RUNTIME_RESULT:";
      const line = result.stdout
        .split(/\r?\n/)
        .find((entry) => entry.startsWith(marker));
      expect(line).toBeDefined();
      const output = JSON.parse(line!.slice(marker.length));
      expect(output.errors).toEqual([]);
      expect(output.result.status).toBe(
        pluginFailure || pluginTimedOut
          ? "failure"
          : succeeded
            ? "success"
            : "cancelled",
      );
      if (pluginFailure) expect(output.result.error.code).toBe("INSTALL_ERROR");
      // The supervised plugin wait reports its own controlled adapter failure.
      if (pluginTimedOut)
        expect(output.result.error.code).toBe("ADAPTER_ERROR");
      expect(output.launches).toHaveLength(pluginFailure || pluginHeld ? 1 : 2);
      expect(output.launches[0].plugin).toBe(true);
      expect(output.oidc.unexpected).toBe(0);
      expect(output.oidc.requests).toBe(wif ? 1 : 0);
      if (wif) expect(output.oidc.authorized).toBe(true);
      for (const launch of output.launches) {
        expect(launch.execPath).toBe(realpathSync(nodePath));
        expect(launch.entryCount).toBe(1);
        expect(launch.path).toBe("");
        expect(launch.temp).toBe(launch.home);
        expect(launch.appdata).toBe(launch.home);
        expect(launch.issuer).toBe(false);
        expect(launch.injected).toBe(false);
        expect(launch.cwd).toBe(
          launch.plugin ? launch.home : realpathSync(f.root),
        );
        if (wif) {
          expect(launch.auth).toBe(false);
          expect(launch.profile).toBe("default");
          expect(launch.tokenFile).toContain("claude-workload-identity");
          expect(launch.tokenExists).toBe(true);
          expect(launch.profileFile).toContain(launch.profileDir);
          expect(launch.profileExists).toBe(true);
        } else {
          expect(launch.auth).toBe(true);
          expect(launch.profile).toBeNull();
          expect(launch.tokenFile).toBeNull();
          expect(launch.profileFile).toBeNull();
        }
      }
      if (wif && output.launches.length === 2) {
        expect(output.launches[1].plugin).toBe(false);
        expect(output.launches[1].tokenFile).toBe(output.launches[0].tokenFile);
        expect(output.launches[1].profileDir).toBe(
          output.launches[0].profileDir,
        );
      }
    },
  );

  test("production qualification remains fail-closed with a fake query", async () => {
    const f = await fixture();
    let queried = false;
    const run = createAgentRunner({
      backend: createClaudeBackend({
        query: transport(() => {
          queried = true;
        }),
      }),
    });
    const outcome = await run(f.request, { host: f.host });
    expect(outcome.error?.code).toBe("UNSUPPORTED_POLICY");
    expect(queried).toBe(false);
  });
});
