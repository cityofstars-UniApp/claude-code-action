#!/usr/bin/env bun

/**
 * Workload Identity Federation support.
 *
 * When the federation inputs are configured, the action fetches a GitHub
 * Actions OIDC token (JWT), writes it to a file, and points the Claude Code
 * CLI at it via ANTHROPIC_IDENTITY_TOKEN_FILE. The CLI exchanges the JWT for
 * a short-lived Anthropic access token using the federation rule, so no
 * static ANTHROPIC_API_KEY is needed.
 *
 * GitHub's OIDC tokens are short-lived and the CLI re-reads the token file
 * every time it refreshes its Anthropic access token, so the action keeps the
 * file fresh in the background for long-running executions.
 */

import * as core from "@actions/core";
import { createHash } from "crypto";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { isAbsolute, join } from "path";
import { actionTempRoot } from "./temp-paths";

/** How often the GitHub OIDC identity token file is rewritten. */
const REFRESH_INTERVAL_MS = 4 * 60 * 1000;

/**
 * Default audience requested on the GitHub OIDC token. Scopes the JWT to the
 * Claude API token exchange; override with the anthropic_oidc_audience input
 * if your federation rule expects a different audience.
 */
const DEFAULT_OIDC_AUDIENCE = "https://api.anthropic.com";

export type WorkloadIdentityHandle = {
  tokenFile: string;
  stop: () => void;
};

/** Safe setup failure with a reachable, synchronous cleanup retry. */
export class WorkloadIdentitySetupError extends Error {
  #cleanup: () => void;

  constructor(message: string, cleanup: () => void) {
    super(message);
    this.name = "WorkloadIdentitySetupError";
    this.#cleanup = cleanup;
  }

  cleanup(): void {
    this.#cleanup();
  }
}

/**
 * Whether the workload identity federation inputs are configured.
 * Mirrors the Claude Code CLI's env detection, which requires the federation
 * rule ID and organization ID.
 */
export function isWorkloadIdentityConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(
    env.ANTHROPIC_FEDERATION_RULE_ID?.trim() &&
      env.ANTHROPIC_ORGANIZATION_ID?.trim(),
  );
}

// Observe late failures even when the underlying legacy client ignores abort.
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

