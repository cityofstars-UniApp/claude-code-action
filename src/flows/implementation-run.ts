import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Octokit } from "@octokit/rest";
import { readActionInput } from "../../base-action/src/action-inputs";
import type { ParsedGitHubContext } from "../github/context";
import type { ResultContract } from "../mcp/result-contracts";
import {
  authorizeIssueImplementation,
  type FrozenIssueAuthorization,
  type ImplementationVerb,
} from "./issue-implementation-authorization";
import {
  prepareImplementationGit,
  type ImplementationGitRemote,
  ImplementationGitError,
} from "./implementation-git";
import {
  prepareImplementationDependencies,
  type DependencyPreparationEvidence,
} from "./implementation-dependencies";
import {
  createActionsPrDescriptionStorage,
  type PrDescriptionStorage,
} from "./implementation-pr-storage";
import {
  ImplementationPublisher,
  type ImplementationPublicationReceipt,
} from "./implementation-publication";
import {
  implementationResultContract,
  type ImplementationResult,
} from "./implementation-result";
import { loadImplementationPrSkill } from "./implementation-skill";
import { IMPLEMENTATION_PUBLICATION_CONTRACT_ID } from "./registry";
import type { AgentBackend } from "./schema";
import {
  WorkflowRuntimeError,
  type WorkflowAgentResultResolver,
  type WorkflowPublishExecutor,
} from "./workflow-runtime";

