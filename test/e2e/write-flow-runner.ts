import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../src/entrypoints/run";
import {
  runWorkflowEntrypoint,
  type WorkflowEntrypointResult,
} from "../../src/flows/workflow-production-runtime";
import type {
  PrDescription,
  PrDescriptionStorage,
} from "../../src/flows/implementation-pr-storage";
import { runManagedAgent } from "../../src/managed-agent";
import type { LocalRunResult } from "./scenario-runner";
import {
  exerciseWriteScenario,
  type WriteScenario,
  type WriteScenarioFlow,
} from "./write-scenario";
import { makeTreeRemovable } from "./tree-cleanup";
import { fixtureGit } from "./git-fixture";
import { createDependencyFixture } from "./dependency-fixture";

const ERRORS: Readonly<Record<string, string>> = Object.freeze({
  unsafe: "PUBLICATION_POLICY_VIOLATION",
  "stale-plan": "PLAN_STALE",
  "stale-plan-before-agent": "PLAN_STALE",
  "missing-base-before-agent": "BASE_NOT_FOUND",
  "resume-dirty": "UNCOMMITTED_CHANGES",
  "resume-stale-plan": "PLAN_STALE",
  "resume-missing-base": "BASE_NOT_FOUND",
  "policy-disabled": "WRITE_POLICY_DISABLED",
  "retry-pr": "PR_PUBLICATION_FAILED",
  unauthorized: "UNAUTHORIZED_TRIGGER",
  conflict: "TASK_CONFLICT",
  "missing-lockfile": "DEPENDENCY_PREPARATION_FAILED",
});
const SECRET_SENTINEL = `ghp_${"g".repeat(36)}`;
const ISSUE_BODY_SENTINEL = "issue-body-local-redaction-fixture";
const EMPTY_OUTPUTS = {
  commit_sha: "",
  branch_name: "",
  pr_number: "",
  pr_url: "",
};

function expectations(
  flow: WriteScenarioFlow,
  name: string,
): WriteScenario["attempts"] {
  const isPr = flow === "implement-pr";
  const success = {
    outputs: {
      publication_status: "published",
      pr_number: isPr ? "456" : "",
      ...(!isPr ? { pr_url: "" } : {}),
    },
    remoteBranch: "matches-output" as const,
    trackingCount: 1,
    pullRequestCount: isPr ? 1 : 0,
  };
  switch (name) {
    case "resume-pr-text":
      if (!isPr) throw new Error("PR text requires implement-pr");
      return [success];
    case "resume-dirty-missing":
    case "resume-uncommitted":
    case "success":
    case "base-advanced":
    case "redaction":
      return [success];
    case "duplicate":
      return [
        success,
        { ...success, remoteBranch: "retained", githubWrites: [] },
      ];
    case "no-change":
    case "unconfigured-repo":
      return [
        {
          outputs: { publication_status: "no-change", ...EMPTY_OUTPUTS },
          remoteBranch: "absent",
          trackingCount: 1,
          pullRequestCount: 0,
          githubWrites: ["issues.createComment", "issues.updateComment"],
        },
      ];
    case "retry-pr":
      if (!isPr) throw new Error("retry-pr requires implement-pr");
      return [
        {
          outputs: { publication_status: "failed", pr_number: "", pr_url: "" },
          remoteBranch: "matches-output",
          trackingCount: 1,
          pullRequestCount: 0,
        },
        {
          ...success,
          remoteBranch: "retained",
          githubWrites: ["pulls.create", "issues.updateComment"],
        },
      ];
    case "policy-disabled":
    case "unauthorized":
    case "conflict":
      return [
        {
          outputs: { conclusion: "failure" },
          remoteBranch: name === "conflict" ? "retained" : "absent",
          trackingCount: 0,
          pullRequestCount: 0,
          githubWrites: [],
        },
      ];
    case "unsafe":
    case "stale-plan":
    case "resume-dirty":
    case "resume-stale-plan":
    case "resume-missing-base":
    case "stale-plan-before-agent":
    case "missing-base-before-agent":
    case "timeout":
    case "cancelled":
    case "missing-lockfile":
      return [
        {
          outputs: { publication_status: "failed", ...EMPTY_OUTPUTS },
          remoteBranch: "absent",
          trackingCount: 1,
          pullRequestCount: 0,
        },
      ];
    default:
      throw new Error("Unknown implementation E2E case");
  }
}