async function fetchIdentityToken(
  audience: string,
  signal: AbortSignal,
  useFetch: boolean,
  env: NodeJS.ProcessEnv,
  requestState: { pending: boolean },
): Promise<string> {
  if (requestState.pending) {
    throw new Error("A previous OIDC request is still pending");
  }
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    const request = new AbortController();
    const abort = () => request.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(
      () => request.abort(new Error("OIDC request timed out")),
      30_000,
    );
    try {
      const operation = async () => {
        requestState.pending = true;
        try {
          if (!useFetch) return await core.getIDToken(audience);
          const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL!);
          url.searchParams.set("audience", audience);
          const response = await fetch(url, {
            headers: {
              Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? ""}`,
            },
            signal: request.signal,
          });
          if (!response.ok)
            throw new Error(`OIDC request failed (${response.status})`);
          const body = (await response.json()) as { value?: unknown };
          if (typeof body.value !== "string" || !body.value) {
            throw new Error("OIDC response did not contain an identity token");
          }
          return body.value;
        } finally {
          requestState.pending = false;
        }
      };
      return await abortable(operation(), request.signal);
    } catch (error) {
      // Legacy clients and non-cooperating fetch implementations may ignore
      // abort. Never overlap an underlying request, including response parsing.
      if (
        signal.aborted ||
        requestState.pending ||
        (!useFetch && request.signal.aborted) ||
        attempt >= 3
      ) {
        throw error;
      }
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
    // Retry delays must also be cancellable, without leaving timers alive.
    let delay: ReturnType<typeof setTimeout> | undefined;
    try {
      await abortable(
        new Promise<void>((resolve) => {
          delay = setTimeout(resolve, 5000 * 2 ** (attempt - 1));
        }),
        signal,
      );
    } finally {
      clearTimeout(delay);
    }
  }
}

/**
 * Writes a profile config that switches federation resolution to the
 * file-backed path. Resolving federation through a profile (rather than bare
 * env vars) enables the SDK's on-disk credentials cache, so the several
 * `claude` processes the action spawns (plugin installs, main query) share
 * one exchanged access token instead of each re-exchanging the single-use
 * GitHub OIDC token, which fails with 401 (`jti_reused`).
 *
 * The profile is intentionally minimal: the SDK gap-fills the federation
 * fields (rule, organization, identity-token file, service account, base URL)
 * from the ANTHROPIC_* env vars the action already exports, so the file only
 * needs to exist to turn the cache on.
 *
 * The config dir name embeds a fingerprint of the federation inputs. The
 * SDK's cache reuses a token on `expires_at` alone, with no record of the
 * config that minted it, and the token's scope is bound at mint time — so a
 * later action step in the same job (RUNNER_TEMP is per-job) with different
 * federation inputs must land in a different dir or it would silently reuse
 * the first step's token.
 *
 * Sharing the cache is only safe while the action spawns its `claude`
 * subprocesses sequentially: the SDK cache is not cross-process serialized,
 * and concurrent cache misses would each re-exchange the same single-use
 * identity token. Parallelizing the plugin installs would reintroduce the
 * `jti_reused` failures.
 */
function writeFederationProfile(
  baseDir: string,
  env: NodeJS.ProcessEnv,
): string {
  // Every input that changes which credential the exchange mints must be in
  // here; service_account_id and scope are sent in the exchange request body.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        env.ANTHROPIC_FEDERATION_RULE_ID?.trim() ?? "",
        env.ANTHROPIC_ORGANIZATION_ID?.trim() ?? "",
        env.ANTHROPIC_SERVICE_ACCOUNT_ID?.trim() ?? "",
        env.ANTHROPIC_WORKSPACE_ID?.trim() ?? "",
        env.ANTHROPIC_BASE_URL?.trim() ?? "",
        env.ANTHROPIC_SCOPE?.trim() ?? "",
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  const configDir = join(baseDir, `config-${fingerprint}`);

  mkdirSync(join(configDir, "configs"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(configDir, "configs", "default.json"),
    JSON.stringify(
      { version: "1.0", authentication: { type: "oidc_federation" } },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  return configDir;
}

/**
 * Fetches a GitHub Actions OIDC token, writes it to a file in RUNNER_TEMP,
 * exports ANTHROPIC_IDENTITY_TOKEN_FILE, and starts a background refresh so
 * the file stays valid for long executions.
 *
 * Returns undefined when federation is not configured or is shadowed by a
 * higher-precedence credential. Callers must invoke stop() when execution
 * finishes; it also deletes the identity token and any cached exchanged
 * credential.
 */
export async function setupWorkloadIdentity({
  signal,
  registerCleanup,
  env: explicitEnv,
  tokenDir: explicitTokenDir,
  strictCleanup = false,
  deferFileCleanupOnAbort = false,
}: {
  signal?: AbortSignal;
  registerCleanup?: (cleanup: () => void) => void;
  /** Mutable child-process environment; never merged with process.env. */
  env?: NodeJS.ProcessEnv;
  /** Absolute, not-yet-existing directory owned exclusively by this run. */
  tokenDir?: string;
  /** Surface safe deletion failures to the host's critical cleanup handler. */
  strictCleanup?: boolean;
  /** Internal host option: retain files on abort until stream closure and stop(). */
  deferFileCleanupOnAbort?: boolean;
} = {}): Promise<WorkloadIdentityHandle | undefined> {
  const env = explicitEnv ?? process.env;
  if (!isWorkloadIdentityConfigured(env)) {
    return undefined;
  }

  if (env.ANTHROPIC_API_KEY?.trim() || env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    core.warning(
      "Workload identity federation inputs are set alongside anthropic_api_key or claude_code_oauth_token. The API key/OAuth token takes precedence, so federation will not be used.",
    );
    return undefined;
  }

  const audience = env.ANTHROPIC_OIDC_AUDIENCE?.trim() || DEFAULT_OIDC_AUDIENCE;
  const tokenDir =
    explicitTokenDir ?? join(actionTempRoot(env), "claude-workload-identity");
  const tokenFile = join(tokenDir, "identity-token");

  const controller = new AbortController();
  let stopped = false;
  let ownsDirectory = false;
  let refreshing = false;
  const requestState = { pending: false };
  let refreshInterval: ReturnType<typeof setInterval> | undefined;
  const ownedEnv = new Map<
    string,
    { previous: string | undefined; value: string }
  >();
  const exportEnv = (name: string, value: string) => {
    controller.signal.throwIfAborted();
    ownedEnv.set(name, { previous: env[name], value });
    env[name] = value;
  };
  const warn = (message: string) => {
    try {
      core.warning(message);
    } catch {
      // Reporting must not replace the setup error or break synchronous stop().
    }
  };
  const halt = () => {
    if (!stopped) {
      stopped = true;
      if (refreshInterval !== undefined) clearInterval(refreshInterval);
      signal?.removeEventListener("abort", onAbort);
      controller.abort();
      for (const [name, { previous, value }] of ownedEnv) {
        if (env[name] !== value) continue;
        if (previous === undefined) delete env[name];
        else env[name] = previous;
      }
    }
  };
  const stop = () => {
    halt();
    // Keep ownership on failure so a later stop() can retry file cleanup.
    if (ownsDirectory) {
      try {
        rmSync(tokenDir, { recursive: true, force: true });
        ownsDirectory = false;
      } catch {
        const message =
          "Failed to remove workload identity files; call stop() again to retry cleanup.";
        warn(message);
        // Never attach the original filesystem error: paths may contain secrets.
        if (strictCleanup) throw new Error(message);
      }
    }
  };
  const safeStop = () => {
    try {
      stop();
    } catch {
      // Never replace setup failures or throw from abort event dispatch.
      // The registered stop/error.cleanup retains full cleanup and retries.
    }
  };
  const onAbort = () => {
    try {
      if (deferFileCleanupOnAbort) halt();
      else stop();
    } catch {
      // Abort listeners must never throw; full cleanup remains host-owned.
    }
  };
  const writeIdentityToken = async () => {
    const identityToken = await fetchIdentityToken(
      audience,
      controller.signal,
      explicitEnv !== undefined || signal !== undefined,
      env,
      requestState,
    );
    controller.signal.throwIfAborted();
    if (!ownsDirectory) {
      // An existing directory belongs to another run/caller. Never adopt it.
      mkdirSync(tokenDir, { recursive: false, mode: 0o700 });
      ownsDirectory = true;
    }
    core.setSecret(identityToken);
    controller.signal.throwIfAborted();
    writeFileSync(tokenFile, identityToken, { mode: 0o600 });
  };

  try {
    // Register before listeners, requests, timers, directories or env mutations.
    registerCleanup?.(stop);
    controller.signal.throwIfAborted();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    controller.signal.throwIfAborted();
    if (explicitTokenDir !== undefined && !isAbsolute(explicitTokenDir)) {
      throw new Error("Workload identity token directory must be absolute");
    }
    if (
      explicitEnv !== undefined &&
      (!env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim() ||
        !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim())
    ) {
      throw new Error("Explicit environment is missing OIDC credentials");
    }
    await writeIdentityToken();
    controller.signal.throwIfAborted();
    exportEnv("ANTHROPIC_IDENTITY_TOKEN_FILE", tokenFile);
    if (env.ANTHROPIC_CONFIG_DIR?.trim() || env.ANTHROPIC_PROFILE?.trim()) {
      core.warning(
        "ANTHROPIC_CONFIG_DIR or ANTHROPIC_PROFILE is already set, so the action will not write its own federation profile. Credential caching across the spawned Claude processes follows the existing profile configuration.",
      );
    } else {
      exportEnv("ANTHROPIC_CONFIG_DIR", writeFederationProfile(tokenDir, env));
      exportEnv("ANTHROPIC_PROFILE", "default");
    }
    console.log("Workload identity federation configured.");
    controller.signal.throwIfAborted();

    refreshInterval = setInterval(() => {
      if (stopped || refreshing) return;
      refreshing = true;
      void writeIdentityToken()
        .catch(() => {
          if (!stopped) {
            warn(
              "Failed to refresh the GitHub Actions OIDC identity token: token request or file update failed.",
            );
          }
        })
        .finally(() => {
          refreshing = false;
        });
    }, REFRESH_INTERVAL_MS);
    return { tokenFile, stop };
  } catch {
    const cancelled = controller.signal.aborted;
    // No query owns these files on failed setup, even in deferred-abort mode.
    safeStop();
    // One immediate retry handles transient filesystem contention without sleeps.
    if (ownsDirectory) safeStop();
    // Neither network/filesystem messages nor abort reasons are safe to expose.
    throw new WorkloadIdentitySetupError(
      cancelled
        ? "Workload identity setup was cancelled."
        : "Failed to fetch a GitHub Actions OIDC token for workload identity federation: token request or file initialization failed. Did you remember to add `id-token: write` to your workflow permissions?",
      stop,
    );
  }
}
