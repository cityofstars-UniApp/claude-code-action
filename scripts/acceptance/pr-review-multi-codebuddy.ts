#!/usr/bin/env bun

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import type { Octokit } from "@octokit/rest";

import { compileFlow } from "../../src/flows/compiler";
import { runPrReviewMulti } from "../../src/flows/pr-review-multi";
import { parseRepositorySettings } from "../../src/flows/settings";
import { redactSecrets } from "../../src/github/utils/sanitizer";
import {
  runManagedAgent,
  type ManagedAgentOutcome,
  type RunManagedAgentOptions,
} from "../../src/managed-agent";
import { createMockContext } from "../../test/mockContext";

const PATCH = [
  "@@ -1,3 +1,3 @@",
  " export function add(a: number, b: number) {",
  "-  return a + b;",
  "+  return a - b;",
  " }",
].join("\n");

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stageId(request: RunManagedAgentOptions): string {
  const taskRoot = request.flow?.taskRoot;
  if (taskRoot === undefined) throw new Error("missing review stage root");
  return basename(taskRoot);
}

function contextFiles(request: RunManagedAgentOptions): string[] {
  const mount = request.flow?.mounts.find((entry) => entry.scope === "context");
  if (mount === undefined) return [];
  const values: string[] = [];
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) visit(path);
      else values.push(readFileSync(path, "utf8"));
    }
  };
  visit(mount.source);
  return values;
}

function diagnosticText(outcome: ManagedAgentOutcome): string[] {
  const paths = [
    outcome.artifacts.eventsFile,
    outcome.artifacts.resultFile,
    outcome.diagnostics?.nativeFile,
    outcome.diagnostics?.summaryFile,
  ].filter((path): path is string => path !== undefined);
  return paths.map((path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  });
}

