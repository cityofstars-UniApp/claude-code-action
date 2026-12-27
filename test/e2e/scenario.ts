import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { ParsedGitHubContext } from "../../src/github/context";
import type { FlowId } from "../../src/flows/schema";

export interface ScenarioFile {
  readonly path: string;
  readonly content: string;
  readonly mode?: number;
}

export interface ScenarioReviewFile {
  readonly path: string;
  readonly previousPath?: string | null;
  readonly status: string;
  readonly patch?: string | null;
  readonly lineRanges: readonly {
    readonly start: number;
    readonly end: number;
  }[];
}

export interface ScenarioGitHubOptions {
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly headShaChange?: {
    readonly method: string;
    readonly occurrence?: number;
    readonly headSha: string;
  };
  readonly createReviewError?: (
    input: Readonly<Record<string, unknown>>,
  ) => Error | undefined;
}

export interface LocalScenarioExpect {
  readonly runStatus: "succeeded" | "failed" | "cancelled";
  readonly publicationStatus?: "published" | "skipped";
  readonly reviewCount?: number;
  readonly commentCount?: number;
  readonly failureCode?: string;
  readonly resume?: {
    readonly nodeId: string;
    readonly code: "RESULT_MISSING" | "RESULT_INVALID";
    readonly promptId: string;
  };
  readonly nodeStatuses?: Readonly<Record<string, string>>;
  readonly toolFailureCount?: number;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly parallelism?: {
    readonly minimumMaxParallelNodes: number;
    readonly overlappingNodeIds?: readonly (readonly [string, string])[];
    readonly startsAfter?: Readonly<Record<string, readonly string[]>>;
  };
}

export interface LocalScenario {
  readonly flow: FlowId;
  readonly case: string;
  // Reuse the one-finding plan and all unchanged Agent directives.
  readonly reviewPrompts?: {
    readonly initial: string;
    readonly resume?: string;
    readonly judge?: string;
  };
  readonly context: ParsedGitHubContext;
  readonly headFiles: readonly ScenarioFile[];
  readonly baseFiles?: readonly ScenarioFile[];
  readonly diff?: string;
  readonly reviewFiles?: readonly ScenarioReviewFile[];
  readonly github?: ScenarioGitHubOptions;
  readonly expect: LocalScenarioExpect;
}

export function defineLocalScenario(scenario: LocalScenario): LocalScenario {
  validateCaseName(scenario.case);
  if (scenario.reviewPrompts) {
    if (scenario.flow !== "pr-review")
      throw new Error("Review directives require pr-review");
    for (const name of Object.values(scenario.reviewPrompts))
      validateCaseName(name);
  }
  validateScenarioFiles(scenario.headFiles, "headFiles");
  validateScenarioFiles(scenario.baseFiles ?? [], "baseFiles");
  for (const file of scenario.reviewFiles ?? [])
    validateRelativePath(file.path);
  const parallelism = scenario.expect.parallelism;
  if (
    parallelism !== undefined &&
    (!Number.isSafeInteger(parallelism.minimumMaxParallelNodes) ||
      parallelism.minimumMaxParallelNodes < 2 ||
      parallelism.minimumMaxParallelNodes > 8)
  ) {
    throw new Error(
      "parallelism.minimumMaxParallelNodes must be an integer from 2 to 8",
    );
  }
  if (scenario.diff !== undefined && scenario.reviewFiles === undefined) {
    throw new Error("reviewFiles are required when diff is provided");
  }
  return Object.freeze(scenario);
}

export async function loadLocalScenario(input: {
  readonly root: string;
  readonly flow: string;
  readonly case: string;
}): Promise<LocalScenario> {
  if (input.flow !== "comment" && input.flow !== "pr-review") {
    throw new Error("--flow must be comment or pr-review");
  }
  validateCaseName(input.case);
  const scenarioPath = join(
    input.root,
    "test",
    "e2e",
    "scenarios",
    input.flow,
    `${input.case}.ts`,
  );
  let loaded: unknown;
  try {
    loaded = await import(pathToFileURL(scenarioPath).href);
  } catch {
    throw new Error(`Local scenario could not be loaded: ${scenarioPath}`);
  }
  if (typeof loaded !== "object" || loaded === null) {
    throw new Error("Local scenario module must export a scenario");
  }
  const candidate =
    (loaded as { readonly scenario?: unknown }).scenario ??
    (loaded as { readonly default?: unknown }).default;
  const scenario = candidate as LocalScenario;
  if (scenario.flow !== input.flow || scenario.case !== input.case) {
    throw new Error(
      "Local scenario flow/case does not match the CLI selection",
    );
  }
  return defineLocalScenario(scenario);
}

function validateCaseName(value: string): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) {
    throw new Error("case must match ^[a-z0-9][a-z0-9-]*$");
  }
}

function validateScenarioFiles(
  files: readonly ScenarioFile[],
  label: string,
): void {
  const seen = new Set<string>();
  for (const file of files) {
    validateRelativePath(file.path);
    if (seen.has(file.path))
      throw new Error(`${label} contains duplicate paths`);
    seen.add(file.path);
  }
}

function validateRelativePath(value: string): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\\") ||
    posix.isAbsolute(value) ||
    value
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`scenario path must be repository-relative: ${value}`);
  }
  const resolved = resolve("/", value);
  if (resolved === "/") throw new Error("scenario path must name a file");
}