export async function runWriteFlowScenario(input: {
  readonly root: string;
  readonly flow: WriteScenarioFlow;
  readonly case: string;
  readonly keep: boolean;
}): Promise<LocalRunResult> {
  const name = input.case;
  const resumeMutation =
    name === "resume-stale-plan" || name === "resume-missing-base";
  const remainsDirty = name === "resume-dirty";
  const replacesPr = name === "resume-pr-text";
  const dirtyMissing = name === "resume-dirty-missing";
  const resumes =
    replacesPr ||
    dirtyMissing ||
    name === "resume-uncommitted" ||
    resumeMutation ||
    remainsDirty;
  const mode = input.flow === "implement" ? "summary" : "full";
  const checkEvidence = name === "success" || resumes;
  const expected = expectations(input.flow, name);
  const root = await mkdtemp(join(await realpath(tmpdir()), "write-e2e-"));
  const reports = join(
    input.root,
    ".artifacts",
    "local-e2e",
    `${input.flow}-${name}-${Date.now()}`,
  );
  await mkdir(reports, { recursive: true });
  const reportPath = join(reports, "report.json");
  const results: (WorkflowEntrypointResult | null)[] = [];
  const observedCodes: string[] = [];
  let modelTurns = 0;
  const turnFailures: string[] = [];
  let firstTurn:
    | {
        cwd?: string;
        taskRoot?: string;
        homeRoot?: string;
        resultSocket?: string;
        sessionId?: string;
      }
    | undefined;
  const descriptions = new Map<number, PrDescription>();
  const implementationStorage: PrDescriptionStorage = {
    async save(description) {
      const artifactId = descriptions.size + 1;
      descriptions.set(artifactId, description);
      return { artifactId, runId: 1001, digest: "a".repeat(64) };
    },
    async load({ artifactId }) {
      const description = descriptions.get(artifactId);
      if (description === undefined)
        throw new Error("Missing local description");
      return description;
    },
  };
  const skillContent =
    "---\nname: dsh-pr-description\n---\n# Local pinned skill fixture\n";
  const fetchImplementationSkill = Object.assign(
    async () => new Response(skillContent),
    { preconnect: fetch.preconnect },
  );
  try {
    const dependencyFixture =
      name === "unconfigured-repo"
        ? undefined
        : await createDependencyFixture(root);
    const failures = [
      ...(await exerciseWriteScenario(
        root,
        {
          flow: input.flow,
          issueNumber: 137,
          triggerCommentId: 101,
          planCommentId: 100,
          baseBranch: "codex",
          writePolicy:
            name === "policy-disabled"
              ? ""
              : input.flow === "implement-pr"
                ? "issue-draft-pr@1"
                : "issue-branch@1",
          files: [
            { path: "example.txt", content: "before\n" },
            ...(dependencyFixture?.files ?? []).filter(
              ({ path }) => name !== "missing-lockfile" || path !== "bun.lock",
            ),
          ],
          failFirstPullRequest: name === "retry-pr",
          preexistingBranch: name === "conflict",
          ...(name === "redaction"
            ? { issueBody: `${ISSUE_BODY_SENTINEL} ${SECRET_SENTINEL}` }
            : {}),
          attempts: expected,
        },
        async (attempt) => {
          const previousOutput = process.env.GITHUB_OUTPUT;
          const previousSummary = process.env.GITHUB_STEP_SUMMARY;
          const previousExitCode = process.exitCode;
          const summaryFile = join(attempt.root, "summary.md");
          await writeFile(summaryFile, "");
          const promptCase =
            name === "timeout" || name === "cancelled"
              ? "sleep"
              : name === "no-change" || name === "unconfigured-repo"
                ? "no-change"
                : name === "unsafe"
                  ? name
                  : replacesPr
                    ? "empty-pr"
                    : dirtyMissing
                      ? "dirty-missing"
                      : resumes
                        ? "uncommitted"
                        : "change";
          const prompt = await readFile(
            join(import.meta.dir, "prompts/write-flows", `${promptCase}.txt`),
            "utf8",
          );
          process.env.GITHUB_OUTPUT = attempt.githubOutput;
          process.env.GITHUB_STEP_SUMMARY = summaryFile;
          let result: WorkflowEntrypointResult | null = null;
          let cancellation: AbortController | undefined;
          try {
            await run({
              context:
                name === "unauthorized"
                  ? {
                      ...attempt.context,
                      payload: {
                        ...attempt.context.payload,
                        sender: { id: 1, type: "User" },
                      },
                    }
                  : attempt.context,
              inputs: {
                ...attempt.inputs,
                RUNNER_TEMP: attempt.root,
                INPUT_DIAGNOSTIC_MODE: mode,
                ...(name === "timeout" ? { INPUT_TIMEOUT_SECONDS: "3" } : {}),
              },
              registerCancellation: ({ controller }) => {
                cancellation = controller;
                return () => {};
              },
              cwd: input.root,
              setupToken: () => "local-fake-token",
              createOctokit: () => ({
                rest: attempt.github.octokit,
                graphql: attempt.github
                  .graphql as unknown as typeof import("@octokit/graphql").graphql,
              }),
              checkWritePermissions: async () => true,
              checkBotActor: async () => true,
              checkHumanActor: async () => undefined,
              isCommentOnRefusedForkPr: async () => false,
              runWorkflow: async (options) => {
                try {
                  result = await runWorkflowEntrypoint(options, {
                    implementationRemote: {
                      kind: "local-fixture",
                      path: attempt.git.remote,
                    },
                    implementationStorage,
                    fetchImplementationSkill,
                    dependencyFixture,
                    ...(name === "stale-plan-before-agent" ||
                    name === "missing-base-before-agent"
                      ? {
                          wrapAgentExecutor: (executor) => ({
                            async execute(request) {
                              if (name === "missing-base-before-agent") {
                                await fixtureGit(
                                  attempt.git.remote,
                                  "update-ref",
                                  "-d",
                                  `refs/heads/${attempt.git.baseBranch}`,
                                );
                              } else {
                                await attempt.github.octokit.issues.updateComment(
                                  {
                                    owner: "test-owner",
                                    repo: "test-repo",
                                    comment_id: 100,
                                    body: "The authorized plan changed before launch.",
                                  },
                                );
                              }
                              return executor.execute(request);
                            },
                          }),
                        }
                      : {}),
                    cleanupRunRoot: !input.keep,
                    runManaged: async (agent) => {
                      modelTurns++;
                      const cancellationTimer =
                        name === "cancelled"
                          ? setTimeout(() => cancellation?.abort(), 250)
                          : undefined;
                      if (
                        !agent.prompt.includes(
                          "Active result contract: implementation-result@1",
                        )
                      )
                        turnFailures.push(
                          "Missing production implementation contract",
                        );
                      let fakePrompt = prompt;
                      if (resumes && modelTurns === 2) {
                        const correction = await readFile(
                          join(
                            input.root,
                            replacesPr
                              ? "config/prompts/resume/implement-pr-result-invalid.md"
                              : "config/prompts/resume/uncommitted-changes.md",
                          ),
                          "utf8",
                        );
                        if (
                          !agent.prompt.includes(
                            "Host correction for the current attempt: " +
                              (replacesPr
                                ? "RESULT_INVALID"
                                : "UNCOMMITTED_CHANGES"),
                          ) ||
                          !agent.prompt.includes(correction.trim()) ||
                          !agent.prompt.includes(
                            replacesPr
                              ? "Replace result-1"
                              : dirtyMissing
                                ? "Submit 1 missing implementation"
                                : "Keep accepted implementation",
                          )
                        )
                          turnFailures.push(
                            "The resume did not use only the configured Host correction",
                          );
                        if (
                          !firstTurn?.sessionId ||
                          agent.flow?.resume?.id !== firstTurn.sessionId ||
                          agent.cwd !== firstTurn.cwd ||
                          agent.flow?.taskRoot !== firstTurn.taskRoot ||
                          agent.flow?.homeRoot !== firstTurn.homeRoot ||
                          agent.flow?.resultMcp?.socketPath !==
                            firstTurn.resultSocket
                        )
                          turnFailures.push(
                            "The resume changed the session, worktree, home, or Result MCP mount",
                          );
                        if (
                          (await attempt.git.readBranch(attempt.branch)) !==
                            undefined ||
                          attempt.github.pullRequests.length !== 0
                        )
                          turnFailures.push(
                            "Publication occurred before the resume",
                          );
                        fakePrompt = await readFile(
                          join(
                            import.meta.dir,
                            replacesPr
                              ? "prompts/write-flows/replace-pr.txt"
                              : dirtyMissing
                                ? "prompts/write-flows/commit-submit.txt"
                                : "prompts/write-flows/commit-resume.txt",
                          ),
                          "utf8",
                        );
                      }
                      if (remainsDirty && modelTurns === 2) {
                        fakePrompt = fakePrompt
                          .replace(
                            "git commit -m 'Implement fixture plan'",
                            "git commit --invalid-option 2>/dev/null || true",
                          )
                          .replace(
                            'test -z "$(git status --porcelain)"',
                            'test -n "$(git status --porcelain)"',
                          );
                      }
                      if (agent.flow?.resume !== undefined) {
                        if (name === "resume-stale-plan") {
                          await attempt.github.octokit.issues.updateComment({
                            owner: "test-owner",
                            repo: "test-repo",
                            comment_id: 100,
                            body: "The plan changed during the correction turn.",
                          });
                        } else if (name === "resume-missing-base") {
                          await fixtureGit(
                            attempt.git.remote,
                            "update-ref",
                            "-d",
                            `refs/heads/${attempt.git.baseBranch}`,
                          );
                        }
                      }
                      const outcome = await runManagedAgent({
                        ...agent,
                        prompt: fakePrompt,
                      }).finally(() => {
                        if (cancellationTimer !== undefined)
                          clearTimeout(cancellationTimer);
                      });
                      if (checkEvidence && outcome.diagnostics) {
                        // The Fake CLI emits normalized tool events. Supply the Host
                        // with representative captured CLI diagnostics at that boundary.
                        const resume = agent.flow?.resume !== undefined;
                        const command = resume
                          ? "git add example.txt && git commit"
                          : "git status --short";
                        await appendFile(
                          join(outcome.diagnostics.directory, "commands.jsonl"),
                          JSON.stringify({
                            command,
                            cwd: "/agent/worktree",
                            exitCode: resume && remainsDirty ? 129 : 0,
                            status:
                              resume && remainsDirty ? "failure" : "success",
                            stdoutTail:
                              "x".repeat(70 * 1024) +
                              SECRET_SENTINEL +
                              " local-fake-token command-tail",
                            stderrTail:
                              resume && remainsDirty
                                ? "error: unknown option"
                                : "",
                          }) + "\n",
                        );
                        const native = outcome.diagnostics.nativeFile;
                        if (native !== undefined) {
                          await appendFile(
                            native,
                            JSON.stringify({
                              type: "result",
                              subtype: resume ? "correction" : "initial",
                              session_id: SECRET_SENTINEL + " local-fake-token",
                              prompt: "raw-prompt-fixture",
                              result: "full-result-fixture",
                              request_body: "raw-http-fixture",
                            }) + "\n",
                          );
                        }
                        if ((native !== undefined) !== (mode === "full"))
                          turnFailures.push(
                            "Managed runner used the wrong capture mode",
                          );
                      }
                      if (resumes && modelTurns === 1) {
                        firstTurn = {
                          ...(agent.cwd === undefined
                            ? {}
                            : { cwd: agent.cwd }),
                          taskRoot: agent.flow!.taskRoot,
                          homeRoot: agent.flow!.homeRoot,
                          resultSocket: agent.flow!.resultMcp!.socketPath,
                          ...(outcome.session === undefined
                            ? {}
                            : { sessionId: outcome.session.id }),
                        };
                      }
                      if (name === "stale-plan") {
                        await attempt.github.octokit.issues.updateComment({
                          owner: "test-owner",
                          repo: "test-repo",
                          comment_id: 100,
                          body: "The plan has changed.",
                        });
                      }
                      if (name === "base-advanced") {
                        const upstream = join(attempt.root, "upstream");
                        await attempt.git.checkout(upstream, "advance");
                        await fixtureGit(
                          upstream,
                          "commit",
                          "--allow-empty",
                          "-m",
                          "Advance base",
                        );
                        await fixtureGit(
                          upstream,
                          "push",
                          "--no-force",
                          attempt.git.remote,
                          "HEAD:refs/heads/codex",
                        );
                      }
                      return outcome;
                    },
                  });
                  if (result?.run.failure?.code !== undefined)
                    observedCodes.push(result.run.failure.code);
                  return result;
                } catch (error) {
                  if (
                    typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    typeof error.code === "string"
                  )
                    observedCodes.push(error.code);
                  throw error;
                }
              },
            });
          } finally {
            if (previousOutput === undefined) delete process.env.GITHUB_OUTPUT;
            else process.env.GITHUB_OUTPUT = previousOutput;
            if (previousSummary === undefined)
              delete process.env.GITHUB_STEP_SUMMARY;
            else process.env.GITHUB_STEP_SUMMARY = previousSummary;
            process.exitCode = previousExitCode;
          }
          results.push(result);
        },
      )),
    ];
    const expectedCode = ERRORS[name];
    if (expectedCode !== undefined && !observedCodes.includes(expectedCode))
      failures.push(
        `Expected failure ${expectedCode}; received ${observedCodes.join(", ")}`,
      );
    if (
      modelTurns !==
      ([
        "policy-disabled",
        "unauthorized",
        "conflict",
        "stale-plan-before-agent",
        "missing-base-before-agent",
        "missing-lockfile",
      ].includes(name)
        ? 0
        : resumes
          ? 2
          : 1)
    )
      failures.push(`Unexpected Agent turn count: ${modelTurns}`);
    const workflowResult = results.at(-1) ?? null;
    failures.push(...turnFailures);
    if (
      name === "unconfigured-repo" &&
      workflowResult?.diagnostics.artifact?.artifactNames.includes(
        "dependency-preparation.json",
      )
    ) {
      failures.push(
        "The unconfigured repository unexpectedly prepared Bun dependencies",
      );
    }
    if (name === "missing-lockfile" || name === "success") {
      const artifact = workflowResult?.diagnostics.artifact?.diagnosticDir;
      const evidence =
        artifact === undefined
          ? undefined
          : await Bun.file(join(artifact, "dependency-preparation.json"))
              .json()
              .catch(() => undefined);
      if (
        evidence?.manager !== "bun" ||
        evidence.cleanup !== "succeeded" ||
        (name === "success"
          ? evidence.status !== "installed"
          : evidence.failure !== "missing-lockfile")
      ) {
        failures.push(
          "The Host did not publish the expected dependency preparation evidence",
        );
      }
    }
    if (resumes) {
      const implementation = workflowResult?.run.nodes.find(
        ({ nodeId }) => nodeId === "implement",
      );
      if (
        implementation?.status !==
          (resumeMutation || remainsDirty ? "failed" : "succeeded") ||
        implementation.attempts.length !== 1 ||
        implementation.attempts[0]?.resumeCount !== 1
      )
        failures.push(
          "The implementation did not complete exactly one resume on its original attempt",
        );
      if (
        resumeMutation &&
        Object.keys(implementation?.outputs ?? {}).length !== 0
      )
        failures.push(
          "A canonical implementation result was written after authorization changed",
        );
      const diagnosticDir = workflowResult?.diagnostics.artifact?.diagnosticDir;
      const entries =
        diagnosticDir === undefined
          ? []
          : await readdir(diagnosticDir, {
              recursive: true,
              withFileTypes: true,
            });
      const resultFiles = entries.filter(
        (entry) => entry.isFile() && entry.name === "result-mcp.jsonl",
      );
      const controlPlane = (
        await Promise.all(
          resultFiles.map((entry) =>
            readFile(join(entry.parentPath, entry.name), "utf8"),
          ),
        )
      ).join("\n");
      if (
        resumeMutation &&
        controlPlane
          .split("\n")
          .some(
            (line) =>
              line.trim() !== "" && JSON.parse(line).type === "finalize",
          )
      )
        failures.push(
          "Result MCP attempted finalization after authorization changed",
        );
      if (
        !controlPlane.includes(
          replacesPr
            ? "resume-implement-pr-result-invalid"
            : "resume-uncommitted-changes",
        ) ||
        (!replacesPr && !controlPlane.includes("example.txt")) ||
        !controlPlane.includes(
          replacesPr ? "RESULT_INVALID" : "UNCOMMITTED_CHANGES",
        ) ||
        controlPlane.includes(SECRET_SENTINEL)
      )
        failures.push(
          "Resume diagnostics did not report bounded, redacted dirty-path evidence",
        );
    }
    if (checkEvidence) {
      const artifact = workflowResult?.diagnostics.artifact?.diagnosticDir;
      if (artifact === undefined) {
        failures.push("Implementation diagnostics artifact is missing");
      } else {
        const directory = join(
          artifact,
          "nodes",
          "implement",
          "diagnostics",
          "attempt-1",
        );
        for (const turn of resumes ? ["initial", "resume"] : ["initial"]) {
          const path =
            turn === "initial" ? directory : join(directory, "resume");
          const names = await readdir(path).catch((): string[] => []);
          const commands = await readFile(
            join(path, "commands.jsonl"),
            "utf8",
          ).catch(() => "");
          const record =
            commands.trim() === ""
              ? undefined
              : JSON.parse(commands.trim().split("\n").at(-1)!);
          const failed = turn === "resume" && remainsDirty;
          if (
            record?.command !==
              (turn === "resume"
                ? "git add example.txt && git commit"
                : "git status --short") ||
            record.cwd !== "/agent/worktree" ||
            record.exitCode !== (failed ? 129 : 0) ||
            record.status !== (failed ? "failure" : "success") ||
            record.stderrTail !== (failed ? "error: unknown option" : "") ||
            !record.stdoutTail.endsWith(" command-tail") ||
            Buffer.byteLength(record.stdoutTail) >
              (mode === "full" ? 64 : 16) * 1024 ||
            (mode === "summary" && commands.includes(SECRET_SENTINEL)) ||
            commands.includes("local-fake-token")
          )
            failures.push(
              `${turn} command evidence is missing, unbounded, or incorrect`,
            );
          if (names.includes("native.jsonl") !== (mode === "full"))
            failures.push(
              `${turn} native evidence does not match ${mode} mode`,
            );
          if (names.includes("native.jsonl")) {
            const native = await readFile(join(path, "native.jsonl"), "utf8");
            const record = JSON.parse(native.trim().split("\n").at(-1)!);
            if (
              record.type !== "result" ||
              record.subtype !==
                (turn === "resume" ? "correction" : "initial") ||
              native.includes("local-fake-token") ||
              ![
                SECRET_SENTINEL,
                "raw-prompt-fixture",
                "full-result-fixture",
                "raw-http-fixture",
              ].every((value) => native.includes(value))
            )
              failures.push(`${turn} native evidence contains unexpected data`);
          }
          if (
            names.includes("fake-events.jsonl") ||
            ["host.log", "events.jsonl", "result.json", "session.jsonl"].some(
              (file) => names.includes(file) !== (mode === "full"),
            )
          )
            failures.push(`${turn} diagnostics retained unrelated run files`);
        }
      }
    }
    if (name === "cancelled" && workflowResult?.run.status !== "cancelled")
      failures.push("The workflow did not report cancellation");
    if (name === "timeout" && !/timeout/i.test(observedCodes.join(" ")))
      failures.push("The workflow did not report timeout");
    if (
      name === "redaction" &&
      workflowResult?.diagnostics.artifact !== undefined &&
      workflowResult.diagnostics.artifact !== null
    ) {
      const diagnosticDir = workflowResult.diagnostics.artifact.diagnosticDir;
      const entries = await readdir(diagnosticDir, {
        recursive: true,
        withFileTypes: true,
      });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const data = await readFile(join(entry.parentPath, entry.name), "utf8");
        if (
          data.includes(SECRET_SENTINEL) ||
          data.includes(ISSUE_BODY_SENTINEL)
        )
          failures.push(
            "Issue text or the credential sentinel leaked to diagnostics",
          );
      }
    }
    if (
      name === "base-advanced" &&
      !workflowResult?.implementationPublication?.baseAdvanced
    )
      failures.push("The receipt did not record the advanced base");
    await writeFile(
      reportPath,
      JSON.stringify(
        {
          input,
          results,
          failures,
          observedCodes,
          modelTurns,
          tempRoot: input.keep ? root : undefined,
        },
        null,
        2,
      ),
    );
    return { reportPath, workflowResult, ok: failures.length === 0, failures };
  } finally {
    if (!input.keep) {
      await makeTreeRemovable(root);
      await rm(root, { recursive: true, force: true });
    }
  }
}
