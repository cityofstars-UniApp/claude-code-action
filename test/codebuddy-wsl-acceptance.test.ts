import { afterEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Octokit } from "@octokit/rest";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import type {
  IsolatedCliProcess,
  SpawnIsolatedCliInvocationOptions,
} from "../base-action/src/runtime/isolated-cli";
import type { PreparedWorkflowSnapshot } from "../src/flows/workflow-production-runtime";
import type { RepositorySettings } from "../src/flows/schema";
import { NodeResultStore } from "../src/flows/node-result-store";
import type { NormalizedCandidatesResult } from "../src/flows/review-transform-contracts";
import type { PrAgentReviewSnapshot } from "../src/github/pr-agent-review";
import type {
  ManagedAgentOutcome,
  RunManagedAgentOptions,
} from "../src/managed-agent";
import type { GitHubPrReviewCrossProcessLock } from "../src/flows/github-pr-review-publisher";
import { mockPullRequestOpenedContext } from "./mockContext";

const ACCEPTANCE_FLAG = "RUN_REAL_CODEBUDDY_ACCEPTANCE";
const MODEL = "deepseek-v4.1-flash";
const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const WORKFLOW_RUNTIME_MODULE = resolve(
  import.meta.dir,
  "../src/flows/workflow-production-runtime.ts",
);
const MANAGED_AGENT_MODULE = resolve(
  import.meta.dir,
  "../src/managed-agent.ts",
);
const ISOLATED_CLI_MODULE = resolve(
  import.meta.dir,
  "../base-action/src/runtime/isolated-cli.ts",
);
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function settings(): RepositorySettings {
  return Object.freeze({
    backend: "codebuddy",
    mainModel: MODEL,
    subagentModel: MODEL,
    timeoutSeconds: 7_200,
    diagnosticMode: "full",
    maxParallelNodes: 1,
  });
}

function fakeGitHub(): {
  readonly octokit: Octokit;
  readonly reviews: Array<Record<string, any>>;
} {
  const reviews: Array<Record<string, any>> = [];
  const pulls = {
    get: async () => ({
      data: {
        number: 456,
        state: "open",
        merged: false,
        title: "Add a first-value helper",
        body: "Adds a small helper with a boundary defect for acceptance review.",
        changed_files: 1,
        base: {
          sha: BASE_SHA,
          repo: {
            id: 1,
            full_name: "test-owner/test-repo",
            name: "test-repo",
            owner: { login: "test-owner" },
          },
        },
        head: {
          sha: HEAD_SHA,
          repo: {
            id: 1,
            full_name: "test-owner/test-repo",
            name: "test-repo",
            owner: { login: "test-owner" },
          },
        },
      },
    }),
    listFiles: async () => ({ data: [] }),
    listReviews: async () => ({
      data: reviews.map((review) => ({ ...review })),
    }),
    createReview: async (input: Record<string, any>) => {
      const review = {
        id: 90,
        html_url:
          "https://github.com/test-owner/test-repo/pull/456#discussion_r90",
        commit_id: input.commit_id,
        state: "COMMENTED",
        user: {
          login: "github-actions[bot]",
          id: 1,
          type: "Bot",
        },
        body: input.body,
        comments: input.comments,
      };
      reviews.push(review);
      return { data: review };
    },
  };
  const octokit = {
    pulls,
    issues: {
      createComment: async () => ({ data: { id: 1 } }),
    },
    paginate: async (
      method: (input: Record<string, unknown>) => Promise<{ data: unknown }>,
      input: Record<string, unknown>,
    ) => (await method(input)).data,
  } as unknown as Octokit;
  return { octokit, reviews };
}

async function snapshotFingerprint(snapshotRoot: string): Promise<string> {
  const relativePaths = [
    "base",
    "diff/changes.diff",
    "workspace/src/numbers.ts",
  ] as const;
  const entries: Array<{
    path: string;
    mode: number;
    content: string | null;
  }> = [];
  for (const relativePath of relativePaths) {
    const path = join(snapshotRoot, relativePath);
    const info = await stat(path);
    entries.push({
      path: relativePath,
      mode: info.mode & 0o777,
      content: info.isFile() ? await readFile(path, "utf8") : null,
    });
  }
  return JSON.stringify(entries);
}

