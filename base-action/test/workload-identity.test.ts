#!/usr/bin/env bun

import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as core from "@actions/core";
import { createHash } from "crypto";
import * as fs from "fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  isWorkloadIdentityConfigured,
  setupWorkloadIdentity,
  WorkloadIdentitySetupError,
} from "../src/workload-identity";

/** Mirrors REFRESH_INTERVAL_MS in src/workload-identity.ts. */
const REFRESH_INTERVAL_MS = 4 * 60 * 1000;

describe("workload identity federation", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let tempDir: string;
  let getIDTokenSpy: ReturnType<typeof spyOn>;
  let warningSpy: ReturnType<typeof spyOn>;
  let setSecretSpy: ReturnType<typeof spyOn>;
  let setIntervalSpy: ReturnType<typeof spyOn>;
  let clearIntervalSpy: ReturnType<typeof spyOn>;
  let fetchSpy: ReturnType<typeof spyOn>;
  /** Stand-in for the real timer id, so cancellation matches exactly. */
  let refreshTimer: symbol;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tempDir = mkdtempSync(join(tmpdir(), "wif-test-"));
    process.env.RUNNER_TEMP = tempDir;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_FEDERATION_RULE_ID;
    delete process.env.ANTHROPIC_ORGANIZATION_ID;
    delete process.env.ANTHROPIC_OIDC_AUDIENCE;
    delete process.env.ANTHROPIC_IDENTITY_TOKEN_FILE;
    delete process.env.ANTHROPIC_SERVICE_ACCOUNT_ID;
    delete process.env.ANTHROPIC_WORKSPACE_ID;
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_SCOPE;
    delete process.env.ANTHROPIC_CONFIG_DIR;
    delete process.env.ANTHROPIC_PROFILE;

    getIDTokenSpy = spyOn(core, "getIDToken").mockResolvedValue(
      "test-identity-token",
    );
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL =
      "https://oidc.example.test/token?existing=1";
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "mock-request-token";
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => Response.json({ value: "fetch-identity-token" }),
        {
          preconnect: () => {},
        },
      ),
    );
    warningSpy = spyOn(core, "warning").mockImplementation(() => {});
    setSecretSpy = spyOn(core, "setSecret").mockImplementation(() => {});
    // The token refresh loop is a real four-minute interval. Return a token
    // instead of a timer so stop() can be asserted without waiting, and so no
    // timer outlives a test.
    refreshTimer = Symbol("refresh-interval");
    setIntervalSpy = spyOn(global, "setInterval").mockImplementation(
      ((_handler: unknown, _timeout?: unknown) => refreshTimer) as any,
    );
    clearIntervalSpy = spyOn(global, "clearInterval").mockImplementation(
      (() => {}) as any,
    );
  });

  afterEach(() => {
    process.env = originalEnv;
    getIDTokenSpy.mockRestore();
    fetchSpy.mockRestore();
    warningSpy.mockRestore();
    setSecretSpy.mockRestore();
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("isWorkloadIdentityConfigured", () => {
    test("returns false when no federation variables are set", () => {
      expect(isWorkloadIdentityConfigured()).toBe(false);
    });

    test("returns false when only one federation variable is set", () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      expect(isWorkloadIdentityConfigured()).toBe(false);
    });

    test("returns true when rule ID and organization ID are set", () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";
      expect(isWorkloadIdentityConfigured()).toBe(true);
    });
  });

  describe("isolated runner regressions", () => {
    const isolatedEnv = (): NodeJS.ProcessEnv => ({
      ANTHROPIC_FEDERATION_RULE_ID: "isolated-rule",
      ANTHROPIC_ORGANIZATION_ID: "isolated-org",
      ANTHROPIC_SERVICE_ACCOUNT_ID: "isolated-account",
      ANTHROPIC_WORKSPACE_ID: "isolated-workspace",
      ANTHROPIC_BASE_URL: "https://api.example.test",
      ANTHROPIC_SCOPE: "isolated-scope",
      ANTHROPIC_OIDC_AUDIENCE: "https://audience.example.test/?x=1&y=2",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://isolated.example.test/oidc?keep=1",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "isolated-request-secret",
    });

    test("explicit env isolates detection, fetch, fingerprint, exports and restoration", async () => {
      process.env.ANTHROPIC_API_KEY = "global-key";
      process.env.ANTHROPIC_PROFILE = "global-profile";
      process.env.ANTHROPIC_CONFIG_DIR = "global-config";
      const globals = { ...process.env };
      const env = isolatedEnv();
      env.ANTHROPIC_IDENTITY_TOKEN_FILE = "previous-file";
      env.ANTHROPIC_CONFIG_DIR = "";
      const tokenDir = join(tempDir, "isolated-run");
      expect(isWorkloadIdentityConfigured(env)).toBe(true);
      expect(isWorkloadIdentityConfigured({})).toBe(false);
      const handle = await setupWorkloadIdentity({ env, tokenDir });
      try {
        expect(handle!.tokenFile).toBe(join(tokenDir, "identity-token"));
        expect(readFileSync(handle!.tokenFile, "utf8")).toBe(
          "fetch-identity-token",
        );
        expect(getIDTokenSpy).not.toHaveBeenCalled();
        expect(setSecretSpy).toHaveBeenCalledWith("fetch-identity-token");
        const [url, options] = fetchSpy.mock.calls[0]!;
        expect((url as URL).origin).toBe("https://isolated.example.test");
        expect((url as URL).searchParams.get("keep")).toBe("1");
        expect((url as URL).searchParams.get("audience")).toBe(
          env.ANTHROPIC_OIDC_AUDIENCE!,
        );
        expect(options.headers.Authorization).toBe(
          "Bearer isolated-request-secret",
        );
        const fingerprint = createHash("sha256")
          .update(
            JSON.stringify([
              env.ANTHROPIC_FEDERATION_RULE_ID,
              env.ANTHROPIC_ORGANIZATION_ID,
              env.ANTHROPIC_SERVICE_ACCOUNT_ID,
              env.ANTHROPIC_WORKSPACE_ID,
              env.ANTHROPIC_BASE_URL,
              env.ANTHROPIC_SCOPE,
            ]),
          )
          .digest("hex")
          .slice(0, 16);
        expect(env.ANTHROPIC_CONFIG_DIR).toBe(
          join(tokenDir, `config-${fingerprint}`),
        );
        expect(
          JSON.parse(
            readFileSync(
              join(env.ANTHROPIC_CONFIG_DIR!, "configs", "default.json"),
              "utf8",
            ),
          ),
        ).toEqual({
          version: "1.0",
          authentication: { type: "oidc_federation" },
        });
        env.ANTHROPIC_PROFILE = "later-caller-profile";
        expect(process.env).toEqual(globals);
      } finally {
        handle?.stop();
      }
      expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe("previous-file");
      expect(env.ANTHROPIC_CONFIG_DIR).toBe("");
      expect(env.ANTHROPIC_PROFILE).toBe("later-caller-profile");
      expect(process.env).toEqual(globals);
      expect(existsSync(tokenDir)).toBe(false);
    });

    test.each(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"])(
      "explicit env respects its own higher precedence credential (%s)",
      async (name) => {
        const env = isolatedEnv();
        env[name] = "local-credential";
        expect(await setupWorkloadIdentity({ env })).toBeUndefined();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(getIDTokenSpy).not.toHaveBeenCalled();
      },
    );

    test("explicit empty env never adopts globally configured federation", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "global-rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "global-org";
      expect(await setupWorkloadIdentity({ env: {} })).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(getIDTokenSpy).not.toHaveBeenCalled();
    });

    test.each([
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    ])(
      "explicit env missing %s cannot fall back to global OIDC",
      async (name) => {
        const env = isolatedEnv();
        delete env[name];
        const tokenDir = join(tempDir, "missing-oidc");
        await expect(
          setupWorkloadIdentity({ env, tokenDir }),
        ).rejects.toBeInstanceOf(WorkloadIdentitySetupError);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(getIDTokenSpy).not.toHaveBeenCalled();
        expect(existsSync(tokenDir)).toBe(false);
      },
    );

    test("explicit env supplies the default token parent and preserves its profile", async () => {
      const env = isolatedEnv();
      env.RUNNER_TEMP = tempDir;
      env.ANTHROPIC_PROFILE = "local-profile";
      const handle = await setupWorkloadIdentity({ env });
      try {
        expect(handle!.tokenFile).toBe(
          join(tempDir, "claude-workload-identity", "identity-token"),
        );
        expect(env.ANTHROPIC_CONFIG_DIR).toBeUndefined();
        expect(env.ANTHROPIC_PROFILE).toBe("local-profile");
      } finally {
        handle?.stop();
      }
      expect(env.ANTHROPIC_PROFILE).toBe("local-profile");
    });

    test("explicit token directory must be absolute and cannot adopt existing files", async () => {
      const env = isolatedEnv();
      await expect(
        setupWorkloadIdentity({ env, tokenDir: "relative-run" }),
      ).rejects.toBeInstanceOf(WorkloadIdentitySetupError);
      expect(fetchSpy).not.toHaveBeenCalled();
      const tokenDir = join(tempDir, "existing-run");
      mkdirSync(tokenDir);
      writeFileSync(join(tokenDir, "identity-token"), "caller-secret");
      await expect(
        setupWorkloadIdentity({ env, tokenDir, strictCleanup: true }),
      ).rejects.toBeInstanceOf(WorkloadIdentitySetupError);
      expect(readFileSync(join(tokenDir, "identity-token"), "utf8")).toBe(
        "caller-secret",
      );
      expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
    });

    test("separate explicit runs do not share exports or cleanup ownership", async () => {
      const firstEnv = isolatedEnv();
      const secondEnv = isolatedEnv();
      const first = await setupWorkloadIdentity({
        env: firstEnv,
        tokenDir: join(tempDir, "first-run"),
      });
      const second = await setupWorkloadIdentity({
        env: secondEnv,
        tokenDir: join(tempDir, "second-run"),
      });
      try {
        first!.stop();
        expect(firstEnv.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
        expect(secondEnv.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe(second!.tokenFile);
        expect(existsSync(second!.tokenFile)).toBe(true);
      } finally {
        first?.stop();
        second?.stop();
      }
    });

    test.each(["resolve", "reject"])(
      "deferred abort keeps token and profile until stop without refresh or late writes (%s)",
      async (settlement) => {
        const env = isolatedEnv();
        env.ANTHROPIC_IDENTITY_TOKEN_FILE = "previous-file";
        const globals = { ...process.env };
        const tokenDir = join(tempDir, "deferred-run");
        const controller = new AbortController();
        const handle = await setupWorkloadIdentity({
          env,
          tokenDir,
          signal: controller.signal,
          deferFileCleanupOnAbort: true,
        });
        const profilePath = join(
          env.ANTHROPIC_CONFIG_DIR!,
          "configs",
          "default.json",
        );
        const originalProfile = readFileSync(profilePath, "utf8");
        let resolve!: (response: Response) => void;
        let reject!: (error: Error) => void;
        fetchSpy.mockImplementation(
          () =>
            new Promise<Response>((yes, no) => {
              resolve = yes;
              reject = no;
            }),
        );
        try {
          const refresh = setIntervalSpy.mock.calls[0]![0] as () => void;
          refresh();
          const requestSignal = fetchSpy.mock.calls[1]![1]
            .signal as AbortSignal;
          expect(() =>
            controller.abort(new Error("private-abort")),
          ).not.toThrow();
          expect(requestSignal.aborted).toBe(true);
          expect(readFileSync(handle!.tokenFile, "utf8")).toBe(
            "fetch-identity-token",
          );
          expect(readFileSync(profilePath, "utf8")).toBe(originalProfile);
          expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe("previous-file");
          expect(env.ANTHROPIC_CONFIG_DIR).toBeUndefined();
          expect(env.ANTHROPIC_PROFILE).toBeUndefined();
          expect(process.env).toEqual(globals);
          expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
          refresh();
          if (settlement === "resolve")
            resolve(Response.json({ value: "private-late-token" }));
          else reject(new Error("private-late-error"));
          await Bun.sleep(0);
          refresh();
          expect(fetchSpy).toHaveBeenCalledTimes(2);
          expect(setSecretSpy).toHaveBeenCalledTimes(1);
          expect(warningSpy).not.toHaveBeenCalled();
          expect(readFileSync(handle!.tokenFile, "utf8")).toBe(
            "fetch-identity-token",
          );
          expect(readFileSync(profilePath, "utf8")).toBe(originalProfile);
          expect(handle!.stop()).toBeUndefined();
          expect(existsSync(tokenDir)).toBe(false);
          expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
        } finally {
          handle?.stop();
        }
      },
    );

    test("strict deferred stop retries deletion failure without throwing on abort", async () => {
      const env = isolatedEnv();
      const tokenDir = join(tempDir, "deferred-strict");
      const controller = new AbortController();
      let cleanup!: () => void;
      const handle = await setupWorkloadIdentity({
        env,
        tokenDir,
        signal: controller.signal,
        strictCleanup: true,
        deferFileCleanupOnAbort: true,
        registerCleanup: (stop) => {
          cleanup = stop;
        },
      });
      const remove = spyOn(fs, "rmSync").mockImplementation(() => {
        throw new Error("private-cleanup-path");
      });
      try {
        expect(cleanup).toBe(handle!.stop);
        expect(() =>
          controller.abort(new Error("private-abort")),
        ).not.toThrow();
        expect(remove).not.toHaveBeenCalled();
        expect(existsSync(handle!.tokenFile)).toBe(true);
        expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
        expect(() => cleanup()).toThrow(
          "Failed to remove workload identity files; call stop() again to retry cleanup.",
        );
        expect(existsSync(handle!.tokenFile)).toBe(true);
        remove.mockRestore();
        expect(cleanup()).toBeUndefined();
        expect(existsSync(tokenDir)).toBe(false);
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      } finally {
        remove.mockRestore();
        handle?.stop();
      }
    });

    test.each([false, true])(
      "deferred setup failure still releases allocated files (cancel=%s)",
      async (cancel) => {
        const env = isolatedEnv();
        const tokenDir = join(tempDir, "deferred-setup-failure");
        const controller = new AbortController();
        let cleanup!: () => void;
        setSecretSpy.mockImplementation(() => {
          expect(existsSync(tokenDir)).toBe(true);
          if (cancel) controller.abort(new Error("private-cancel"));
          else throw new Error("private-setup-error");
        });
        const error = await setupWorkloadIdentity({
          env,
          tokenDir,
          signal: controller.signal,
          strictCleanup: true,
          deferFileCleanupOnAbort: true,
          registerCleanup: (stop) => {
            cleanup = stop;
          },
        }).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
        expect((error as Error).message).toContain(
          cancel ? "setup was cancelled" : "Failed to fetch",
        );
        expect((error as Error).cause).toBeUndefined();
        expect(existsSync(tokenDir)).toBe(false);
        expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
        expect(setIntervalSpy).not.toHaveBeenCalled();
        expect(cleanup()).toBeUndefined();
      },
    );

    test("deferred cancelled setup preserves its error when full cleanup fails and remains retryable", async () => {
      const env = isolatedEnv();
      const tokenDir = join(tempDir, "deferred-cancel-retry");
      const controller = new AbortController();
      setSecretSpy.mockImplementation(() => {
        controller.abort(new Error("private-cancel"));
      });
      const remove = spyOn(fs, "rmSync").mockImplementation(() => {
        throw new Error("private-removal-error");
      });
      let failure: WorkloadIdentitySetupError | undefined;
      try {
        const error = await setupWorkloadIdentity({
          env,
          tokenDir,
          signal: controller.signal,
          strictCleanup: true,
          deferFileCleanupOnAbort: true,
        }).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
        failure = error as WorkloadIdentitySetupError;
        expect(failure.message).toBe("Workload identity setup was cancelled.");
        expect(failure.cause).toBeUndefined();
        expect(remove).toHaveBeenCalledTimes(2);
        expect(existsSync(tokenDir)).toBe(true);
        expect(() => failure!.cleanup()).toThrow("Failed to remove");
        remove.mockRestore();
        expect(failure.cleanup()).toBeUndefined();
        expect(existsSync(tokenDir)).toBe(false);
      } finally {
        remove.mockRestore();
        failure?.cleanup();
      }
    });

    test("strict cleanup throws only safe details and registered cleanup retries", async () => {
      const env = isolatedEnv();
      let cleanup!: () => void;
      const handle = await setupWorkloadIdentity({
        env,
        tokenDir: join(tempDir, "strict-run"),
        strictCleanup: true,
        registerCleanup: (stop) => {
          cleanup = stop;
        },
      });
      const remove = spyOn(fs, "rmSync").mockImplementation(() => {
        throw new Error("private-path-JWT");
      });
      try {
        expect(cleanup).toBe(handle!.stop);
        let failure: unknown;
        try {
          cleanup();
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe(
          "Failed to remove workload identity files; call stop() again to retry cleanup.",
        );
        expect((failure as Error).cause).toBeUndefined();
        expect(String(failure)).not.toContain("private");
        expect(existsSync(handle!.tokenFile)).toBe(true);
        expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
        expect(env.ANTHROPIC_PROFILE).toBeUndefined();
        remove.mockRestore();
        expect(cleanup()).toBeUndefined();
        expect(existsSync(handle!.tokenFile)).toBe(false);
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      } finally {
        remove.mockRestore();
        handle?.stop();
      }
    });

    test("strict setup cleanup failure preserves the setup error and retry entry", async () => {
      const env = isolatedEnv();
      const tokenDir = join(tempDir, "strict-setup");
      setSecretSpy.mockImplementation(() => {
        throw new Error("private-setup-secret");
      });
      const remove = spyOn(fs, "rmSync").mockImplementation(() => {
        throw new Error("private-cleanup-secret");
      });
      try {
        const error = await setupWorkloadIdentity({
          env,
          tokenDir,
          strictCleanup: true,
        }).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
        const failure = error as WorkloadIdentitySetupError;
        expect(failure.message).toContain("Failed to fetch");
        expect(failure.message).not.toContain("remove");
        expect(failure.cause).toBeUndefined();
        expect(remove).toHaveBeenCalledTimes(2);
        expect(() => failure.cleanup()).toThrow("Failed to remove");
        remove.mockRestore();
        expect(failure.cleanup()).toBeUndefined();
        expect(existsSync(tokenDir)).toBe(false);
      } finally {
        remove.mockRestore();
      }
    });

    test.each([false, true])(
      "strict abort callback contains removal failure and retains retry (during setup=%s)",
      async (duringSetup) => {
        const env = isolatedEnv();
        const tokenDir = join(tempDir, "strict-abort");
        const controller = new AbortController();
        let cleanup!: () => void;
        if (duringSetup) {
          setSecretSpy.mockImplementation(() => {
            controller.abort(new Error("private-abort-secret"));
          });
        }
        const remove = spyOn(fs, "rmSync").mockImplementation(() => {
          throw new Error("private-cleanup-secret");
        });
        try {
          const result = await setupWorkloadIdentity({
            env,
            tokenDir,
            strictCleanup: true,
            signal: controller.signal,
            registerCleanup: (stop) => {
              cleanup = stop;
            },
          }).catch((error: unknown) => error);
          if (duringSetup) {
            expect(result).toBeInstanceOf(WorkloadIdentitySetupError);
            expect((result as Error).message).toBe(
              "Workload identity setup was cancelled.",
            );
            expect((result as Error).cause).toBeUndefined();
            expect(setIntervalSpy).not.toHaveBeenCalled();
          } else {
            expect(() =>
              controller.abort(new Error("private-abort-secret")),
            ).not.toThrow();
          }
          expect(existsSync(tokenDir)).toBe(true);
          expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
          expect(() => cleanup()).toThrow("Failed to remove");
          remove.mockRestore();
          expect(cleanup()).toBeUndefined();
          expect(existsSync(tokenDir)).toBe(false);
        } finally {
          remove.mockRestore();
          cleanup?.();
        }
      },
    );

    test.each(["resolve", "reject"])(
      "explicit setup cancellation prevents late allocation (%s)",
      async (settlement) => {
        const env = isolatedEnv();
        const tokenDir = join(tempDir, "cancelled-setup");
        const controller = new AbortController();
        let resolve!: (response: Response) => void;
        let reject!: (error: Error) => void;
        fetchSpy.mockImplementation(
          () =>
            new Promise<Response>((yes, no) => {
              resolve = yes;
              reject = no;
            }),
        );
        let cleanup!: () => void;
        const pending = setupWorkloadIdentity({
          env,
          tokenDir,
          signal: controller.signal,
          strictCleanup: true,
          registerCleanup: (stop) => {
            cleanup = stop;
          },
        });
        controller.abort(new Error("private-cancel-reason"));
        const error = await pending.catch((error: unknown) => error);
        expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
        expect((error as Error).message).toBe(
          "Workload identity setup was cancelled.",
        );
        expect((error as Error).cause).toBeUndefined();
        if (settlement === "resolve")
          resolve(Response.json({ value: "private-late-token" }));
        else reject(new Error("private-late-error"));
        await Bun.sleep(0);
        expect(cleanup()).toBeUndefined();
        expect(existsSync(tokenDir)).toBe(false);
        expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
        expect(setSecretSpy).not.toHaveBeenCalled();
        expect(setIntervalSpy).not.toHaveBeenCalled();
        expect(getIDTokenSpy).not.toHaveBeenCalled();
      },
    );

    test("explicit fetch retries only after the aborted request settles", async () => {
      const env = isolatedEnv();
      let active = 0;
      let maximum = 0;
      fetchSpy.mockImplementation((_url: unknown, options: RequestInit) => {
        if (fetchSpy.mock.calls.length > 1)
          return Promise.resolve(Response.json({ value: "retry-token" }));
        active++;
        maximum = Math.max(maximum, active);
        return new Promise<Response>((_, reject) => {
          options.signal!.addEventListener(
            "abort",
            () => {
              active--;
              reject(new Error("private-timeout"));
            },
            { once: true },
          );
        });
      });
      const originalTimeout = globalThis.setTimeout;
      const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: () => void,
        delay: number,
      ) =>
        originalTimeout(
          handler,
          delay === 30_000 || delay === 5000 ? 0 : delay,
        )) as any);
      try {
        const handle = await setupWorkloadIdentity({
          env,
          tokenDir: join(tempDir, "fetch-retry"),
        });
        try {
          expect(fetchSpy).toHaveBeenCalledTimes(2);
          expect(active).toBe(0);
          expect(maximum).toBe(1);
          expect(readFileSync(handle!.tokenFile, "utf8")).toBe("retry-token");
        } finally {
          handle?.stop();
        }
      } finally {
        timeout.mockRestore();
      }
    }, 1000);

    test.each(["resolve", "reject"])(
      "explicit fetch ignoring abort never overlaps or writes late (%s)",
      async (settlement) => {
        const env = isolatedEnv();
        const handle = await setupWorkloadIdentity({
          env,
          tokenDir: join(tempDir, "late-fetch"),
          strictCleanup: true,
        });
        let resolve!: (response: Response) => void;
        let reject!: (error: Error) => void;
        fetchSpy.mockImplementation(
          () =>
            new Promise<Response>((yes, no) => {
              resolve = yes;
              reject = no;
            }),
        );
        const originalTimeout = globalThis.setTimeout;
        const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
          handler: () => void,
          delay: number,
        ) =>
          originalTimeout(
            handler,
            delay === 30_000 || delay === 5000 || delay === 10000 ? 0 : delay,
          )) as any);
        try {
          let warned!: () => void;
          const warning = new Promise<void>((yes) => {
            warned = yes;
          });
          warningSpy.mockImplementation(() => warned());
          const refresh = setIntervalSpy.mock.calls[0]![0] as () => void;
          env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "refreshed-request-secret";
          refresh();
          await warning;
          expect(fetchSpy).toHaveBeenCalledTimes(2);
          expect(fetchSpy.mock.calls[1]![1].headers.Authorization).toBe(
            "Bearer refreshed-request-secret",
          );
          refresh();
          await Bun.sleep(0);
          expect(fetchSpy).toHaveBeenCalledTimes(2);
          handle!.stop();
          if (settlement === "resolve")
            resolve(Response.json({ value: "private-late-JWT" }));
          else reject(new Error("private-late-error"));
          await Bun.sleep(0);
          refresh();
          expect(fetchSpy).toHaveBeenCalledTimes(2);
          expect(getIDTokenSpy).not.toHaveBeenCalled();
          expect(setSecretSpy).toHaveBeenCalledTimes(1);
          expect(existsSync(handle!.tokenFile)).toBe(false);
        } finally {
          timeout.mockRestore();
          handle?.stop();
        }
      },
      1000,
    );
  });

  describe("setupWorkloadIdentity", () => {
    test("returns undefined when federation is not configured", async () => {
      const handle = await setupWorkloadIdentity();
      expect(handle).toBeUndefined();
      expect(getIDTokenSpy).not.toHaveBeenCalled();
    });

    test("returns undefined and warns when an API key is also set", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";
      process.env.ANTHROPIC_API_KEY = "sk-ant-test";

      const handle = await setupWorkloadIdentity();
      expect(handle).toBeUndefined();
      expect(warningSpy).toHaveBeenCalled();
      expect(getIDTokenSpy).not.toHaveBeenCalled();
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
    });

    test("writes the identity token file and exports its path", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";

      const handle = await setupWorkloadIdentity();
      try {
        expect(handle).toBeDefined();
        expect(handle!.tokenFile).toBe(
          join(tempDir, "claude-workload-identity", "identity-token"),
        );
        expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe(
          handle!.tokenFile,
        );
        expect(existsSync(handle!.tokenFile)).toBe(true);
        expect(readFileSync(handle!.tokenFile, "utf-8")).toBe(
          "test-identity-token",
        );
        if (process.platform !== "win32") {
          expect(statSync(handle!.tokenFile).mode & 0o777).toBe(0o600);
        }
        expect(setSecretSpy).toHaveBeenCalledWith("test-identity-token");
        // Default audience scopes the JWT to the Claude API token exchange
        expect(getIDTokenSpy).toHaveBeenCalledWith("https://api.anthropic.com");
      } finally {
        handle?.stop();
      }
    });

    test("requests the configured audience", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";
      process.env.ANTHROPIC_OIDC_AUDIENCE = "https://example.com/custom";

      const handle = await setupWorkloadIdentity();
      try {
        expect(getIDTokenSpy).toHaveBeenCalledWith(
          "https://example.com/custom",
        );
      } finally {
        handle?.stop();
      }
    });

    test("writes a minimal federation profile and selects it", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";
      process.env.ANTHROPIC_SERVICE_ACCOUNT_ID = "svac_test";
      process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_test";

      const handle = await setupWorkloadIdentity();
      try {
        const configDir = process.env.ANTHROPIC_CONFIG_DIR;
        expect(configDir).toBeDefined();
        expect(
          configDir!.startsWith(
            join(tempDir, "claude-workload-identity", "config-"),
          ),
        ).toBe(true);
        expect(process.env.ANTHROPIC_PROFILE).toBe("default");

        const profilePath = join(configDir!, "configs", "default.json");
        if (process.platform !== "win32") {
          expect(statSync(profilePath).mode & 0o777).toBe(0o600);
        }
        // Minimal on purpose: the SDK gap-fills the federation fields from
        // the ANTHROPIC_* env vars the action exports.
        expect(JSON.parse(readFileSync(profilePath, "utf-8"))).toEqual({
          version: "1.0",
          authentication: { type: "oidc_federation" },
        });
      } finally {
        handle?.stop();
      }
    });

    test("derives the config dir from the federation inputs", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";
      process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_a";

      const first = await setupWorkloadIdentity();
      const firstConfigDir = process.env.ANTHROPIC_CONFIG_DIR;
      first?.stop();
      expect(firstConfigDir).toBeDefined();

      // A later step in the same job with a different workspace must not
      // share the first step's credentials cache.
      delete process.env.ANTHROPIC_CONFIG_DIR;
      delete process.env.ANTHROPIC_PROFILE;
      process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_b";

      const second = await setupWorkloadIdentity();
      const secondConfigDir = process.env.ANTHROPIC_CONFIG_DIR;
      second?.stop();
      expect(secondConfigDir).toBeDefined();
      expect(secondConfigDir).not.toBe(firstConfigDir);

      // Same inputs land in the same dir, so an unchanged config can still
      // reuse a cached token.
      delete process.env.ANTHROPIC_CONFIG_DIR;
      delete process.env.ANTHROPIC_PROFILE;

      const third = await setupWorkloadIdentity();
      try {
        expect(process.env.ANTHROPIC_CONFIG_DIR).toBe(secondConfigDir!);
      } finally {
        third?.stop();
      }
    });

    test("does not overwrite an operator-set ANTHROPIC_PROFILE", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";
      process.env.ANTHROPIC_PROFILE = "operator";

      const handle = await setupWorkloadIdentity();
      try {
        expect(process.env.ANTHROPIC_PROFILE).toBe("operator");
        expect(process.env.ANTHROPIC_CONFIG_DIR).toBeUndefined();
        expect(warningSpy).toHaveBeenCalled();

        const entries = readdirSync(join(tempDir, "claude-workload-identity"));
        expect(entries.filter((e) => e.startsWith("config-"))).toEqual([]);

        // The identity token file is still provisioned for the operator's
        // profile (or the env-var fallback) to consume.
        expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe(
          handle!.tokenFile,
        );
      } finally {
        handle?.stop();
      }
    });

    test("does not overwrite an operator-set ANTHROPIC_CONFIG_DIR", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";
      const operatorConfigDir = join(tempDir, "operator-config");
      process.env.ANTHROPIC_CONFIG_DIR = operatorConfigDir;

      const handle = await setupWorkloadIdentity();
      try {
        expect(process.env.ANTHROPIC_CONFIG_DIR).toBe(operatorConfigDir);
        expect(process.env.ANTHROPIC_PROFILE).toBeUndefined();
        expect(warningSpy).toHaveBeenCalled();
      } finally {
        handle?.stop();
      }
    });

    test("stop removes the identity token and credential cache", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";

      const handle = await setupWorkloadIdentity();
      const tokenDir = join(tempDir, "claude-workload-identity");
      expect(existsSync(handle!.tokenFile)).toBe(true);
      expect(existsSync(process.env.ANTHROPIC_CONFIG_DIR!)).toBe(true);

      handle!.stop();

      expect(existsSync(tokenDir)).toBe(false);
    });

    test("stop cancels the identity token refresh interval", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";

      const handle = await setupWorkloadIdentity();
      try {
        expect(setIntervalSpy).toHaveBeenCalledWith(
          expect.any(Function),
          REFRESH_INTERVAL_MS,
        );
        expect(clearIntervalSpy).not.toHaveBeenCalled();
      } finally {
        handle!.stop();
      }

      // A surviving interval would keep refreshing a token file that has
      // already been deleted.
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).toHaveBeenCalledWith(refreshTimer);
    });

    test("stop is safe to call more than once", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";

      const handle = await setupWorkloadIdentity();
      const tokenDir = join(tempDir, "claude-workload-identity");
      expect(existsSync(handle!.tokenFile)).toBe(true);

      handle!.stop();
      expect(existsSync(tokenDir)).toBe(false);
      expect(clearIntervalSpy).toHaveBeenCalledWith(refreshTimer);

      // Cleanup runs from several paths (normal completion, error handling),
      // so a repeated stop must be a no-op rather than throw.
      expect(() => handle!.stop()).not.toThrow();
      expect(existsSync(tokenDir)).toBe(false);
      expect(existsSync(handle!.tokenFile)).toBe(false);
    });

    test("rejects a pre-existing token directory without touching its sentinel or other runs", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const tokenDir = join(tempDir, "claude-workload-identity");
      const otherRun = join(tempDir, "other-run");
      mkdirSync(tokenDir);
      mkdirSync(otherRun);
      writeFileSync(join(tokenDir, "sentinel"), "existing");
      writeFileSync(join(tokenDir, "identity-token"), "caller-token");
      writeFileSync(join(otherRun, "sentinel"), "other");
      await expect(setupWorkloadIdentity()).rejects.toThrow("Failed to fetch");
      expect(readFileSync(join(tokenDir, "sentinel"), "utf8")).toBe("existing");
      expect(readFileSync(join(tokenDir, "identity-token"), "utf8")).toBe(
        "caller-token",
      );
      expect(readFileSync(join(otherRun, "sentinel"), "utf8")).toBe("other");
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
      expect(setIntervalSpy).not.toHaveBeenCalled();
    });

    test("concurrent setups have one owner and the rejected setup cannot delete its files", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const results = await Promise.allSettled([
        setupWorkloadIdentity(),
        setupWorkloadIdentity(),
      ]);
      expect(
        results.filter(({ status }) => status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        results.filter(({ status }) => status === "rejected"),
      ).toHaveLength(1);
      const winner = results.find((result) => result.status === "fulfilled");
      const handle = winner?.status === "fulfilled" ? winner.value : undefined;
      expect(handle).toBeDefined();
      try {
        expect(readFileSync(handle!.tokenFile, "utf8")).toBe(
          "test-identity-token",
        );
        expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe(
          handle!.tokenFile,
        );
        expect(existsSync(process.env.ANTHROPIC_CONFIG_DIR!)).toBe(true);
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      } finally {
        handle?.stop();
      }
      expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(false);
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
    });

    test("stop retries failed file cleanup without repeating lifecycle shutdown or leaking errors", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const handle = await setupWorkloadIdentity();
      const remove = spyOn(fs, "rmSync").mockImplementationOnce(() => {
        throw new Error("private-JWT-path");
      });
      try {
        expect(handle!.stop()).toBeUndefined();
        expect(existsSync(handle!.tokenFile)).toBe(true);
        expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
        expect(warningSpy).toHaveBeenCalledWith(
          "Failed to remove workload identity files; call stop() again to retry cleanup.",
        );
        remove.mockRestore();
        expect(handle!.stop()).toBeUndefined();
        expect(existsSync(handle!.tokenFile)).toBe(false);
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      } finally {
        remove.mockRestore();
        handle?.stop();
      }
    });

    test("setup cleanup failure and throwing reporter do not replace its controlled setup error", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const tokenDir = join(tempDir, "claude-workload-identity");
      setSecretSpy.mockImplementation(() => {
        throw new Error("private-setup-JWT");
      });
      const remove = spyOn(fs, "rmSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("private-cleanup-JWT"), {
          code: "EBUSY",
        });
      });
      warningSpy.mockImplementation(() => {
        throw new Error("private-reporter-JWT");
      });
      try {
        const error = await setupWorkloadIdentity().then(
          () => undefined,
          (error: Error) => error,
        );
        expect(error?.message).toBe(
          "Failed to fetch a GitHub Actions OIDC token for workload identity federation: token request or file initialization failed. Did you remember to add `id-token: write` to your workflow permissions?",
        );
        expect(error?.cause).toBeUndefined();
        expect(warningSpy.mock.calls[0]).toEqual([
          "Failed to remove workload identity files; call stop() again to retry cleanup.",
        ]);
        expect(remove).toHaveBeenCalledTimes(2);
        expect(existsSync(tokenDir)).toBe(false);
        expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
        expect(() =>
          (error as WorkloadIdentitySetupError).cleanup(),
        ).not.toThrow();
      } finally {
        remove.mockRestore();
      }
    });

    test("registerCleanup runs before requests, files and env exports", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      let cleanup!: () => void;
      const handle = await setupWorkloadIdentity({
        registerCleanup: (stop) => {
          cleanup = stop;
          expect(getIDTokenSpy).not.toHaveBeenCalled();
          expect(setIntervalSpy).not.toHaveBeenCalled();
          expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(
            false,
          );
          expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
        },
      });
      expect(cleanup).toBe(handle!.stop);
      expect(cleanup()).toBeUndefined();
      expect(existsSync(handle!.tokenFile)).toBe(false);
    });

    test.each([false, true])(
      "failed setup exposes cleanup after both immediate removal attempts fail (host=%s)",
      async (host) => {
        process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
        process.env.ANTHROPIC_ORGANIZATION_ID = "org";
        const tokenDir = join(tempDir, "claude-workload-identity");
        let cleanup: (() => void) | undefined;
        setSecretSpy.mockImplementation(() => {
          throw new Error("private-setup-JWT");
        });
        const remove = spyOn(fs, "rmSync").mockImplementation(() => {
          throw Object.assign(new Error("private-EBUSY-path"), {
            code: "EBUSY",
          });
        });
        try {
          const error = await setupWorkloadIdentity(
            host
              ? {
                  registerCleanup: (stop) => {
                    cleanup = stop;
                  },
                }
              : undefined,
          ).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(remove).toHaveBeenCalledTimes(2);
          expect(existsSync(tokenDir)).toBe(true);
          expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
          if (!(error instanceof WorkloadIdentitySetupError))
            throw new Error("Expected safe setup error");
          expect(error.cause).toBeUndefined();
          expect(JSON.stringify(error)).not.toContain("private");
          expect(JSON.stringify(error)).not.toContain("cleanup");
          remove.mockRestore();
          if (host) {
            expect(cleanup).toBeFunction();
            expect(cleanup!()).toBeUndefined();
          } else {
            expect(error.cleanup()).toBeUndefined();
          }
          expect(existsSync(tokenDir)).toBe(false);
          expect(error.cleanup()).toBeUndefined();
        } finally {
          remove.mockRestore();
        }
      },
    );

    test("throwing cleanup registration fails safely before any request", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const error = await setupWorkloadIdentity({
        registerCleanup: () => {
          throw new Error("private-host-error");
        },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
      expect((error as Error).message).not.toContain("private");
      expect(getIDTokenSpy).not.toHaveBeenCalled();
      expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(false);
    });

    test.each(["resolve", "reject"])(
      "legacy timeout leaves one pending request and cleanup blocks late writes (%s)",
      async (settlement) => {
        process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
        process.env.ANTHROPIC_ORGANIZATION_ID = "org";
        const handle = await setupWorkloadIdentity();
        let resolve!: (token: string) => void;
        let reject!: (error: Error) => void;
        getIDTokenSpy.mockImplementation(
          () =>
            new Promise<string>((yes, no) => {
              resolve = yes;
              reject = no;
            }),
        );
        const originalTimeout = globalThis.setTimeout;
        const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
          handler: () => void,
          delay: number,
        ) =>
          originalTimeout(
            handler,
            delay === 30_000 || delay === 5000 || delay === 10000 ? 0 : delay,
          )) as any);
        try {
          let warned!: () => void;
          const warning = new Promise<void>((yes) => {
            warned = yes;
          });
          warningSpy.mockImplementation(() => warned());
          const refresh = setIntervalSpy.mock.calls[0]![0] as () => void;
          refresh();
          await warning;
          expect(getIDTokenSpy).toHaveBeenCalledTimes(2);
          // A later interval also cannot overlap the timed-out underlying request.
          refresh();
          await Bun.sleep(0);
          expect(getIDTokenSpy).toHaveBeenCalledTimes(2);
          expect(handle!.stop()).toBeUndefined();
          if (settlement === "resolve") resolve("private-late-token");
          else reject(new Error("private-late-error"));
          await Bun.sleep(0);
          refresh();
          expect(getIDTokenSpy).toHaveBeenCalledTimes(2);
          expect(setSecretSpy).toHaveBeenCalledTimes(1);
          expect(existsSync(handle!.tokenFile)).toBe(false);
        } finally {
          timeout.mockRestore();
          handle?.stop();
        }
      },
      1000,
    );

    test("host cleanup bounds a hanging legacy setup without late token writes", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      let cleanup!: () => void;
      let resolve!: (token: string) => void;
      getIDTokenSpy.mockImplementation(
        () =>
          new Promise<string>((yes) => {
            resolve = yes;
          }),
      );
      const pending = setupWorkloadIdentity({
        registerCleanup: (stop) => {
          cleanup = stop;
        },
      });
      expect(cleanup()).toBeUndefined();
      const error = await pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
      expect((error as Error).message).toBe(
        "Workload identity setup was cancelled.",
      );
      resolve("private-late-token");
      await Bun.sleep(0);
      expect(getIDTokenSpy).toHaveBeenCalledTimes(1);
      expect(setSecretSpy).not.toHaveBeenCalled();
      expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(false);
    }, 1000);

    test("fetch timeout aborts its request before retrying", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const controller = new AbortController();
      let active = 0;
      let maximum = 0;
      let requests = 0;
      fetchSpy.mockImplementation((_url: unknown, options: RequestInit) => {
        requests++;
        if (requests > 1)
          return Promise.resolve(Response.json({ value: "retry-token" }));
        active++;
        maximum = Math.max(maximum, active);
        return new Promise<Response>((_, reject) => {
          options.signal!.addEventListener(
            "abort",
            () => {
              active--;
              reject(new Error("private-timeout"));
            },
            { once: true },
          );
        });
      });
      const originalTimeout = globalThis.setTimeout;
      const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: () => void,
        delay: number,
      ) =>
        originalTimeout(
          handler,
          delay === 30_000 || delay === 5000 ? 0 : delay,
        )) as any);
      try {
        const handle = await setupWorkloadIdentity({
          signal: controller.signal,
        });
        try {
          expect(requests).toBe(2);
          expect(active).toBe(0);
          expect(maximum).toBe(1);
          expect(readFileSync(handle!.tokenFile, "utf8")).toBe("retry-token");
        } finally {
          handle?.stop();
        }
      } finally {
        timeout.mockRestore();
      }
    }, 1000);

    test("legacy setup timeout has one underlying request and reachable cleanup", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      let reject!: (error: Error) => void;
      getIDTokenSpy.mockImplementation(
        () =>
          new Promise<string>((_, no) => {
            reject = no;
          }),
      );
      const originalTimeout = globalThis.setTimeout;
      const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: () => void,
        delay: number,
      ) =>
        originalTimeout(
          handler,
          delay === 30_000 || delay === 5000 || delay === 10000 ? 0 : delay,
        )) as any);
      try {
        const error = await setupWorkloadIdentity().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(error).toBeInstanceOf(WorkloadIdentitySetupError);
        expect(getIDTokenSpy).toHaveBeenCalledTimes(1);
        expect((error as WorkloadIdentitySetupError).cleanup()).toBeUndefined();
        reject(new Error("private-late-network-error"));
        await Bun.sleep(0);
        expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(
          false,
        );
        expect(setSecretSpy).not.toHaveBeenCalled();
      } finally {
        timeout.mockRestore();
      }
    }, 1000);

    test.each([false, true])(
      "setup and refresh errors use controlled details (fetch=%s)",
      async (useFetch) => {
        process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
        process.env.ANTHROPIC_ORGANIZATION_ID = "org";
        const controller = new AbortController();
        const options = useFetch ? { signal: controller.signal } : undefined;
        // Reject at the last-secret masking boundary to exercise identical public
        // error handling without waiting through network retry delays.
        setSecretSpy.mockImplementation(() => {
          throw new Error("JWT secret https://private.test/?token=secret");
        });
        const error = await setupWorkloadIdentity(options).then(
          () => undefined,
          (error: Error) => error,
        );
        expect(error?.message).toContain(
          "Failed to fetch a GitHub Actions OIDC token",
        );
        expect(error?.message).toContain("id-token: write");
        expect(error?.message).not.toContain("secret");
        expect(error?.cause).toBeUndefined();
        setSecretSpy.mockImplementation(() => {});
        const handle = await setupWorkloadIdentity(options);
        try {
          setSecretSpy.mockImplementation(() => {
            throw new Error("private-refresh-JWT");
          });
          (setIntervalSpy.mock.calls[0]![0] as () => void)();
          await Bun.sleep(0);
          expect(warningSpy).toHaveBeenCalledWith(
            "Failed to refresh the GitHub Actions OIDC identity token: token request or file update failed.",
          );
        } finally {
          handle?.stop();
        }
      },
    );

    test("fetch rejection cannot leak JWT, URL or request token through setup or refresh", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const controller = new AbortController();
      const originalTimeout = globalThis.setTimeout;
      const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: () => void,
        delay: number,
      ) =>
        originalTimeout(
          handler,
          delay === 5000 || delay === 10000 ? 0 : delay,
        )) as any);
      const secret =
        "JWT-private https://private.test/?token=mock-request-token";
      try {
        fetchSpy.mockRejectedValue(new Error(secret));
        const error = await setupWorkloadIdentity({
          signal: controller.signal,
        }).then(
          () => undefined,
          (error: Error) => error,
        );
        expect(error?.message).not.toContain(secret);
        expect(error?.message).toContain("id-token: write");
        expect(error?.cause).toBeUndefined();
        fetchSpy.mockImplementation(async () =>
          Response.json({ value: "fetch-token" }),
        );
        const handle = await setupWorkloadIdentity({
          signal: controller.signal,
        });
        try {
          fetchSpy.mockRejectedValue(new Error(secret));
          let warned!: () => void;
          const warning = new Promise<void>((resolve) => {
            warned = resolve;
          });
          warningSpy.mockImplementation(() => warned());
          (setIntervalSpy.mock.calls[0]![0] as () => void)();
          await warning;
          expect(warningSpy.mock.calls[0]).toEqual([
            "Failed to refresh the GitHub Actions OIDC identity token: token request or file update failed.",
          ]);
        } finally {
          handle?.stop();
        }
      } finally {
        timeout.mockRestore();
      }
    }, 1000);

    test("signal cancellation never exposes a sensitive abort reason", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      fetchSpy.mockImplementation(() => new Promise(() => {}));
      const controller = new AbortController();
      const pending = setupWorkloadIdentity({ signal: controller.signal });
      controller.abort(new Error("private-abort-JWT"));
      const error = await pending.then(
        () => undefined,
        (error: Error) => error,
      );
      expect(error?.message).toBe("Workload identity setup was cancelled.");
      expect(error?.cause).toBeUndefined();
    });

    test("stop restores previous env values only while still owned", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      process.env.ANTHROPIC_IDENTITY_TOKEN_FILE = "previous-token";
      process.env.ANTHROPIC_CONFIG_DIR = "";
      const handle = await setupWorkloadIdentity();
      process.env.ANTHROPIC_PROFILE = "caller-profile";
      expect(handle!.stop()).toBeUndefined();
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe("previous-token");
      expect(process.env.ANTHROPIC_CONFIG_DIR).toBe("");
      expect(process.env.ANTHROPIC_PROFILE).toBe("caller-profile");
      process.env.ANTHROPIC_IDENTITY_TOKEN_FILE = "later-token";
      handle!.stop();
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe("later-token");
    });

    test("removes newly exported env variables on stop", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const handle = await setupWorkloadIdentity();
      handle!.stop();
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
      expect(process.env.ANTHROPIC_CONFIG_DIR).toBeUndefined();
      expect(process.env.ANTHROPIC_PROFILE).toBeUndefined();
    });

    test("cleans partial token allocation on write failure", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const tokenDir = join(tempDir, "claude-workload-identity");
      setSecretSpy.mockImplementation(() => {
        mkdirSync(join(tokenDir, "identity-token"), { recursive: true });
      });
      await expect(setupWorkloadIdentity()).rejects.toThrow("Failed to fetch");
      expect(existsSync(tokenDir)).toBe(false);
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
      expect(setIntervalSpy).not.toHaveBeenCalled();
    });

    test("cleans partial profile allocation and restores previous env", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      process.env.ANTHROPIC_IDENTITY_TOKEN_FILE = "previous-token";
      const tokenDir = join(tempDir, "claude-workload-identity");
      const fingerprint = createHash("sha256")
        .update(JSON.stringify(["rule", "org", "", "", "", ""]))
        .digest("hex")
        .slice(0, 16);
      setSecretSpy.mockImplementation(() => {
        mkdirSync(
          join(tokenDir, `config-${fingerprint}`, "configs", "default.json"),
          { recursive: true },
        );
      });
      await expect(setupWorkloadIdentity()).rejects.toThrow();
      expect(existsSync(tokenDir)).toBe(false);
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe("previous-token");
      expect(process.env.ANTHROPIC_CONFIG_DIR).toBeUndefined();
      expect(process.env.ANTHROPIC_PROFILE).toBeUndefined();
      expect(setIntervalSpy).not.toHaveBeenCalled();
    });

    test("cleans files and restores env when timer allocation fails", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      process.env.ANTHROPIC_IDENTITY_TOKEN_FILE = "previous-token";
      setIntervalSpy.mockImplementation(() => {
        throw new Error("timer allocation failed");
      });
      await expect(setupWorkloadIdentity()).rejects.toThrow(
        "Failed to fetch a GitHub Actions OIDC token",
      );
      expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(false);
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe("previous-token");
      expect(process.env.ANTHROPIC_CONFIG_DIR).toBeUndefined();
      expect(process.env.ANTHROPIC_PROFILE).toBeUndefined();
    });

    test.each(["resolve", "reject"])(
      "a stopped legacy refresh cannot recreate files (%s)",
      async (settlement) => {
        process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
        process.env.ANTHROPIC_ORGANIZATION_ID = "org";
        const handle = await setupWorkloadIdentity();
        let resolve!: (token: string) => void;
        let reject!: (error: Error) => void;
        getIDTokenSpy.mockImplementation(
          () =>
            new Promise<string>((yes, no) => {
              resolve = yes;
              reject = no;
            }),
        );
        const refresh = setIntervalSpy.mock.calls[0]![0] as () => void;
        refresh();
        refresh();
        expect(getIDTokenSpy).toHaveBeenCalledTimes(2);
        expect(handle!.stop()).toBeUndefined();
        refresh();
        if (settlement === "resolve") resolve("late-token");
        else reject(new Error("late OIDC failure"));
        await Bun.sleep(0);
        expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(
          false,
        );
        expect(getIDTokenSpy).toHaveBeenCalledTimes(2);
        expect(setSecretSpy).toHaveBeenCalledTimes(1);
        expect(warningSpy).not.toHaveBeenCalled();
      },
    );

    test("a signal uses abortable fetch with the configured audience", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      process.env.ANTHROPIC_OIDC_AUDIENCE = "https://example.test/a?x=1&y=2";
      const controller = new AbortController();
      const handle = await setupWorkloadIdentity({ signal: controller.signal });
      try {
        expect(getIDTokenSpy).not.toHaveBeenCalled();
        const [url, options] = fetchSpy.mock.calls[0]!;
        expect((url as URL).searchParams.get("audience")).toBe(
          process.env.ANTHROPIC_OIDC_AUDIENCE!,
        );
        expect((url as URL).searchParams.get("existing")).toBe("1");
        expect(options.headers.Authorization).toBe("Bearer mock-request-token");
        expect(options.signal).toBeInstanceOf(AbortSignal);
        expect(readFileSync(handle!.tokenFile, "utf8")).toBe(
          "fetch-identity-token",
        );
        controller.abort();
        expect(existsSync(handle!.tokenFile)).toBe(false);
        expect(process.env.ANTHROPIC_PROFILE).toBeUndefined();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      } finally {
        handle?.stop();
      }
    });

    test("pre-aborted setup allocates nothing and makes no request", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const controller = new AbortController();
      controller.abort();
      await expect(
        setupWorkloadIdentity({ signal: controller.signal }),
      ).rejects.toThrow();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(getIDTokenSpy).not.toHaveBeenCalled();
      expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(false);
    });

    test("setup abort settles even if fetch never resolves", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      fetchSpy.mockImplementation(() => new Promise(() => {}));
      const controller = new AbortController();
      const pending = setupWorkloadIdentity({ signal: controller.signal });
      const requestSignal = fetchSpy.mock.calls[0]![1].signal as AbortSignal;
      controller.abort();
      await expect(pending).rejects.toThrow();
      expect(requestSignal.aborted).toBe(true);
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(false);
    }, 1000);

    test("stop aborts a hanging refresh and contains its late rejection", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "rule";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org";
      const controller = new AbortController();
      const handle = await setupWorkloadIdentity({ signal: controller.signal });
      let reject!: (error: Error) => void;
      fetchSpy.mockImplementation(
        () =>
          new Promise((_, no) => {
            reject = no;
          }),
      );
      const refresh = setIntervalSpy.mock.calls[0]![0] as () => void;
      refresh();
      const requestSignal = fetchSpy.mock.calls[1]![1].signal as AbortSignal;
      expect(handle!.stop()).toBeUndefined();
      expect(requestSignal.aborted).toBe(true);
      reject(new Error("late network failure"));
      await Bun.sleep(0);
      expect(existsSync(handle!.tokenFile)).toBe(false);
      expect(warningSpy).not.toHaveBeenCalled();
      refresh();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    }, 1000);

    test("stop removes only the action's own directory", async () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_test";
      process.env.ANTHROPIC_ORGANIZATION_ID =
        "00000000-0000-0000-0000-000000000000";
      // Caller-supplied profile configuration lives under the same per-job
      // RUNNER_TEMP, and later steps depend on it outliving this one.
      const operatorConfigDir = join(tempDir, "operator-config");
      const operatorProfilePath = join(
        operatorConfigDir,
        "configs",
        "default.json",
      );
      mkdirSync(join(operatorConfigDir, "configs"), { recursive: true });
      writeFileSync(operatorProfilePath, '{"operator":true}');
      process.env.ANTHROPIC_CONFIG_DIR = operatorConfigDir;
      process.env.ANTHROPIC_PROFILE = "operator";
      const callerFile = join(tempDir, "caller-artifact");
      writeFileSync(callerFile, "keep");

      const handle = await setupWorkloadIdentity();
      expect(existsSync(handle!.tokenFile)).toBe(true);

      handle!.stop();

      expect(existsSync(join(tempDir, "claude-workload-identity"))).toBe(false);
      expect(existsSync(callerFile)).toBe(true);
      expect(readFileSync(callerFile, "utf-8")).toBe("keep");
      expect(process.env.ANTHROPIC_CONFIG_DIR).toBe(operatorConfigDir);
      expect(process.env.ANTHROPIC_PROFILE).toBe("operator");
      expect(readFileSync(operatorProfilePath, "utf-8")).toBe(
        '{"operator":true}',
      );
    });
  });
});