async function main(): Promise<void> {
  if (process.platform !== "linux") {
    throw new Error(
      "The real CodeBuddy acceptance harness must run in WSL/Linux",
    );
  }
  const apiKey = process.env.CODEBUDDY_API_KEY;
  const model = process.env.CODEBUDDY_MODEL;
  if (!apiKey) throw new Error("CODEBUDDY_API_KEY is required");
  if (!model) throw new Error("CODEBUDDY_MODEL is required");

  const root = mkdtempSync(join(tmpdir(), "codebuddy-multi-review-"));
  const repo = join(root, "repository");
  const runnerTemp = join(root, "runner-temp");
  mkdirSync(repo);
  mkdirSync(runnerTemp);
  try {
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "acceptance@example.com"]);
    git(repo, ["config", "user.name", "Acceptance"]);
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src/calculator.ts"),
      "export function add(a: number, b: number) {\n  return a + b;\n}\n",
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "base"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    writeFileSync(
      join(repo, "src/calculator.ts"),
      "export function add(a: number, b: number) {\n  return a - b;\n}\n",
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "head"]);
    const headSha = git(repo, ["rev-parse", "HEAD"]);
    const head = git(repo, ["rev-parse", "HEAD"]);
    const indexBefore = readFileSync(join(repo, ".git/index"));
    const identity = {
      id: 1,
      name: "acceptance-repo",
      full_name: "acceptance-owner/acceptance-repo",
      owner: { login: "acceptance-owner" },
    };
    const pull = {
      number: 1,
      state: "open",
      merged: false,
      title: "Change calculator addition",
      body: "The implementation changed the add operation.",
      changed_files: 1,
      isCrossRepository: false,
      base: { sha: baseSha, ref: "main", repo: identity },
      head: { sha: headSha, ref: "feature", repo: identity },
    };
    const writes: Array<Record<string, unknown>> = [];
    const octokit = {
      pulls: {
        get: async () => ({ data: pull }),
        listFiles: async () => ({
          data: [
            {
              filename: "src/calculator.ts",
              patch: PATCH,
              status: "modified",
              additions: 1,
              deletions: 1,
            },
          ],
          headers: {},
        }),
        createReview: async (params: Record<string, unknown>) => {
          writes.push(params);
          return { data: { id: 1 } };
        },
      },
    } as unknown as Octokit;
    const context = createMockContext({
      eventName: "pull_request",
      eventAction: "opened",
      entityNumber: 1,
      isPR: true,
      repository: {
        owner: "acceptance-owner",
        repo: "acceptance-repo",
        full_name: "acceptance-owner/acceptance-repo",
        default_branch: "main",
      },
      payload: {
        action: "opened",
        pull_request: {
          number: 1,
          title: pull.title,
          body: pull.body,
          base: pull.base,
          head: pull.head,
        },
        repository: identity,
      } as never,
    });
    const inputs = {
      INPUT_AGENT_BACKEND: "codebuddy",
      INPUT_CODEBUDDY_MODEL: model,
      INPUT_CODEBUDDY_INTERNET_ENVIRONMENT:
        process.env.CODEBUDDY_INTERNET_ENVIRONMENT ?? "internal",
      INPUT_TIMEOUT_SECONDS: "900",
      RUNNER_TEMP: runnerTemp,
    };
    const settings = parseRepositorySettings(inputs);
    const plan = await compileFlow({
      root: resolve(import.meta.dir, "../.."),
      flowId: "pr-review-multi",
      settings,
    });
    const prompts: Record<string, string> = {};
    const stages: string[] = [];
    const diagnostics: Record<string, string> = {};
    const contextSnapshots: Record<string, string[]> = {};
    let judgeSawContext = false;
    let judgePromptContainedCandidateBody = false;
    const wrappedManaged = async (request: RunManagedAgentOptions) => {
      const id = stageId(request);
      stages.push(id);
      prompts[id] = request.prompt;
      const context = contextFiles(request);
      if (context.length > 0) {
        contextSnapshots[id] = context;
        for (const contents of context) {
          if (contents.includes(apiKey)) {
            throw new Error("API credential leaked into review context");
          }
        }
        if (id === "judge") {
          const candidateBodies = context
            .filter((value) => value.includes('"candidateId"'))
            .flatMap((value) => {
              const parsed = JSON.parse(value) as {
                candidates?: Array<{ body?: unknown }>;
              };
              return (parsed.candidates ?? [])
                .map((candidate) => candidate.body)
                .filter((body): body is string => typeof body === "string");
            });
          judgePromptContainedCandidateBody = candidateBodies.some((body) =>
            request.prompt.includes(body),
          );
        }
      }
      const outcome = await runManagedAgent(request);
      diagnostics[id] = diagnosticText(outcome).join("\n");
      judgeSawContext =
        judgeSawContext ||
        (id === "judge" &&
          diagnostics[id]!.includes("/agent/context/manifest.json"));
      return outcome;
    };

    const result = await runPrReviewMulti({
      root: resolve(import.meta.dir, "../.."),
      plan,
      settings,
      inputs,
      context,
      octokit,
      githubToken: "local-fixture-token",
      cwd: repo,
      tempRoot: runnerTemp,
      signal: new AbortController().signal,
      runManaged: wrappedManaged,
    });

    const statusAfter = git(repo, ["status", "--porcelain=v1"]);
    const indexAfter = readFileSync(join(repo, ".git/index"));
    if (statusAfter !== "" || git(repo, ["rev-parse", "HEAD"]) !== head) {
      throw new Error("The acceptance run modified the source repository");
    }
    if (
      !indexAfter.equals(indexBefore) ||
      sha256(indexAfter) !== sha256(indexBefore)
    ) {
      throw new Error("The acceptance run modified the Git index");
    }
    if (writes.length !== 1) {
      throw new Error(
        `Expected one fake GitHub publisher write, received ${writes.length}`,
      );
    }
    const published = JSON.stringify(writes[0]);
    if (published.includes(apiKey)) {
      throw new Error("API credential leaked into the published review");
    }
    const comments = Array.isArray(writes[0]?.comments)
      ? (writes[0].comments as Array<Record<string, unknown>>)
      : [];
    const expected = comments.some(
      (comment) =>
        comment.path === "src/calculator.ts" &&
        typeof comment.line === "number" &&
        /subtract|minus|wrong|incorrect|addition|add/i.test(
          String(comment.body),
        ),
    );
    if (!expected) {
      throw new Error(
        "CodeBuddy did not publish the expected arithmetic correctness finding",
      );
    }
    if (!prompts.judge?.includes("/agent/context/manifest.json")) {
      throw new Error(
        "Judge prompt did not instruct reading the Context manifest",
      );
    }
    if (judgePromptContainedCandidateBody) {
      throw new Error(
        "Judge prompt inlined a candidate body instead of only files",
      );
    }
    if (!judgeSawContext) {
      throw new Error(
        "CodeBuddy Judge diagnostics did not show a read of /agent/context/manifest.json",
      );
    }
    if (!stages.includes("correctness")) {
      throw new Error(
        "CodeBuddy Router did not select the correctness specialist",
      );
    }

    console.log(
      JSON.stringify(
        {
          status: "passed",
          backend: "codebuddy",
          model,
          stages,
          publication: result.publicationStatus,
          finding: {
            path: "src/calculator.ts",
            count: comments.length,
          },
          contextConsumed: judgeSawContext,
          redaction: "passed",
          repositoryWrites: 0,
          hostedAcceptance: "pending",
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(redactSecrets(message));
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await main();