async function prepareAcceptanceSnapshot(
  root: string,
): Promise<PreparedWorkflowSnapshot> {
  const snapshotRoot = join(root, "snapshot");
  const headPath = join(snapshotRoot, "workspace");
  const basePath = join(snapshotRoot, "base");
  const diffPath = join(snapshotRoot, "diff");
  const source = [
    "export function firstValue(values: readonly number[]): number {",
    "  return values[1]!;",
    "}",
    "",
  ].join("\n");
  const diff = [
    "diff --git a/src/numbers.ts b/src/numbers.ts",
    "new file mode 100644",
    "index 0000000..1111111",
    "--- /dev/null",
    "+++ b/src/numbers.ts",
    "@@ -0,0 +1,3 @@",
    "+export function firstValue(values: readonly number[]): number {",
    "+  return values[1]!;",
    "+}",
    "",
  ].join("\n");
  await mkdir(join(headPath, "src"), { recursive: true, mode: 0o700 });
  await mkdir(basePath, { recursive: true, mode: 0o700 });
  await mkdir(diffPath, { recursive: true, mode: 0o700 });
  await writeFile(join(headPath, "src", "numbers.ts"), source, {
    mode: 0o600,
  });
  await writeFile(join(diffPath, "changes.diff"), diff, { mode: 0o600 });
  const lineRanges = Object.freeze({
    "src/numbers.ts": Object.freeze([{ start: 1, end: 3 }]),
  });
  const reviewSnapshot: PrAgentReviewSnapshot = {
    version: 1,
    kind: "review",
    contextMode: "repository",
    repository: { id: 1, fullName: "test-owner/test-repo" },
    headRepository: { id: 1, fullName: "test-owner/test-repo" },
    number: 456,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    expectedChangedFiles: 1,
    mentionThreadCommentId: null,
    title: "CodeBuddy acceptance review",
    body: "Acceptance review body",
    prompt:
      "Review this pull request. It adds a first-value helper; inspect the changed code carefully for boundary behavior.",
    diff,
    diffBytes: Buffer.byteLength(diff, "utf8"),
    files: [
      {
        path: "src/numbers.ts",
        previousPath: null,
        status: "added",
        patch:
          "+export function firstValue(values: readonly number[]): number {\n+  return values[1]!;\n+}",
        lineRanges: lineRanges["src/numbers.ts"],
      },
    ],
    lineRanges,
  };
  for (const path of [
    join(headPath, "src", "numbers.ts"),
    join(diffPath, "changes.diff"),
  ]) {
    await chmod(path, 0o444);
  }
  for (const path of [headPath, join(headPath, "src"), basePath, diffPath]) {
    await chmod(path, 0o555);
  }
  await chmod(snapshotRoot, 0o555);
  return Object.freeze({
    snapshot: Object.freeze({
      id: "codebuddy-acceptance-snapshot",
      headPath,
      basePath,
      diffPath,
    }),
    snapshotRoot,
    sourceSnapshot: reviewSnapshot,
    reviewSnapshot,
    repositoryId: 1,
    repositoryFullName: "test-owner/test-repo",
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    diffDigest: sha256(diff),
  });
}