export async function prepareImplementationRun(input: {
  readonly actionRoot: string;
  readonly root: string;
  readonly runnerTemp: string;
  readonly flow: ImplementationVerb;
  readonly context: ParsedGitHubContext;
  readonly octokit: Octokit;
  readonly token: string;
  readonly signal: AbortSignal;
  readonly inputs: Readonly<Record<string, string | undefined>>;
  readonly remote?: ImplementationGitRemote;
  readonly storage?: PrDescriptionStorage;
  readonly fetchSkill?: typeof fetch;
  readonly frozen?: FrozenIssueAuthorization;
  readonly backend: AgentBackend;
  readonly dependencyFixture?: { readonly fetchTarball: typeof fetch };
}) {
  const credentials = [
    input.token,
    ...[
      "CODEX_MAIN_API_KEY",
      "CODEX_SUBAGENT_API_KEY",
      "CODEBUDDY_API_KEY",
    ].map((name) => process.env[name]?.trim() ?? ""),
  ].filter(Boolean);
  const parameters = {
    context: input.context,
    octokit: input.octokit,
    writePolicy: readActionInput(input.inputs, "write_policy").value,
    baseBranch: readActionInput(input.inputs, "base_branch").value,
    signal: input.signal,
  };
  const initial = await authorizeIssueImplementation({
    ...parameters,
    frozen: input.frozen,
  });
  if (initial.grant.verb !== input.flow) {
    throw new Error(
      "UNAUTHORIZED_TRIGGER: The Flow does not match the authorized command.",
    );
  }
  // This reviewed opt-in belongs to the caller repository, not the Action ref
  // or any configuration supplied by the checkout.
  const preinstallDependencies =
    (input.backend === "codex" &&
      initial.grant.repositoryFullName.toLowerCase() ===
        "cityofstars-uniapp/claude-code-action") ||
    (input.backend === "fake" && input.dependencyFixture !== undefined);
  const setupGit = (grant: FrozenIssueAuthorization) =>
    prepareImplementationGit({
      hostRoot: join(input.root, "host-git"),
      remote: input.remote ?? {
        kind: "github",
        fullName: grant.repositoryFullName,
        token: input.token,
      },
      baseBranch: grant.baseBranch,
      baseSha: grant.baseSha,
      taskBranch: initial.branch,
      credentials,
      signal: input.signal,
      preinstallDependencies,
    });
  let gitPromise: ReturnType<typeof setupGit> | undefined;
  const publisher = new ImplementationPublisher({
    octokit: input.octokit,
    owner: input.context.repository.owner,
    repo: input.context.repository.repo,
    grant: initial.grant,
    credentials,
    storage:
      input.flow === "implement-pr"
        ? (input.storage ??
          createActionsPrDescriptionStorage({
            root: input.root,
            token: input.token,
            owner: input.context.repository.owner,
            repo: input.context.repository.repo,
            runId: input.context.runId,
            runnerTemp: input.runnerTemp,
            sessionPath: input.inputs.AGENT_ARTIFACT_SESSION,
          }))
        : undefined,
    async revalidate(grant) {
      await authorizeIssueImplementation({ ...parameters, frozen: grant });
      if (gitPromise === undefined) {
        gitPromise = setupGit(grant);
        await gitPromise;
      }
      return await (await gitPromise).verifyBase();
    },
    async push(head) {
      if (gitPromise === undefined)
        throw new Error("Host Git store was not initialized");
      await (await gitPromise).push(head);
    },
  });
  const decision = await publisher.start();
  const git = await gitPromise!;
  const contextRoot = join(input.root, "issue-context");
  await mkdir(contextRoot, { mode: 0o700 });
  try {
    if (decision === "run-agent") {
      const files: Record<string, string> = { ...initial.files };
      if (input.flow === "implement-pr") {
        files["pr-description.md"] = await loadImplementationPrSkill({
          actionRoot: input.actionRoot,
          signal: input.signal,
          ...(input.fetchSkill === undefined
            ? {}
            : { fetchSkill: input.fetchSkill }),
        });
      }
      await Promise.all(
        Object.entries(files).map(([name, content]) =>
          writeFile(join(contextRoot, name), content, {
            mode: 0o400,
            flag: "wx",
          }),
        ),
      );
    }
  } catch (error) {
    await publisher.failCapture().catch(() => {});
    throw error;
  }

  let workspace: string | undefined;
  let candidate: Awaited<ReturnType<typeof git.seal>> | undefined;
  let receipt: ImplementationPublicationReceipt | undefined;
  let dependencyPreparation: DependencyPreparationEvidence | undefined;
  const id = publisher.grant.issueNumber;
  const contract = implementationResultContract(id, credentials);
  const resolveResult: WorkflowAgentResultResolver = () => ({
    contract: contract as unknown as ResultContract<
      unknown,
      unknown,
      unknown,
      unknown
    >,
    binding: {
      itemContractId: contract.id,
      resultContractId: contract.id,
      itemContext: undefined,
      resultContext: {
        async requiresPullRequestText() {
          if (candidate === undefined)
            throw new Error("The Host has not sealed the worktree");
          return (
            input.flow === "implement-pr" &&
            candidate.headSha !== candidate.baseSha
          );
        },
      },
    },
  });
  const publishExecutor: WorkflowPublishExecutor = {
    async execute(request) {
      request.signal.throwIfAborted();
      const handler = request.node.publish.handler;
      if (handler === "publish-branch" && candidate !== undefined) {
        receipt = await publisher.publishBranch(
          candidate,
          request.input.value as ImplementationResult,
        );
      } else if (handler === "publish-draft-pr" && receipt !== undefined) {
        receipt = await publisher.publishPr();
      } else {
        throw new Error("The sealed branch candidate is unavailable");
      }
      return [
        {
          name: "publication",
          contract: IMPLEMENTATION_PUBLICATION_CONTRACT_ID,
          canonical: true,
          value: receipt,
        },
      ];
    },
  };
  return {
    registerRuntimeCredential(credential: string) {
      if (credential && !credentials.includes(credential))
        credentials.push(credential);
    },
    contextRoot,
    grant: publisher.grant,
    decision,
    factory: resolveResult,
    publishExecutor,
    preinstallDependencies,
    dependencyPreparation: () => dependencyPreparation,
    prepareWorktree: async (path: string, signal: AbortSignal) => {
      await git.checkout(path, signal);
      if (preinstallDependencies) {
        await prepareImplementationDependencies({
          workspace: path,
          workflowSignal: signal,
          record: (evidence) => {
            dependencyPreparation = evidence;
          },
          fetchTarball: input.dependencyFixture?.fetchTarball,
        });
      }
      workspace = path;
      candidate = undefined;
    },
    invalidateCandidate() {
      candidate = undefined;
    },
    async sealAfterAgent(signal: AbortSignal) {
      if (workspace === undefined)
        throw new Error("The Host worktree is unavailable");
      candidate = undefined;
      try {
        candidate = await git.seal(
          workspace,
          join(input.root, `sealed-${randomUUID()}`),
          signal,
        );
      } catch (error) {
        if (!(error instanceof ImplementationGitError)) throw error;
        throw new WorkflowRuntimeError(
          error.code,
          "finalize",
          error.message,
          false,
          error.dirtyPaths,
        );
      }
    },
    async beforeAgent(signal: AbortSignal) {
      await authorizeIssueImplementation({
        ...parameters,
        signal,
        frozen: publisher.grant,
      });
      await git.verifyBase(signal);
    },
    async recover() {
      receipt = await publisher.useExistingBranch();
      if (input.flow === "implement-pr" && receipt.status !== "no-change") {
        receipt = await publisher.publishPr();
      }
      return receipt;
    },
    receipt: () => receipt,
    failedReceipt: () => publisher.failedReceipt(),
    failCapture: () => publisher.failCapture(),
  };
}

export type PreparedImplementationRun = Awaited<
  ReturnType<typeof prepareImplementationRun>
>;
