import type { ManagedAgentOutcome } from "../managed-agent";
import type { FinalizedResult } from "../mcp/result-draft";
import type { ResultDraftHandle } from "./result-publication";

export type StageResume =
  | {
      readonly backend: "codex" | "claude" | "codebuddy";
      readonly id: string;
    }
  | undefined;

export interface DraftExecutionResult {
  readonly finalized: FinalizedResult<unknown, unknown>;
  readonly outcome: ManagedAgentOutcome;
  readonly resumeCount: 0 | 1;
}

function isMissingOrInvalidDraft(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === "missing-result" || code === "invalid-item";
}

export async function executeDraft(
  draft: ResultDraftHandle,
  runTurn: (resume: StageResume) => Promise<ManagedAgentOutcome>,
  signal: AbortSignal,
): Promise<DraftExecutionResult> {
  const first = await runTurn(undefined);
  if (first.status !== "success") {
    throw new Error("The managed CLI did not complete successfully");
  }
  try {
    return {
      finalized: await draft.finalize(),
      outcome: first,
      resumeCount: 0,
    };
  } catch (error) {
    if (!first.session || !isMissingOrInvalidDraft(error)) throw error;
  }
  signal.throwIfAborted();
  if (!first.session) {
    throw new Error("The managed CLI did not return a resumable session");
  }
  const resumed = await runTurn(first.session);
  if (resumed.status !== "success") {
    throw new Error("The managed resume turn did not complete successfully");
  }
  return {
    finalized: await draft.finalize(),
    outcome: resumed,
    resumeCount: 1,
  };
}