function fakePublicationLock(): GitHubPrReviewCrossProcessLock {
  return {
    async acquire() {
      return Object.freeze({ release: async () => undefined });
    },
  };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test.skipIf(
  process.platform !== "linux" || process.env[ACCEPTANCE_FLAG] !== "1",
)(
  "real CodeBuddy WSL acceptance reaches every v2 review stage and publication",
  async () => {
    const apiKey = process.env.CODEBUDDY_API_KEY;
    if (apiKey === undefined || apiKey.length === 0) {
      throw new Error("CODEBUDDY_API_KEY is required for acceptance");
    }

    const isolatedCli = await import(ISOLATED_CLI_MODULE);
    const realSpawnIsolatedCli = isolatedCli.spawnIsolatedCli as (
      options: SpawnIsolatedCliInvocationOptions,
    ) => IsolatedCliProcess;
    const isolatedSpawns: Array<{
      readonly args: readonly string[];
      readonly command: string;
      readonly env: Readonly<Record<string, string>>;
    }> = [];
    await mock.module(ISOLATED_CLI_MODULE, () => ({
      ...isolatedCli,
      spawnIsolatedCli(
        options: Parameters<typeof realSpawnIsolatedCli>[0],
      ): ReturnType<typeof realSpawnIsolatedCli> {
        isolatedSpawns.push({
          args: [...options.args],
          command: options.command,
          env: { ...options.env },
        });
        return realSpawnIsolatedCli(options);
      },
    }));
    const [{ runWorkflowEntrypoint }, { MANAGED_AGENT_PINS, runManagedAgent }] =
      (await Promise.all([
        import(WORKFLOW_RUNTIME_MODULE),
        import(MANAGED_AGENT_MODULE),
      ])) as [
        typeof import("../src/flows/workflow-production-runtime"),
        typeof import("../src/managed-agent"),
      ];
    expect(MANAGED_AGENT_PINS.codebuddy.cliVersion).toBe("2.188.1");

    const root = await mkdtemp(join(tmpdir(), "codebuddy-wsl-acceptance-"));
    roots.push(root);
    const github = fakeGitHub();
    const managedRuns: Array<{
      readonly options: RunManagedAgentOptions;
      readonly outcome: ManagedAgentOutcome;
    }> = [];
    let snapshotRoot: string | undefined;
    let snapshotFingerprintBeforeRun: string | undefined;

    const previousInternet = process.env.CODEBUDDY_INTERNET_ENVIRONMENT;
    const previousGithub = process.env.GITHUB_TOKEN;
    const previousDefaultWorkflow = process.env.DEFAULT_WORKFLOW_TOKEN;
    const previousCodexMain = process.env.CODEX_MAIN_API_KEY;
    const previousCodexSubagent = process.env.CODEX_SUBAGENT_API_KEY;
    const previousClaudeMain = process.env.CLAUDE_MAIN_API_KEY;
    const previousClaudeSubagent = process.env.CLAUDE_SUBAGENT_API_KEY;
    process.env.CODEBUDDY_INTERNET_ENVIRONMENT = "internal";
    process.env.GITHUB_TOKEN = "acceptance-github-token-sentinel";
    process.env.DEFAULT_WORKFLOW_TOKEN = "acceptance-default-token-sentinel";
    process.env.CODEX_MAIN_API_KEY = "acceptance-codex-key-sentinel";
    process.env.CODEX_SUBAGENT_API_KEY = "acceptance-codex-subagent-sentinel";
    process.env.CLAUDE_MAIN_API_KEY = "acceptance-claude-key-sentinel";
    process.env.CLAUDE_SUBAGENT_API_KEY = "acceptance-claude-subagent-sentinel";

    try {
      const result = await runWorkflowEntrypoint(
        {
          root: process.cwd(),
          inputs: {
            INPUT_AGENT_BACKEND: "codebuddy",
            INPUT_MODEL: MODEL,
            INPUT_CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
            INPUT_DIAGNOSTIC_MODE: "full",
            INPUT_TIMEOUT_SECONDS: "7200",
            RUNNER_TEMP: root,
          },
          context: mockPullRequestOpenedContext,
          octokit: github.octokit,
          githubToken: "acceptance-github-token-sentinel",
          cwd: process.cwd(),
          tempRoot: root,
          diagnosticsRoot: join(root, "diagnostics"),
          signal: new AbortController().signal,
          requestedFlowId: "pr-review",
        },
        {
          settings: settings(),
          prepareSnapshot: async ({ root: runRoot }) => {
            const prepared = await prepareAcceptanceSnapshot(runRoot);
            snapshotRoot = prepared.snapshotRoot;
            snapshotFingerprintBeforeRun = await snapshotFingerprint(
              prepared.snapshotRoot,
            );
            return prepared;
          },
          wrapAgentExecutor: (production) => ({
            async execute(request) {
              expect(request.environment.sandbox).toBe("read-only");
              expect(
                request.environment.mounts.every((mount) => mount.readOnly),
              ).toBe(true);
              expect(
                request.environment.mounts.every((mount) =>
                  ["head", "base", "diff", "context"].includes(mount.scope),
                ),
              ).toBe(true);
              return await production.execute(request);
            },
          }),
          runManaged: async (options) => {
            const outcome = await runManagedAgent(options);
            let preservedOutcome = outcome;
            if (outcome.diagnostics?.directory) {
              const destination = join(
                root,
                "preserved-diagnostics",
                `${managedRuns.length}-${options.stageId ?? "stage"}`,
              );
              await cp(outcome.diagnostics.directory, destination, {
                recursive: true,
              });
              preservedOutcome = {
                ...outcome,
                diagnostics: {
                  ...outcome.diagnostics,
                  directory: destination,
                  ...(outcome.diagnostics.agentFile === undefined
                    ? {}
                    : {
                        agentFile: join(
                          destination,
                          basename(outcome.diagnostics.agentFile),
                        ),
                      }),
                  summaryFile: join(
                    destination,
                    basename(outcome.diagnostics.summaryFile),
                  ),
                  ...(outcome.diagnostics.nativeFile === undefined
                    ? {}
                    : {
                        nativeFile: join(
                          destination,
                          basename(outcome.diagnostics.nativeFile),
                        ),
                      }),
                },
              };
            }
            managedRuns.push({ options, outcome: preservedOutcome });
            return preservedOutcome;
          },
          prReviewLock: fakePublicationLock(),
          cleanupRunRoot: false,
        },
      );

      expect(result).not.toBeNull();
      if (result?.run.status !== "succeeded") {
        const managedDetails = await Promise.all(
          managedRuns.map(async ({ options, outcome }) => {
            const hostLog = outcome.diagnostics?.summaryFile
              ? await readFile(
                  join(outcome.diagnostics.directory, "host.log"),
                  "utf8",
                ).catch(() => "")
              : "";
            const summary = outcome.diagnostics?.summaryFile
              ? await readFile(outcome.diagnostics.summaryFile, "utf8").catch(
                  () => "",
                )
              : "";
            const diagnosticFiles = outcome.diagnostics
              ? await readdir(outcome.diagnostics.directory).catch(() => [])
              : [];
            const requestedDiagnosticFiles = options.diagnosticsRoot
              ? await readdir(options.diagnosticsRoot).catch(() => [])
              : [];
            return {
              stageId: options.stageId,
              status: outcome.status,
              phase: outcome.phase,
              error: outcome.error ?? null,
              errorCode: outcome.error?.code ?? null,
              errorMessage: outcome.error?.message ?? null,
              backendVersion: outcome.backendVersion ?? null,
              finalTextLength: outcome.finalText?.length ?? 0,
              diagnostics: outcome.diagnostics ?? null,
              requestedDiagnosticsRoot: options.diagnosticsRoot ?? null,
              requestedDiagnosticFiles,
              diagnosticFiles,
              summary: summary
                .split("\n")
                .filter((line) =>
                  /status|phase|error|route|model|backend|artifact/i.test(line),
                )
                .slice(0, 30)
                .join("\n"),
              hostLog: hostLog
                .split("\n")
                .filter((line) =>
                  /failure|phase|route|models|launch|stderr|error|backend/i.test(
                    line,
                  ),
                )
                .slice(-20)
                .join("\n"),
            };
          }),
        );
        throw new Error(
          JSON.stringify(
            {
              failure: result?.run.failure,
              warnings: result?.run.warnings,
              nodes: result?.run.nodes.map((node) => ({
                nodeId: node.nodeId,
                status: node.status,
                errorCode: node.error?.code ?? null,
                errorPhase: node.error?.phase ?? null,
                errorMessage: node.error?.message ?? null,
              })),
              managed: managedDetails,
            },
            null,
            2,
          ),
        );
      }
      expect(result!.run.status).toBe("succeeded");
      expect(result!.publicationStatus).toBe("published");
      expect(result!.run.route).toEqual({ backend: "codebuddy", model: MODEL });
      expect(result!.run.failure).toBeNull();
      expect(result!.run.nodes.some((node) => node.nodeId === "judge")).toBe(
        true,
      );
      expect(
        result!.run.nodes.some(
          (node) =>
            node.status === "succeeded" && node.nodeId.startsWith("review-"),
        ),
      ).toBe(true);
      expect(managedRuns.length).toBeGreaterThanOrEqual(2);
      const executionSpawns = isolatedSpawns.filter(
        (spawn) =>
          !spawn.args.includes("--version") &&
          Object.hasOwn(spawn.env, "CODEBUDDY_API_KEY"),
      );
      expect(executionSpawns.length).toBeGreaterThanOrEqual(managedRuns.length);
      for (const spawn of executionSpawns) {
        expect(spawn.env.CODEBUDDY_INTERNET_ENVIRONMENT).toBe("internal");
        expect(sha256(spawn.env.CODEBUDDY_API_KEY!)).toBe(sha256(apiKey));
      }
      for (const spawn of isolatedSpawns) {
        for (const forbidden of [
          "DEFAULT_WORKFLOW_TOKEN",
          "GITHUB_TOKEN",
          "CODEX_MAIN_API_KEY",
          "CODEX_SUBAGENT_API_KEY",
          "CLAUDE_MAIN_API_KEY",
          "CLAUDE_SUBAGENT_API_KEY",
          "CODEBUDDY_AUTH_TOKEN",
          "CODEBUDDY_CONFIG_DIR",
        ]) {
          expect(Object.hasOwn(spawn.env, forbidden)).toBe(false);
        }
      }
      for (const { options, outcome } of managedRuns) {
        expect(options.backend).toBe("codebuddy");
        expect(options.inputs.INPUT_MODEL).toBe(MODEL);
        expect(options.flow?.enableSubagents).toBe(false);
        expect(options.flow?.shellEnabled).toBe(false);
        expect(options.flow?.applyPatchEnabled).toBe(false);
        expect(outcome.status).toBe("success");
        expect(outcome.backend).toBe("codebuddy");
        expect(outcome.backendVersion).toBe("2.188.1");
        const nativeFile = outcome.diagnostics?.nativeFile;
        const native = nativeFile
          ? await readFile(nativeFile, "utf8").catch(() => undefined)
          : undefined;
        expect(
          (native ?? outcome.finalText ?? "").trim().length,
        ).toBeGreaterThan(0);
      }

      expect(snapshotRoot).toBeDefined();
      expect(snapshotFingerprintBeforeRun).toBeDefined();
      const before = snapshotFingerprintBeforeRun;
      if (before === undefined) {
        throw new Error("Snapshot fingerprint was not captured before the run");
      }
      const runDirectories = (await readdir(root, { withFileTypes: true }))
        .filter(
          (entry) =>
            entry.isDirectory() && entry.name.startsWith("agent-workflow-"),
        )
        .map((entry) => join(root, entry.name));
      expect(runDirectories).toHaveLength(1);
      const store = new NodeResultStore({
        runRoot: runDirectories[0]!,
        workflowRunId: mockPullRequestOpenedContext.runId,
        workflowId: "pr-review",
        workflowVersion: 2,
      });
      const normalizedResult = await store.readResult("normalize-candidates");
      expect(normalizedResult.status).toBe("succeeded");
      if (normalizedResult.status !== "succeeded") {
        throw new Error("Normalized review result is unavailable.");
      }
      const normalized = (await normalizedResult.readOutput(
        "candidates",
      )) as NormalizedCandidatesResult;
      expect(normalized.candidates.length).toBeGreaterThan(0);

      const compiledResult = await store.readResult("compile-review-report");
      expect(compiledResult.status).toBe("succeeded");
      if (compiledResult.status !== "succeeded") {
        throw new Error("Compiled review report is unavailable.");
      }
      const report = (await compiledResult.readOutput("report")) as {
        readonly findings: readonly unknown[];
      };
      expect(report.findings.length).toBeGreaterThan(0);

      const publishedResult = await store.readResult("publish-review");
      expect(publishedResult.status).toBe("succeeded");
      if (publishedResult.status !== "succeeded") {
        throw new Error("Publication result is unavailable.");
      }
      const publication = (await publishedResult.readOutput("publication")) as {
        readonly status?: string;
      };
      expect(publication.status).toBe("published");
      expect(github.reviews).toHaveLength(1);
      expect(github.reviews[0]?.comments?.length ?? 0).toBeGreaterThan(0);
      expect(github.reviews[0]?.body).toContain("agent-publication");

      expect(await snapshotFingerprint(snapshotRoot!)).toBe(before);
      expect((await readdir(snapshotRoot!)).sort()).toEqual([
        "base",
        "diff",
        "workspace",
      ]);
      expect(
        await stat(join(snapshotRoot!, "workspace", "src", "numbers.ts")).then(
          (info) => info.mode & 0o777,
        ),
      ).toBe(0o444);
    } finally {
      restoreEnv("CODEBUDDY_INTERNET_ENVIRONMENT", previousInternet);
      restoreEnv("GITHUB_TOKEN", previousGithub);
      restoreEnv("DEFAULT_WORKFLOW_TOKEN", previousDefaultWorkflow);
      restoreEnv("CODEX_MAIN_API_KEY", previousCodexMain);
      restoreEnv("CODEX_SUBAGENT_API_KEY", previousCodexSubagent);
      restoreEnv("CLAUDE_MAIN_API_KEY", previousClaudeMain);
      restoreEnv("CLAUDE_SUBAGENT_API_KEY", previousClaudeSubagent);
    }
  },
  900_000,
);
