#!/usr/bin/env bun

/**
 * Offline input preflight for the standalone base action.
 *
 * The composite action runs this after dependencies are installed and before
 * any backend installation. It normalizes the raw inputs with the same rules
 * the entry point uses and publishes only the resulting contract mode, so the
 * legacy Claude installer runs for `legacy-claude` and a backend-neutral run
 * never downloads Claude first.
 *
 * It performs no setup: it does not write, export or refresh a credential, does
 * not touch Claude settings, plugins or workload identity, and does not create
 * the prompt file. An inline prompt only contributes a candidate request path;
 * the entry point still owns that file.
 */
import * as core from "@actions/core";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { collectActionInputs } from "./action-inputs";
import { normalizeAgentInputs } from "./compat/legacy-inputs";
import { ContractValidationError } from "./contracts";

type Environment = Readonly<Record<string, string | undefined>>;

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

/**
 * Base for relative input paths. The runner sets `GITHUB_WORKSPACE`; local
 * invocations fall back to the current directory. The normalizer rejects a
 * relative value, so nothing here silently guesses.
 */
function resolveCwd(env: Environment): string {
  const workspace = env.GITHUB_WORKSPACE;
  return hasText(workspace) ? workspace.trim() : process.cwd();
}

/**
 * Candidate request path for an inline agent prompt. The preflight never
 * creates it; it only proves the path is absolute so the entry point can own
 * the real, run-unique file.
 */
function resolvePromptCandidate(env: Environment): string {
  const base = hasText(env.RUNNER_TEMP) ? env.RUNNER_TEMP.trim() : tmpdir();
  const candidate = resolve(base, "claude-action", "prompt.txt");
  if (!isAbsolute(candidate)) {
    throw new Error("preflight prompt candidate is not absolute");
  }
  return candidate;
}

/** Controlled failure text: contract messages only, never raw causes. */
function describeFailure(error: unknown): string {
  if (!(error instanceof ContractValidationError)) {
    const name = error instanceof Error ? error.name : "unknown error";
    return `Agent input preflight failed with ${name}`;
  }

  const paths = error.issues
    .map((issue) => issue.path.map(String).join("."))
    .filter((path) => path.length > 0);
  const detail = paths.length > 0 ? ` (${paths.join(", ")})` : "";
  return `Agent input preflight rejected the inputs: ${error.message}${detail}`;
}

async function run(): Promise<void> {
  const env = process.env;
  const result = await normalizeAgentInputs(collectActionInputs(env), {
    cwd: resolveCwd(env),
    generatedPromptPath: resolvePromptCandidate(env),
  });

  // The mode is the only published value: it decides whether the legacy
  // Claude installer runs. No input value or credential is written here.
  core.setOutput("mode", result.mode);
  core.info(`Agent input contract: ${result.mode}`);
}

if (import.meta.main) {
  try {
    await run();
  } catch (error) {
    core.setFailed(describeFailure(error));
  }
}
